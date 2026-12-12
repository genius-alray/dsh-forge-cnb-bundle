/**
 * The Host half of the settings page's probe channel (`/forge-cnb`).
 *
 * The browser cannot read a token, a file, or the forge registry; it asks the Host. One endpoint, `status`, answers
 * both questions the page renders: the host's readiness (the same `ctx.forge.readiness` the change-request panel
 * reads, so the two can never disagree) and one connectivity record per watched repository.
 *
 * The handler follows the shipped precedent (`dsh-timeline/src/storage.ts`): owner-only, every payload re-validated
 * here, failures returned as one `code`/`message` pair, and an abort rethrown so the carrier can cancel. Nothing in
 * this module imports the connection package, so it is testable with a plain function call.
 */

import {
  MAX_PROBE_REPOS,
  REPOSITORY_SLUG,
  RPC_STATUS,
  type ReadinessView,
  type RepoConnectivity,
  type StatusValue,
  type ViewerPartialView,
} from './protocol.js'
import type { ViewerReadFailure } from './viewer.js'

/** Failure codes the browser half may surface; stable strings, not localized text. */
export const FORBIDDEN = 'forge-cnb/forbidden'
export const UNKNOWN_ENDPOINT = 'forge-cnb/unknown-endpoint'
export const BAD_REQUEST = 'forge-cnb/bad-request'
export const PROBE_FAILED = 'forge-cnb/probe-failed'

/** One failure in the connection RPC result shape. */
export interface RpcFailure {
  readonly code: string
  readonly message: string
  readonly details: object
}

/** The subset of the connection RPC result this handler produces. */
export type RpcHandlerResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: RpcFailure }

/** The peer facts the owner check reads (`PeerScope` structurally). */
export interface RpcPeerLike {
  readonly principal?: { readonly kind?: string } | undefined
}

/** What {@link createStatusHandler} needs; `index.ts` binds it to the live configuration and provider seams. */
export interface StatusHandlerOptions {
  /** The host whose readiness the light shows, from the current configuration. */
  readonly host: () => string
  /** The saved watch list, used when a payload names none. */
  readonly watchRepos: () => readonly string[]
  /** Readiness through the forge registry (`ctx.forge.readiness`). */
  readonly readiness: (signal: AbortSignal) => Promise<ReadinessView>
  /** Probe the requested repositories with the current token. */
  readonly probeRepos: (
    slugs: readonly string[],
    readiness: ReadinessView,
    signal: AbortSignal,
  ) => Promise<readonly RepoConnectivity[]>
  /**
   * The registered provider's last partial viewer read, if it left one.
   *
   * The browser cannot read the provider, and the contract's `ForgeViewerList` has no repository-level
   * failure, so this is how the page learns that a watched repository was unreachable.
   */
  readonly viewerFailure?: () => ViewerReadFailure | undefined
}

/** The decoded request: an omitted list means "the saved watch list". */
interface DecodedPayload {
  readonly repos?: readonly string[]
}

function failure(code: string, message: string): RpcHandlerResult {
  return { ok: false, error: { code, message, details: {} } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Map the provider's per-build diagnostic onto the wire shape the page decodes. */
function viewerPartialOf(failure: ViewerReadFailure): ViewerPartialView {
  return {
    host: failure.host,
    at: new Date(failure.at).toISOString(),
    failed: failure.failed.map((entry) => ({
      repository: entry.repository,
      filter: entry.filter,
      code: entry.failure.code,
      message: entry.failure.message,
    })),
  }
}

/**
 * Decode and bound one request payload.
 *
 * Accepts an omitted list (use the saved one) but refuses a list that is not made of repository slugs: a malformed
 * probe would only produce a confusing status row, and the Host schema is the second gate for what may be saved.
 *
 * @param payload - raw RPC payload.
 * @returns the decoded request, or undefined when it is not one.
 */
export function decodeStatusPayload(payload: unknown): DecodedPayload | undefined {
  if (payload === undefined || payload === null) return {}
  if (!isRecord(payload)) return undefined
  const repos = payload.repos
  if (repos === undefined) return {}
  if (!Array.isArray(repos) || repos.length > MAX_PROBE_REPOS) return undefined
  const values: string[] = []
  const seen = new Set<string>()
  for (const entry of repos) {
    if (typeof entry !== 'string') return undefined
    const slug = entry.trim()
    if (!REPOSITORY_SLUG.test(slug)) return undefined
    if (seen.has(slug)) continue
    seen.add(slug)
    values.push(slug)
  }
  return { repos: values }
}

/**
 * Build the `/forge-cnb` handler.
 *
 * @param options - live host/watch list and the two probe seams.
 * @returns the handler to pass to `ctx.connection.rpc.handle`.
 */
export function createStatusHandler(
  options: StatusHandlerOptions,
): (endpoint: string, payload: unknown, signal: AbortSignal, peer: RpcPeerLike | undefined) => Promise<RpcHandlerResult> {
  return async (endpoint, payload, signal, peer) => {
    signal.throwIfAborted()

    // Owner-only, like every shipped configuration channel: the token probe spends the user's credential.
    if (peer?.principal?.kind !== 'owner') {
      return failure(FORBIDDEN, 'CNB settings require owner access.')
    }
    if (endpoint !== RPC_STATUS) {
      return failure(UNKNOWN_ENDPOINT, `Unknown CNB endpoint ${JSON.stringify(endpoint)}.`)
    }
    const decoded = decodeStatusPayload(payload)
    if (decoded === undefined) {
      return failure(
        BAD_REQUEST,
        `A CNB probe names at most ${MAX_PROBE_REPOS} repositories as owner/repo or group/sub/repo.`,
      )
    }

    try {
      const readiness = await options.readiness(signal)
      signal.throwIfAborted()
      const repos = await options.probeRepos(decoded.repos ?? options.watchRepos(), readiness, signal)
      signal.throwIfAborted()
      const partial = options.viewerFailure?.()
      const value: StatusValue = {
        host: options.host(),
        readiness,
        repos,
        partial: partial === undefined ? null : viewerPartialOf(partial),
      }
      return { ok: true, value }
    } catch (error) {
      if (signal.aborted) throw error
      return failure(PROBE_FAILED, error instanceof Error ? error.message : String(error))
    }
  }
}
