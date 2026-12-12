#!/usr/bin/env node
/**
 * npm run verify:write — the real-machine acceptance check for ticket 05.
 *
 * On merge request #1 of `alray-lab/dsh-lab` (which the token's account authored) this script:
 *
 *   1. reads the merge request through the real `HttpCnbApi` and picks one inline position from its changed files;
 *   2. prints exactly what it will write — the conversation comment, the review event/body, and the inline comment's
 *      path, side, lines, and body — before writing anything;
 *   3. with `--live`, calls `provider.addComment` once and `provider.submitReview` once (kind `comment`, one inline
 *      comment, empty review body — the single published comment the contract's `kind:'comment'` describes);
 *   4. reads both back through the API and asserts the comment body, review id, and inline path/line/body are visible.
 *
 * This mutates PR #1, so writing is opt-in: any run without `--live` (including `--dry-run`) only prints the plan and
 * exits 0. It never approves or requests changes: PR #1 is the viewer's own pull request and CNB answers both with
 * 403, so those mappings are covered by the fake and the recorded `error-review-*-self-403.json` fixtures instead.
 *
 * The script is deliberately outside `npm test`: it needs the network, a live credential, and it writes.
 *
 * Usage:
 *   npm run verify:write            print the plan, write nothing (same as --dry-run)
 *   npm run verify:write -- --dry-run   print the plan, write nothing
 *   npm run verify:write -- --live      write one comment and one review, then read both back
 *
 * Environment:
 *   CNB_VERIFY_PR        merge request number to write on (default: 1)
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
const COMMENT_BODY = `verify:write ${STAMP} — conversation comment from the DSH cnb provider`
const REVIEW_BODY = ''
const INLINE_BODY = `verify:write ${STAMP} — inline review comment from the DSH cnb provider`

function fail(message) {
  process.stderr.write(`verify:write: ${message}\n`)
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

/** The full repository path of a changed file; `filename` is only a basename (and the old one for a rename). */
function fullPathOf(file) {
  const url = file.contents_url
  if (typeof url !== 'string') return undefined
  const marker = '/-/git/contents/'
  let pathname
  try {
    pathname = new URL(url).pathname
  } catch {
    return undefined
  }
  const at = pathname.indexOf(marker)
  if (at < 0) return undefined
  try {
    return decodeURIComponent(pathname.slice(at + marker.length))
  } catch {
    return pathname.slice(at + marker.length)
  }
}

/**
 * Pick one real inline position from the change request.
 *
 * Files the pull adds are preferred because every added line exists on the new side; a modified file's first line
 * may sit outside its hunk. `filename` is never used as a path (it is a basename, and the old basename for a rename).
 */
function pickInlinePosition(files) {
  for (const file of files) {
    if (file.status !== 'add' || !(file.additions > 0)) continue
    const path = fullPathOf(file)
    if (path !== undefined) {
      return { path, side: 'R', startLine: 1, endLine: Math.min(2, file.additions) }
    }
  }
  for (const file of files) {
    if (!(file.additions > 0)) continue
    const path = fullPathOf(file)
    if (path !== undefined) return { path, side: 'R', startLine: 1, endLine: 1 }
  }
  return undefined
}

/** One line per item so the plan is readable and exact. */
function printPlan({ url, head, inline }) {
  process.stdout.write(`verify:write: plan for ${url}\n`)
  process.stdout.write(`  head: ${head}\n`)
  process.stdout.write(`  conversation comment: ${JSON.stringify(COMMENT_BODY)}\n`)
  process.stdout.write(
    `  review: kind=comment event=comment body=${JSON.stringify(REVIEW_BODY)}`
      + ' (CNB rejects an empty review body; the provider sends a zero-width space, which renders blank)\n',
  )
  process.stdout.write(
    `  inline comment: path=${inline.path} side=${inline.side} lines=${inline.startLine}-${inline.endLine}`
      + ` body=${JSON.stringify(INLINE_BODY)}\n`,
  )
}

/** Find one item by predicate or print what was read. */
function expectFound(items, predicate, what) {
  const found = items.find(predicate)
  if (found === undefined) fail(`read-back did not find ${what} among ${items.length} item(s): ${JSON.stringify(items)}`)
  return found
}

