#!/usr/bin/env node
/**
 * npm run verify:threads — the real-machine acceptance check for ticket 06.
 *
 * On merge request #1 of `alray-lab/dsh-lab` this script:
 *
 *   1. reads the merge request and its review threads through the real `CnbApi` at the live head;
 *   2. picks the first thread that holds a comment the viewer can edit and prints the exact plan: the thread id,
 *      the reply body, and the comment id/body it will replace;
 *   3. with `--live`, calls `provider.writeReview` once for `kind:'reply'` and once for `kind:'edit-comment'`;
 *   4. re-reads through `provider.readReview` after each write and asserts the reply is inside the same thread and
 *      the edited comment reads back with the new body.
 *
 * The provider itself resolves the comment id to its owning review id: CNB's routes name the review, while the
 * contract's thread id is a root comment id, and only a review's first comment happens to share the review's id.
 * This script therefore never passes a review id; that resolution is part of what it verifies.
 *
 * This mutates PR #1 (one reply and one edit), so writing is opt-in: any run without `--live` only prints the plan
 * and exits 0. The script is deliberately outside `npm test`: it needs the network, a live credential, and writes.
 *
 * Usage:
 *   npm run verify:threads            print the plan, write nothing (same as --dry-run)
 *   npm run verify:threads -- --dry-run   print the plan, write nothing
 *   npm run verify:threads -- --live      reply to a thread, edit an own comment, and read both back
 *
 * Environment:
 *   CNB_VERIFY_PR        merge request number to use (default: 1)
 *   CNB_API_ENDPOINT     OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE       token file (default: ~/.cnb/token)
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHttpCnbApi } from '../lib/api/http.js'
import { createProvider } from '../lib/provider.js'

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' }
const SLUG = `${REPOSITORY.owner}/${REPOSITORY.name}`
const NUMBER = Number(process.env.CNB_VERIFY_PR ?? '1')
const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')
const LIVE = process.argv.includes('--live')
const DRY_RUN = process.argv.includes('--dry-run')

/** The unique text of one run, so a read-back matches this write and not an older probe. */
const STAMP = new Date().toISOString()
const REPLY_BODY = `verify:threads ${STAMP} — reply from the DSH cnb provider`
const EDIT_BODY = `verify:threads ${STAMP} — edited review-comment body from the DSH cnb provider`

function fail(message) {
  process.stderr.write(`verify:threads: ${message}\n`)
  process.exit(1)
}

/** Read the access token the way `cnb login` stores it; never print it. */
async function readToken() {
  let document
  try {
    document = JSON.parse(await readFile(TOKEN_FILE, 'utf8'))
  } catch (error) {
    fail(`cannot read ${TOKEN_FILE}: ${error.code ?? error.message}; run \`cnb login\` first`)
  }
  const token = document?.auths?.['cnb.cool']?.access_token
  if (typeof token !== 'string' || token.trim().length === 0) {
    fail(`${TOKEN_FILE} has no auths["cnb.cool"].access_token; run \`cnb login\` first`)
  }
  return token.trim()
}

/** The first line of a markdown body, clipped for a one-line terminal preview. */
function firstLine(body) {
  const line = String(body ?? '').split(/\r?\n/, 1)[0] ?? ''
  return line.length > 96 ? `${line.slice(0, 93)}...` : line
}

/** Print every thread and every comment, so before and after can be compared by eye. */
function printTree(label, review) {
  process.stdout.write(`${label}\n`)
  if (review.threads.length === 0) {
    process.stdout.write('  (no review threads)\n')
    return
  }
  for (const thread of review.threads) {
    process.stdout.write(
      `  thread ${thread.id} path=${thread.path} side=${thread.side} subject=${thread.subject}`
        + ` comments=${thread.comments.length} resolved=${thread.resolved}`
        + ` viewerCanResolve=${thread.viewerCanResolve}\n`,
    )
    for (const comment of thread.comments) {
      process.stdout.write(
        `    comment ${comment.id} @${comment.author?.login ?? '?'}`
          + ` editable=${comment.viewerCanEdit} deletable=${comment.viewerCanDelete}`
          + ` body=${JSON.stringify(firstLine(comment.body))}\n`,
      )
    }
  }
}

/** Find a thread by id and insist it is present after the write. */
function threadById(review, threadId) {
  const thread = review.threads.find((item) => item.id === threadId)
  if (thread === undefined) fail(`thread ${threadId} disappeared from the review read`)
  return thread
}

/** Read the review at the live head and insist it is data, not a failure. */
async function readReview(provider, ref, headSha, signal) {
  const review = await provider.readReview(ref, headSha, signal)
  if (typeof review.code === 'string') fail(`readReview at ${headSha} failed: ${review.code}: ${review.message}`)
  return review
}

