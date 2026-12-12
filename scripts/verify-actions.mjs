#!/usr/bin/env node
/**
 * npm run verify:actions — the one-shot destructive acceptance check for merge/close/reopen.
 *
 * This is a ONE-SHOT script, not a repeatable gate: it merges its reserved merge request #2, and PR #2 is
 * merged by design (the merge is the step that proves the action). A rerun therefore needs a fresh open merge
 * request: change the fixed `NUMBER` above or recreate the reserved fixture request.
 *
 * It uses the real `HttpCnbApi` (no fake) and the token `cnb login` wrote to `~/.cnb/token`, drives the provider's
 * three write actions against `alray-lab/dsh-lab` merge request #2, and prints the state CNB reports after each
 * step:
 *
 *   1. stale guard (non-destructive): merge with a bogus head must answer `stale` and leave the request untouched;
 *   2. close: the request must report `state=closed`;
 *   3. reopen: the request must report `state=open` again;
 *   4. merge (squash): the request must report `is_merged=true` with `closed_at` set.
 *
 * `--live` is required because the close/reopen/merge steps are destructive. The request number is fixed at 2: the
 * reserved merge/close/reopen fixture request. This script never reads or writes merge request #1.
 *
 * It is deliberately outside `npm test`: it needs the network and a live credential.
 *
 * Usage:
 *   npm run verify:actions -- --live
 *
 * Environment:
 *   CNB_API_ENDPOINT  OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE    token file (default: ~/.cnb/token)
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHttpCnbApi } from '../lib/api/http.js'
import { createProvider } from '../lib/provider.js'

/** The reserved ticket-07 anchor. Fixed on purpose: never accept another number, least of all PR #1. */
const NUMBER = 2
const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' }
const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')
const LIVE = process.argv.includes('--live')

function fail(message) {
  process.stderr.write(`verify:actions: FAIL ${message}\n`)
  process.exit(1)
}

function step(name, detail) {
  process.stdout.write(`verify:actions: step=${name} ${detail}\n`)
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

/** The fields every step reports, in one line each. */
function observe(pull) {
  return `state=${pull.state} is_merged=${pull.is_merged === true} closed_at=${JSON.stringify(pull.closed_at ?? '')}`
}

/** The single-PR read used for evidence, through the real transport. */
async function readPull(api, signal) {
  return api.pull('alray-lab/dsh-lab', NUMBER, signal)
}

/**
 * Poll the merge preview until CNB stops recomputing it after the reopen. Reopening drops
 * `mergeable_state` to `checking` for a few seconds; merging during that window is refused with 409 "the pull
 * can not merge yet". These are read retries only — the merge action itself is never retried.
 */
async function waitMergeable(api, signal) {
  const deadline = Date.now() + 30_000
  for (;;) {
    const pull = await readPull(api, signal)
    const state = pull.mergeable_state
    if (state === 'mergeable') return pull
    if (state === 'conflict') fail(`merge request #${NUMBER} reports mergeable_state="conflict" after reopen`)
    if (Date.now() >= deadline) {
      fail(`merge request #${NUMBER} did not settle to mergeable within 30s (last ${JSON.stringify(state)})`)
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

async function main() {
  if (!LIVE) {
    process.stderr.write('verify:actions: this check closes, reopens, and merges merge request #2.\n')
    process.stderr.write('Re-run with `npm run verify:actions -- --live` to acknowledge that.\n')
    return 2
  }

  const token = await readToken()
  const signal = AbortSignal.timeout(60_000)
  const api = createHttpCnbApi({ endpoint: ENDPOINT, token, fetchTimeoutMs: 20_000 })
  const provider = createProvider({
    hosts: ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: ENDPOINT,
    fetchTimeoutMs: 20_000,
    snapshotBatchSize: 4,
    briefBatchSize: 8,
    // No DSH home: the token is the file `cnb login` writes, and nothing else is consulted.
    resolveToken: async () => token,
  })
  const ref = { repository: REPOSITORY, number: NUMBER }

  process.stdout.write(
    `verify:actions: ${REPOSITORY.owner}/${REPOSITORY.name} #${NUMBER} via ${ENDPOINT}\n`,
  )

  // Refuse to start unless this is the reserved, still-open request. A closed/merged #2 cannot run the sequence.
  const before = await readPull(api, signal)
  step('read', observe(before))
  if (before.state !== 'open' || before.is_merged === true) {
    fail(`merge request #${NUMBER} must start open and unmerged; it reports ${observe(before)}`)
  }
  const headSha = before.head.sha

  // 1. Stale guard, non-destructive: a bogus confirmation must be refused before any merge request is sent.
  const stale = await provider.merge(ref, { method: 'squash', headSha: '0'.repeat(40) }, signal)
  if (stale === undefined || stale.code !== 'stale') {
    fail(`a bogus headSha must answer stale, got ${JSON.stringify(stale)}`)
  }
  const afterStale = await readPull(api, signal)
  step('stale-guard', `result=stale observed=${observe(afterStale)} message=${JSON.stringify(stale.message)}`)
  if (afterStale.state !== 'open' || afterStale.is_merged === true) {
    fail(`the stale merge wrote something: ${observe(afterStale)}`)
  }
  if (afterStale.head.sha !== headSha) {
    fail(`the stale merge moved the head: ${headSha} -> ${afterStale.head.sha}`)
  }

  // 2. Close, then read the state back through the transport as the evidence.
  const close = await provider.changeState(ref, 'close', signal)
  if (close !== undefined) fail(`close failed: ${JSON.stringify(close)}`)
  const closed = await readPull(api, signal)
  step('close', observe(closed))
  if (closed.state !== 'closed' || closed.is_merged === true) {
    fail(`close did not produce state=closed: ${observe(closed)}`)
  }

  // 3. Reopen, then read the state back.
  const reopen = await provider.changeState(ref, 'reopen', signal)
  if (reopen !== undefined) fail(`reopen failed: ${JSON.stringify(reopen)}`)
  const reopened = await readPull(api, signal)
  step('reopen', observe(reopened))
  if (reopened.state !== 'open' || reopened.is_merged === true) {
    fail(`reopen did not produce state=open: ${observe(reopened)}`)
  }

  // 4. Merge with the head the reopened request reports, after its merge preview settles.
  const settled = await waitMergeable(api, signal)
  step('mergeable', `mergeable_state=${JSON.stringify(settled.mergeable_state)} head=${settled.head.sha}`)
  const merge = await provider.merge(ref, { method: 'squash', headSha: settled.head.sha }, signal)
  if (merge !== undefined) fail(`merge failed: ${JSON.stringify(merge)}`)
  const merged = await readPull(api, signal)
  step('merge', observe(merged))
  if (merged.state !== 'closed' || merged.is_merged !== true) {
    fail(`merge did not produce state=closed + is_merged=true: ${observe(merged)}`)
  }
  if (typeof merged.closed_at !== 'string' || merged.closed_at.trim().length === 0) {
    fail(`the merged request has no closed_at: ${JSON.stringify(merged.closed_at)}`)
  }
  step('merged_by', JSON.stringify(merged.merged_by?.username ?? null))

  process.stdout.write(
    `verify:actions: PASS #${NUMBER} closed -> reopened -> merged, final state=closed `
      + `is_merged=true closed_at=${JSON.stringify(merged.closed_at)}\n`,
  )
  return 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:actions: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