async function main() {
  if (LIVE && DRY_RUN) fail('--live and --dry-run contradict each other; pass one')
  const token = await readToken()
  const api = createHttpCnbApi({ endpoint: ENDPOINT, token, fetchTimeoutMs: 20_000 })
  const provider = createProvider({
    hosts: ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: ENDPOINT,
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
  const files = await api.pullFiles(SLUG, NUMBER, signal)
  const inline = pickInlinePosition(files)
  if (inline === undefined) fail(`merge request #${NUMBER} has no added line to comment on`)
  const url = `https://cnb.cool/${SLUG}/-/pulls/${NUMBER}`
  const head = live.head.sha

  printPlan({ url, head, inline })
  process.stdout.write(`verify:write: reads ${SLUG}#${NUMBER} through ${ENDPOINT}; token from ${TOKEN_FILE}\n`)
  if (!LIVE) {
    process.stdout.write('verify:write: dry run — nothing was written. Pass --live to write and read back.\n')
    return 0
  }

  // 1. One conversation comment. addComment resolves undefined once CNB saved it, and never retries.
  const commentFailure = await provider.addComment(ref, COMMENT_BODY, signal)
  if (commentFailure !== undefined) {
    fail(`addComment failed: ${commentFailure.code}: ${commentFailure.message}`)
  }
  process.stdout.write('write: conversation comment accepted\n')

  // 2. One published review with one inline comment. `kind:'comment'` sends event comment, an empty body, one comment.
  const review = await provider.submitReview(ref, {
    kind: 'comment',
    headSha: head,
    comment: {
      path: inline.path,
      side: inline.side,
      startLine: inline.startLine,
      endLine: inline.endLine,
      body: INLINE_BODY,
    },
  }, signal)
  if (review.ok !== true) {
    fail(`submitReview failed: ${review.code}: ${review.message}`)
  }
  process.stdout.write(`write: review accepted at ${review.url}\n`)

  // 3. Read the conversation comment back through the API.
  const comments = await api.conversationComments(SLUG, NUMBER, { pageSize: 100, maxItems: 100 }, signal)
  const savedComment = expectFound(
    comments.items,
    (comment) => comment.body === COMMENT_BODY,
    `the conversation comment body ${JSON.stringify(COMMENT_BODY)}`,
  )
  process.stdout.write(`PASS conversation comment visible: id=${savedComment.id}\n`)

  // 4. Read the review and its inline comment back; the URL's fragment is the id this provider chose to report.
  const reviewId = review.url.includes('#review-') ? review.url.slice(review.url.indexOf('#review-') + '#review-'.length) : ''
  if (reviewId.length === 0) fail(`success URL has no review id fragment: ${review.url}`)
  const reviews = await api.reviews(SLUG, NUMBER, { pageSize: 100, maxItems: 100 }, signal)
  const savedReview = expectFound(reviews.items, (item) => item.id === reviewId, `review id ${reviewId}`)
  const reviewComments = await api.reviewComments(SLUG, NUMBER, reviewId, { pageSize: 100, maxItems: 100 }, signal)
  const savedInline = expectFound(
    reviewComments.items,
    (comment) =>
      comment.body === INLINE_BODY
      && comment.path === inline.path
      && comment.subject_type === 'line',
    `the inline comment on ${inline.path}`,
  )
  if (savedInline.start_line !== inline.startLine || savedInline.end_line !== inline.endLine) {
    fail(`inline lines read back as ${savedInline.start_line}-${savedInline.end_line}, expected ${inline.startLine}-${inline.endLine}`)
  }
  if (savedInline.start_side !== 'right' || savedInline.end_side !== 'right') {
    fail(`inline sides read back as ${savedInline.start_side}/${savedInline.end_side}, expected right/right`)
  }
  process.stdout.write(`PASS review visible: id=${savedReview.id} state=${savedReview.state} url=${review.url}\n`)
  process.stdout.write(
    `PASS inline comment visible: id=${savedInline.id} path=${savedInline.path}`
      + ` lines=${savedInline.start_line}-${savedInline.end_line} sides=${savedInline.start_side}/${savedInline.end_side}\n`,
  )
  process.stdout.write('verify:write OK\n')
  return 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:write: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