async function main() {
  if (LIVE && DRY_RUN) fail('--live and --dry-run contradict each other; pass one')
  const token = await readToken()
  const api = createHttpCnbApi({ endpoint: ENDPOINT, token, fetchTimeoutMs: 20_000 })
  const provider = createProvider({
    hosts: ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: ENDPOINT,
    // Below the registry's own 30 000 ms fetch deadline, so this inner bound fires first.
    fetchTimeoutMs: 20_000,
    snapshotBatchSize: 4,
    briefBatchSize: 8,
    maxReviewThreads: 500,
    // No DSH home: the token is the file `cnb login` writes, and nothing else is consulted.
    resolveToken: async () => token,
    createApi: () => api,
  })

  const ref = { repository: REPOSITORY, number: NUMBER }
  const signal = AbortSignal.timeout(120_000)
  const live = await api.pull(SLUG, NUMBER, signal)
  if (live.state !== 'open' || live.is_merged === true) {
    fail(`merge request #${NUMBER} is ${live.state}${live.is_merged ? ' (merged)' : ''}; use an open PR`)
  }
  const head = live.head.sha
  const before = await readReview(provider, ref, head, signal)

  const thread = before.threads.find((item) => item.comments.some((comment) => comment.viewerCanEdit))
  if (thread === undefined) {
    fail(`merge request #${NUMBER} has no thread with a comment the viewer can edit; nothing to reply to or edit`)
  }
  const own = thread.comments.find((comment) => comment.viewerCanEdit)
  if (own === undefined) fail(`thread ${thread.id} has no comment the viewer can edit`)

  process.stdout.write(`verify:threads: plan for https://cnb.cool/${SLUG}/-/pulls/${NUMBER}\n`)
  process.stdout.write(`  head: ${head}\n`)
  process.stdout.write(
    `  reply: thread=${thread.id} pending=false body=${JSON.stringify(REPLY_BODY)}\n`
    + '    (the provider resolves the thread id to its owning review id from the published reviews/comments;\n'
    + '     the write route names the review, the body names the root comment)\n',
  )
  process.stdout.write(
    `  edit: comment=${own.id} (in thread ${thread.id}) body=${JSON.stringify(EDIT_BODY)}\n`,
  )
  process.stdout.write(`  reads ${SLUG}#${NUMBER} through ${ENDPOINT}; token from ${TOKEN_FILE}\n\n`)
  printTree('before:', before)
  process.stdout.write('\n')

  if (!LIVE) {
    process.stdout.write('verify:threads: dry run — nothing was written. Pass --live to reply, edit, and read back.\n')
    return 0
  }

  // 1. One reply. The provider never retries; a failure must be shown, not worked around.
  const reply = await provider.writeReview(ref, {
    kind: 'reply',
    headSha: head,
    thread: thread.id,
    body: REPLY_BODY,
    pending: false,
  }, signal)
  if (reply.ok !== true) fail(`reply failed: ${reply.code}: ${reply.message}`)
  process.stdout.write('write: reply accepted\n')

  const afterReply = await readReview(provider, ref, head, signal)
  const repliedThread = threadById(afterReply, thread.id)
  const savedReply = repliedThread.comments.find((comment) => comment.body === REPLY_BODY)
  if (savedReply === undefined) {
    fail(`read-back did not find the reply inside thread ${thread.id}: ${JSON.stringify(repliedThread.comments)}`)
  }
  if (repliedThread.comments.length <= thread.comments.length) {
    fail(`thread ${thread.id} did not grow: ${thread.comments.length} -> ${repliedThread.comments.length} comments`)
  }
  process.stdout.write(
    `PASS reply visible inside thread ${thread.id}: comment=${savedReply.id}`
      + ` author=${savedReply.author?.login ?? '?'} comments=${repliedThread.comments.length}\n`,
  )

  // 2. One edit of the viewer's own existing comment: the body must read back exactly.
  const edit = await provider.writeReview(ref, {
    kind: 'edit-comment',
    headSha: head,
    comment: own.id,
    body: EDIT_BODY,
  }, signal)
  if (edit.ok !== true) fail(`edit failed: ${edit.code}: ${edit.message}`)
  process.stdout.write('write: edit accepted\n')

  const afterEdit = await readReview(provider, ref, head, signal)
  const editedThread = threadById(afterEdit, thread.id)
  const edited = editedThread.comments.find((comment) => comment.id === own.id)
  if (edited === undefined) fail(`edited comment ${own.id} disappeared from thread ${thread.id}`)
  if (edited.body !== EDIT_BODY) {
    fail(`comment ${own.id} read back as ${JSON.stringify(edited.body)}, expected ${JSON.stringify(EDIT_BODY)}`)
  }
  process.stdout.write(`PASS edit visible on comment ${edited.id}: body=${JSON.stringify(edited.body)}\n\n`)

  printTree('after:', afterEdit)
  process.stdout.write('\nverify:threads OK\n')
  return 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:threads: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
