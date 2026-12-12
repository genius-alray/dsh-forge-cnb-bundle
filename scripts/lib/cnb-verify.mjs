/**
 * Shared plumbing for the `scripts/verify-*.mjs` real-machine checks.
 *
 * Each script is a standalone CLI, but they all read the same token file, address the same default sandbox
 * repository, and print failures in the same `<tool>: <message>` shape. Keeping that here means a change to
 * the token-file shape or the endpoint default is one edit, not nine.
 *
 * This module is deliberately CLI-only: `verify:home` has its own harness in `verify-home.mjs`, and nothing
 * under `src/` may import these files.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The only host the live scripts address. */
export const CNB_HOST = 'cnb.cool'

/** The sandbox repository the recordings and live checks were taken against. */
export const DEFAULT_REPOSITORY = Object.freeze({
  forge: 'cnb',
  host: CNB_HOST,
  owner: 'alray-lab',
  name: 'dsh-lab',
})

/** OpenAPI base URL, overridable for a mirror. */
export const ENDPOINT = process.env.CNB_API_ENDPOINT?.trim() || 'https://api.cnb.cool'

/** The file `cnb login` writes. */
export const TOKEN_FILE = process.env.CNB_TOKEN_FILE?.trim() || join(homedir(), '.cnb', 'token')

/**
 * Build the script's `fail`, so every failure is prefixed with the script that failed.
 *
 * @param {string} tool script name, e.g. `verify:diff`
 * @returns {(message: string) => never} a function that prints to stderr and exits 1
 */
export function createFail(tool) {
  return (message) => {
    process.stderr.write(`${tool}: ${message}\n`)
    process.exit(1)
  }
}

/**
 * Read the access token the way `cnb login` stores it; never print it.
 *
 * @param {(message: string) => never} fail the caller's failure reporter
 * @param {string} [host] host key inside `auths`
 * @returns {Promise<string>} the trimmed token
 */
export async function readToken(fail, host = CNB_HOST) {
  let document
  try {
    document = JSON.parse(await readFile(TOKEN_FILE, 'utf8'))
  } catch (error) {
    fail(`cannot read ${TOKEN_FILE}: ${error.code ?? error.message}; run \`cnb login\` first`)
  }
  const token = document?.auths?.[host]?.access_token
  if (typeof token !== 'string' || token.trim().length === 0) {
    fail(`${TOKEN_FILE} has no auths[${JSON.stringify(host)}].access_token; run \`cnb login\` first`)
  }
  return token.trim()
}

/**
 * A repository slug as the contract's `ForgeRepository`.
 *
 * @param {string} slug `owner/name` or `group/sub/name`
 * @returns {{forge: 'cnb', host: string, owner: string, name: string}}
 */
export function repositoryOf(slug) {
  const segments = slug.split('/').filter((segment) => segment.length > 0)
  const name = segments.pop() ?? slug
  return { forge: 'cnb', host: CNB_HOST, owner: segments.join('/'), name }
}
