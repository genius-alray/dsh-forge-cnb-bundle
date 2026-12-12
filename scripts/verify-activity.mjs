#!/usr/bin/env node
/**
 * npm run verify:activity — read the description, the activity timeline, and reviewer candidates of merge
 * request #1 live, through the real `CnbApi`.
 *
 * This is ticket 11's real-machine acceptance check. It boots **no DSH home** and touches no profile: it
 * imports the built provider, reads the token from `~/.cnb/token` (the same file `cnb login` writes), and
 * prints what `readDescription`, `readActivity`, and `reviewerCandidates` return.
 *
 * The script is deliberately outside `npm test`: it needs the network and a live credential.
 *
 * Usage:
 *   npm run verify:activity
 *
 * Environment:
 *   CNB_VERIFY_PR        merge request number to read (default: 1)
 *   CNB_VERIFY_QUERY     reviewer-candidate query (default: alray)
 *   CNB_API_ENDPOINT     OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE       token file (default: ~/.cnb/token)
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createProvider } from '../lib/provider.js'

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' }
const NUMBER = Number(process.env.CNB_VERIFY_PR ?? '1')
const CANDIDATE_QUERY = process.env.CNB_VERIFY_QUERY ?? 'alray'
const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')

function fail(message) {
  process.stderr.write(`verify:activity: ${message}\n`)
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

/** One line of text, shortened so a long comment does not bury the timeline. */
function compact(text, limit = 100) {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length === 0) return '(empty)'
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

/** The part of an activity item that is not its kind, time, or actor. */
function detailOf(item) {
  switch (item.kind) {
    case 'comment': return compact(item.body)
    case 'review': return `${item.verdict}, comments=${item.comments}: ${compact(item.body)}`
    case 'commit': return `${item.sha.slice(0, 12)}  ${compact(item.title)}`
    default: return item.kind
  }
}

/** The actor as one token, `(no account)` when the host named none. */
function actorOf(item) {
  if (item.actor === null) return '(no account)'
  return item.actor.bot ? `${item.actor.login} [bot]` : item.actor.login
}

async function main() {
  const token = await readToken()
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

  const ref = { repository: REPOSITORY, number: NUMBER }
  process.stdout.write(`verify:activity: reading ${REPOSITORY.owner}/${REPOSITORY.name} #${NUMBER} from ${ENDPOINT}\n`)

  const readDescription = provider.readDescription
  const readActivity = provider.readActivity
  const reviewerCandidates = provider.reviewerCandidates
  if (readDescription === undefined || readActivity === undefined || reviewerCandidates === undefined) {
    fail('the built provider omits one of readDescription/readActivity/reviewerCandidates')
  }

  let description
  try {
    description = await readDescription.call(provider, ref, AbortSignal.timeout(60_000))
  } catch (error) {
    fail(`readDescription threw: ${error?.stack ?? String(error)}`)
  }
  if ('code' in description) fail(`readDescription failed: ${description.code}: ${description.message}`)
  const firstLine = (description.body.split(/\r?\n/, 1)[0] ?? '').trim()
  process.stdout.write('\ndescription\n')
  process.stdout.write(`  body first line: ${firstLine.length === 0 ? '(empty)' : firstLine}\n`)
  process.stdout.write(
    '  labels: '
      + (description.labels.length === 0
        ? '(none)'
        : description.labels.map((label) => `${label.name}${label.color === null ? '' : ` (#${label.color})`}`).join(', '))
      + '\n',
  )
  process.stdout.write(`  createdAt: ${description.createdAt}\n`)
  process.stdout.write(
    `  images: ${Object.keys(description.images).length} mapped, expires ${description.imagesExpireAt ?? 'n/a'}\n`,
  )

  let activity
  try {
    activity = await readActivity.call(provider, ref, AbortSignal.timeout(60_000))
  } catch (error) {
    fail(`readActivity threw: ${error?.stack ?? String(error)}`)
  }
  if ('code' in activity) fail(`readActivity failed: ${activity.code}: ${activity.message}`)
  process.stdout.write(
    `\nactivity: ${activity.items.length} item(s), truncated=${activity.truncated}, viewerCanComment=${activity.viewerCanComment}\n`,
  )
  for (const item of activity.items) {
    process.stdout.write(`  ${item.at}  ${item.kind.padEnd(7)}  ${actorOf(item).padEnd(18)}  ${detailOf(item)}\n`)
  }

  let candidates
  try {
    candidates = await reviewerCandidates.call(provider, ref, CANDIDATE_QUERY, AbortSignal.timeout(60_000))
  } catch (error) {
    fail(`reviewerCandidates threw: ${error?.stack ?? String(error)}`)
  }
  if ('code' in candidates) fail(`reviewerCandidates failed: ${candidates.code}: ${candidates.message}`)
  process.stdout.write(`\nreviewerCandidates(${JSON.stringify(CANDIDATE_QUERY)}): ${candidates.length} candidate(s)\n`)
  for (const candidate of candidates) {
    process.stdout.write(
      `  ${candidate.login}  name=${candidate.name ?? 'null'}  avatar=${candidate.avatarUrl ?? 'null'}`
        + `  suggested=${candidate.suggested}\n`,
    )
  }
  return 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:activity: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
