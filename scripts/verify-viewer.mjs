#!/usr/bin/env node
/**
 * npm run verify:viewer — read the viewer lists and `findByHead` live against `alray-lab/dsh-lab`.
 *
 * This is ticket 08's real-machine acceptance check. It boots no DSH home and touches no profile: it
 * imports the built provider, reads the token from `~/.cnb/token` (the file `cnb login` writes), and calls
 * the provider through the real `HttpCnbApi`.
 *
 * What one run does:
 *
 *   1. Configure `watchRepos: ['alray-lab/dsh-lab']` and assert the declared capability: `authored` and
 *      `involved` only, never `review-requested`.
 *   2. List both filters for every state and order (open/closed/merged × updated/newest/oldest), print the
 *      first few items of each list, and assert PR #1 appears in the open authored lists.
 *   3. Run `findByHead('feat/probe')` and assert PR #1 is found, then `findByHead('main')` and assert the
 *      default branch resolves to no merge request.
 *
 * The script is deliberately outside `npm test`: it needs the network and a live credential.
 *
 * Usage:
 *   npm run verify:viewer
 *
 * Environment:
 *   CNB_VIEWER_REPO   watched repository slug (default: alray-lab/dsh-lab)
 *   CNB_VIEWER_BRANCH branch that PR #1 heads (default: feat/probe)
 *   CNB_VIEWER_PR     merge request number the run asserts (default: 1)
 *   CNB_API_ENDPOINT  OpenAPI base URL (default: https://api.cnb.cool)
 *   CNB_TOKEN_FILE    token file (default: ~/.cnb/token)
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createProvider } from '../lib/provider.js'

const SLUG = process.env.CNB_VIEWER_REPO?.trim() || 'alray-lab/dsh-lab'
const BRANCH = process.env.CNB_VIEWER_BRANCH?.trim() || 'feat/probe'
const NUMBER = Number(process.env.CNB_VIEWER_PR ?? '1')
const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'
const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')
const HOST = 'cnb.cool'

const STATES = ['open', 'closed', 'merged']
const ORDERS = ['updated', 'newest', 'oldest']
const FILTERS = ['authored', 'involved']

function fail(message) {
  process.stderr.write(`verify:viewer: ${message}\n`)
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
  const token = document?.auths?.[HOST]?.access_token
  if (typeof token !== 'string' || token.trim().length === 0) {
    fail(`${TOKEN_FILE} has no auths["${HOST}"].access_token; run \`cnb login\` first`)
  }
  return token.trim()
}

/** One readable line per item: number, state, and title. */
function showItem(item) {
  return `#${item.ref.number} ${item.state} ${item.title}`
}

async function main() {
  const token = await readToken()
  const provider = createProvider({
    hosts: [HOST],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: ENDPOINT,
    // Below the registry's own 30 000 ms fetch deadline, so this inner bound fires first.
    fetchTimeoutMs: 20_000,
    watchRepos: [SLUG],
    maxViewerItems: 50,
    // No DSH home: the token is the file `cnb login` writes, and nothing else is consulted.
    resolveToken: async () => token,
  })

  const viewer = provider.viewer
  if (viewer === undefined) fail('the provider declared no viewer capability, so the panel would show "not configured"')
  const filters = [...viewer.filters]
  process.stdout.write(`verify:viewer: viewer hosts=${viewer.hosts.join(',')} maxItems=${viewer.maxItems} filters=${filters.join(',')}\n`)
  if (viewer.filters.has('review-requested')) fail('review-requested must never be declared: CNB cannot read it across repositories')
  if (filters.length !== 2 || !viewer.filters.has('authored') || !viewer.filters.has('involved')) {
    fail(`expected exactly authored+involved, got ${filters.join(',')}`)
  }

  let authoredOpen = []
  for (const state of STATES) {
    for (const order of ORDERS) {
      for (const filter of FILTERS) {
        const result = await provider.listForViewer(
          { host: HOST, filter, repository: null, limit: 10, state, order, author: null },
          AbortSignal.timeout(60_000),
        )
        if ('code' in result) {
          fail(`listForViewer(${state}/${order}/${filter}) failed: ${result.code}: ${result.message}`)
        }
        const shown = result.items.slice(0, 3).map(showItem)
        process.stdout.write(
          `verify:viewer: ${state.padEnd(6)} ${order.padEnd(7)} ${filter.padEnd(8)} viewer=${result.viewer} `
            + `items=${result.items.length} total=${result.total}`
            + (shown.length === 0 ? '\n' : `\n    ${shown.join('\n    ')}\n`),
        )
        if (state === 'open' && filter === 'authored' && order === 'updated') authoredOpen = result.items
      }
    }
  }

  if (!authoredOpen.some((item) => item.ref.number === NUMBER)) {
    fail(`PR #${NUMBER} does not appear in the open authored list of ${SLUG}`)
  }
  process.stdout.write(`verify:viewer: PR #${NUMBER} appears in the open authored list\n`)

  const repository = { forge: 'cnb', host: HOST, owner: SLUG.split('/')[0], name: SLUG.split('/').slice(1).join('/') }
  const found = await provider.findByHead(repository, BRANCH, AbortSignal.timeout(60_000))
  const onDefault = await provider.findByHead(repository, 'main', AbortSignal.timeout(60_000))
  process.stdout.write(
    `verify:viewer: findByHead(${BRANCH}) -> ${found.map((ref) => `#${ref.number}`).join(', ') || 'nothing'}\n`,
  )
  process.stdout.write(
    `verify:viewer: findByHead(main) -> ${onDefault.map((ref) => `#${ref.number}`).join(', ') || 'nothing'}\n`,
  )
  if (!found.some((ref) => ref.number === NUMBER)) fail(`findByHead(${BRANCH}) did not find PR #${NUMBER}`)
  if (onDefault.length !== 0) fail(`findByHead(main) must find nothing, got ${onDefault.length} ref(s)`)

  process.stdout.write('verify:viewer: viewer lists and findByHead match the recorded truth\n')
  return 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`verify:viewer: internal error: ${error?.stack ?? String(error)}\n`)
}
process.exitCode = code
