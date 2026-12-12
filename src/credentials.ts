/**
 * Token resolution for the CNB transport.
 *
 * Order, exactly as the SPEC and the GUI seam require:
 *
 *   1. the value stored through `ctx.credentials` (the GUI writes the token under the `tokenEnv` ref),
 *   2. the environment variable named by `tokenEnv`,
 *   3. `~/.cnb/token` — the file the `cnb` CLI writes — whose real shape is
 *      `{"auths": {"cnb.cool": {"access_token": "…"}}}`.
 *
 * Missing services and missing/malformed files are absence, never an exception: this runs on the
 * readiness path, which must always answer. The token is never logged, and no caller gets it but the
 * transport.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The part of the DSH credentials service this provider uses; keeping it structural keeps dsh-credentials optional. */
export interface CredentialsServiceLike {
  resolve(ref: string): Promise<{ readonly value?: string } | undefined>
}

/** Where a token came from, for diagnostics and tests. Never includes the token itself. */
export type CnbTokenSource = 'credentials' | 'env' | 'file'

/** A token and its origin. */
export interface CnbToken {
  readonly token: string
  readonly source: CnbTokenSource
}

/** Inputs to {@link resolveCnbToken}. */
export interface CnbTokenOptions {
  /** Environment-variable name the GUI and the user share, such as `CNB_TOKEN`. */
  readonly tokenEnv: string
  /** Hosts from the provider configuration; the token file is keyed by one of them. */
  readonly hosts?: readonly string[]
  /** The host being probed, preferred over `hosts` when the file carries several. */
  readonly host?: string
  /** Home directory to read `~/.cnb/token` from; defaults to the OS home. */
  readonly homeDir?: string
  /** Environment to read `tokenEnv` from; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** The optional credentials service (`ctx.credentials`), when the composition mounts it. */
  readonly credentials?: CredentialsServiceLike
}

/** One `access_token` entry of the token file. */
interface CnbTokenFileEntry {
  readonly access_token?: string
  readonly token?: string
}

/** The token file the `cnb` CLI writes. */
interface CnbTokenFile {
  /** Keyed by host, for example `{"cnb.cool": {"access_token": "…"}}`. */
  readonly auths?: Readonly<Record<string, CnbTokenFileEntry | string>>
  /** Not the shape the CLI writes, tolerated because older copies exist in the wild. */
  readonly access_token?: string
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** A token entry may be `{access_token}`, `{token}`, or the bare string some tools write. */
function entryToken(entry: CnbTokenFileEntry | string | undefined): string | undefined {
  if (typeof entry === 'string') return nonEmpty(entry)
  if (entry === undefined || entry === null || typeof entry !== 'object') return undefined
  return nonEmpty(entry.access_token) ?? nonEmpty(entry.token)
}

/** The host keys to try, in the order that avoids serving one host's token to another. */
function hostCandidates(options: CnbTokenOptions): readonly string[] {
  const candidates = [options.host, ...(options.hosts ?? [])]
  const seen = new Set<string>()
  const hosts: string[] = []
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed === undefined || trimmed.length === 0) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    hosts.push(trimmed)
  }
  if (hosts.length === 0) hosts.push('cnb.cool')
  return hosts
}

/** Pick the token for one of `hosts`; prefer an exact key, then a case-insensitive one. */
function fileToken(document: CnbTokenFile, options: CnbTokenOptions): string | undefined {
  const auths = document.auths
  if (auths !== undefined && auths !== null && typeof auths === 'object') {
    const keys = Object.keys(auths)
    for (const host of hostCandidates(options)) {
      const exact = keys.find((key) => key === host)
      if (exact !== undefined) {
        const token = entryToken(auths[exact])
        if (token !== undefined) return token
      }
      const insensitive = keys.find((key) => key.toLowerCase() === host.toLowerCase())
      if (insensitive !== undefined) {
        const token = entryToken(auths[insensitive])
        if (token !== undefined) return token
      }
    }
  }
  return nonEmpty(document.access_token)
}

/** Read and parse `~/.cnb/token`. Every failure means "no token", never a thrown error. */
async function tokenFromFile(options: CnbTokenOptions): Promise<string | undefined> {
  const home = options.homeDir?.trim() || homedir()
  try {
    const text = await readFile(join(home, '.cnb', 'token'), 'utf8')
    const document = JSON.parse(text) as CnbTokenFile
    if (document === null || typeof document !== 'object') return undefined
    return fileToken(document, options)
  } catch {
    return undefined
  }
}

/** Read the credentials service without requiring `dsh-credentials` as a dependency. */
async function tokenFromCredentials(options: CnbTokenOptions): Promise<string | undefined> {
  const credentials = options.credentials
  if (credentials === undefined || typeof credentials.resolve !== 'function') return undefined
  try {
    return nonEmpty((await credentials.resolve(options.tokenEnv))?.value)
  } catch {
    return undefined
  }
}

/**
 * Resolve the CNB token in the documented order.
 *
 * @param options token environment name, hosts, home, and the optional credentials service.
 * @returns the token and its source, or undefined when none of the three layers holds one.
 */
export async function resolveCnbToken(options: CnbTokenOptions): Promise<CnbToken | undefined> {
  const environment = options.env ?? process.env
  const fromCredentials = await tokenFromCredentials(options)
  if (fromCredentials !== undefined) return { token: fromCredentials, source: 'credentials' }

  const fromEnvironment = nonEmpty(environment[options.tokenEnv])
  if (fromEnvironment !== undefined) return { token: fromEnvironment, source: 'env' }

  const fromFile = await tokenFromFile(options)
  if (fromFile !== undefined) return { token: fromFile, source: 'file' }

  return undefined
}
