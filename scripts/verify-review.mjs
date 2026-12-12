#!/usr/bin/env node
/**
 * npm run verify:review — read merge request #1's review threads live and print the thread tree.
 *
 * This is ticket 04's real-machine acceptance check. It boots **no DSH home** and touches no profile: it
 * imports the built provider, reads the token from `~/.cnb/token` (the same file `cnb login` writes), reads
 * the current head from the real `CnbApi`, calls `provider.readReview` at exactly that head, and prints:
 *
 *   - the head, the viewer login, `pendingReview`, `viewerCanReview`, `reviewEvents`, and `truncated`;
 *   - one block per thread: id, path, side, subject, comment count, original/current anchors, the first
 *     comment's first body line, and the per-comment `viewerCanEdit` flags.
 *
 * The script is deliberately outside `npm test`: it needs the network and a live credential. It is read-only.
 *
 * Usage:
 *   npm run verify:review
 *
 * Environment:
 *   CNB_VERIFY_PR     merge request number to read (default: 1)
 *   CNB_API_ENDPOINT  OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE    token file (default: ~/.cnb/token)
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHttpCnbApi } from '../lib/api/http.js'
import { createProvider } from '../lib/provider.js'

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' }
const NUMBER = Number(process.env.CNB_VERIFY_PR ?? '1')
const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')

function fail(message) {
  process.stderr.write(`verify:review: ${message}\n`)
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

/** A short, readable anchor; the full commit is 40 characters of noise in a terminal. */
function anchorText(anchor) {
  return anchor === null ? 'null' : `${anchor.commit.slice(0, 7)}:${anchor.startLine}-${anchor.endLine}`
}

/** The first line of a markdown body, clipped for a one-line terminal preview. */
function firstLine(body) {
  const line = String(body ?? '').split(/\r?\n/, 1)[0] ?? ''
  return line.length > 100 ? `${line.slice(0, 97)}...` : line
}

async function main() {
  const token = await readToken()
  const signal = AbortSignal.timeout(60_000)
  const api = createHttpCnbApi({ endpoint: ENDPOINT, token, fetchTimeoutMs: 20_000 })

  process.stdout.write(
    `verify:review: reading ${REPOSITORY.owner}/${REPOSITORY.name} #${NUMBER} from ${ENDPOINT}\n`,
  )
  const pull = await api.pull(`${REPOSITORY.owner}/${REPOSITORY.name}`, NUMBER, signal)
  const headSha = pull.head.sha
  process.stdout.write(`verify:review: live head ${headSha} (author ${pull.author?.username ?? 'null'})\n`)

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
  })

  const review = await provider.readReview({ repository: REPOSITORY, number: NUMBER }, headSha, signal)
  if (typeof review.code === 'string') {
    fail(`readReview at ${headSha} failed: ${review.code}: ${review.message}`)
  }

  process.stdout.write(
    `headSha=${review.headSha} viewer=${review.viewer ?? 'null'} viewerCanReview=${review.viewerCanReview}`
      + ` pendingReview=${review.pendingReview === null ? 'null' : review.pendingReview.id}`
      + ` truncated=${review.truncated} threads=${review.threads.length}\n`,
  )
  process.stdout.write(`reviewEvents=[${review.reviewEvents.join(', ')}]\n\n`)

  for (const thread of review.threads) {
    process.stdout.write(`thread ${thread.id}\n`)
    process.stdout.write(
      `  path=${thread.path} side=${thread.side} subject=${thread.subject} comments=${thread.comments.length}`
        + ` resolved=${thread.resolved} viewerCanReply=${thread.viewerCanReply} viewerCanResolve=${thread.viewerCanResolve}\n`,
    )
    process.stdout.write(`  original=${anchorText(thread.original)} current=${anchorText(thread.current)}\n`)
    process.stdout.write(`  diffHunk=${thread.diffHunk === null ? 'null' : JSON.stringify(thread.diffHunk)}\n`)
    const first = thread.comments[0]
    process.stdout.write(`  first=${first === undefined ? 'null' : `@${first.author?.login ?? '?'}: ${firstLine(first.body)}`}\n`)
    const flags = thread.comments.map((comment) => `${comment.id}:${comment.viewerCanEdit}`).join(', ')
    process.stdout.write(`  viewerCanEdit: ${flags.length === 0 ? 'none' : flags}\n\n`)
  }

  return 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:review: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
