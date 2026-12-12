#!/usr/bin/env node
/**
 * npm run verify:snapshot — read merge request #1 of `alray-lab/dsh-lab` live and compare it to the
 * committed expectation.
 *
 * This is the ticket's real-machine acceptance check. It boots **no DSH home** and touches no profile:
 * it imports the built provider, reads the token from `~/.cnb/token` (the same file `cnb login` writes),
 * calls `provider.fetch` for one ref through the real `HttpCnbApi`, and diffs the result field by field
 * against `test/fixtures/expected-pr-1.json`.
 *
 * The script is deliberately outside `npm test`: it needs the network and a live credential.
 *
 * Usage:
 *   npm run verify:snapshot              compare and print the field-by-field diff (exit 1 on a difference)
 *   npm run verify:snapshot -- --update  rewrite the committed expectation from the live answer, then print it
 *
 * Environment:
 *   CNB_VERIFY_PR   merge request number to read (default: 1)
 *   CNB_API_ENDPOINT  OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE  token file (default: ~/.cnb/token)
 */

import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createProvider } from '../lib/provider.js'
import { changeRequestKey } from '@deepseek-ai/dsh-experimental-forge'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EXPECTED_PATH = join(REPO_ROOT, 'test', 'fixtures', 'expected-pr-1.json')
const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' }
const NUMBER = Number(process.env.CNB_VERIFY_PR ?? '1')
const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')
const UPDATE = process.argv.includes('--update')

function fail(message) {
  process.stderr.write(`verify:snapshot: ${message}\n`)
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

/** Flatten a JSON object into `path -> value` so two snapshots diff field by field. */
function flatten(value, prefix = '', out = new Map()) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix.length === 0 ? key : `${prefix}.${key}`, out)
    }
    return out
  }
  out.set(prefix, value)
  return out
}

/** A one-line JSON rendering that stays readable in a terminal. */
function show(value) {
  const text = JSON.stringify(value)
  return text.length > 160 ? `${text.slice(0, 157)}...` : text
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
  process.stdout.write(`verify:snapshot: reading ${REPOSITORY.owner}/${REPOSITORY.name} #${NUMBER} from ${ENDPOINT}\n`)

  let results
  try {
    results = await provider.fetch([ref], AbortSignal.timeout(60_000))
  } catch (error) {
    fail(`the read threw: ${error?.stack ?? String(error)}`)
  }
  const result = results.get(changeRequestKey(ref))
  if (result === undefined) fail('the provider returned no result for the requested key')
  if (typeof result.code === 'string') fail(`the provider failed: ${result.code}: ${result.message}`)

  if (UPDATE) {
    await writeFile(EXPECTED_PATH, `${JSON.stringify(result, null, 2)}\n`)
    process.stdout.write(`verify:snapshot: wrote ${EXPECTED_PATH}\n\n`)
    process.stdout.write(`${show(result)}\n`)
    return 0
  }

  let expected
  try {
    expected = JSON.parse(await readFile(EXPECTED_PATH, 'utf8'))
  } catch (error) {
    fail(`cannot read ${EXPECTED_PATH}: ${error.code ?? error.message}; run with --update to record it`)
  }

  const actualFields = flatten(result)
  const expectedFields = flatten(expected)
  const paths = [...new Set([...expectedFields.keys(), ...actualFields.keys()])].sort()
  let equal = 0
  const different = []
  for (const path of paths) {
    const before = expectedFields.get(path)
    const after = actualFields.get(path)
    if (JSON.stringify(before) === JSON.stringify(after)) {
      equal += 1
      process.stdout.write(`  = ${path}: ${show(after)}\n`)
    } else {
      different.push(path)
      process.stdout.write(`  ! ${path}\n      expected: ${show(before)}\n      actual:   ${show(after)}\n`)
    }
  }

  process.stdout.write(
    `\nverify:snapshot: ${paths.length} fields, ${equal} equal, ${different.length} different`
      + (different.length === 0 ? ' — snapshot matches the committed expectation\n' : '\n'),
  )
  return different.length === 0 ? 0 : 1
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:snapshot: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
