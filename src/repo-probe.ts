/**
 * Per-repository connectivity probes for the settings page.
 *
 * The readiness light answers "can the provider reach cnb.cool at all"; this answers "can it reach *this* watched
 * repository", which differs whenever a token lacks access to one repository or a slug names something that no longer
 * exists. The probe uses the same real `CnbApi` the provider uses, so the page cannot show a state the provider would
 * not also see.
 *
 * Readiness is the cheap gate: when it is not `ready`, probing N repositories would only repeat the same failure, so
 * every entry inherits that state without a network call.
 */

import { CnbApiError } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { ReadinessView, RepoConnectivity, RepoState } from './protocol.js'

/** Everything one probe needs; `index.ts` supplies the live token/transport seams. */
export interface RepoProbeOptions {
  /** Host the repositories belong to, used for token resolution. */
  readonly host: string
  /** Current readiness of the host; a non-ready answer short-circuits every probe. */
  readonly readiness: ReadinessView
  /** Resolve the token for this host; undefined means "no credential configured". */
  readonly resolveToken: () => Promise<string | undefined>
  /** Build the transport for a resolved token. */
  readonly createApi: (token: string) => CnbApi
  /** Cancellation from the RPC request. */
  readonly signal: AbortSignal
}

/** One-line message for any thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The state every repository inherits when readiness already failed.
 * @param readiness - the host's readiness answer.
 * @returns the state, or `ready` when a real probe should run.
 */
function inheritedState(readiness: ReadinessView): Exclude<RepoState, 'ready'> {
  return readiness.state === 'unauthenticated' ? 'unauthenticated' : 'unavailable'
}

/**
 * Probe one repository with the current token.
 *
 * Aborts are control flow, not connectivity: they are rethrown so the transport can cancel the request, matching the
 * provider's own readiness path. Every other failure becomes a bounded state.
 *
 * @param slug - repository slug as configured.
 * @param options - host, readiness, seam factories, and cancellation.
 * @returns the repository's connectivity.
 */
export async function probeRepository(slug: string, options: RepoProbeOptions): Promise<RepoConnectivity> {
  options.signal.throwIfAborted()

  if (options.readiness.state !== 'ready') {
    return { slug, ok: false, state: inheritedState(options.readiness), message: null }
  }

  let token: string | undefined
  try {
    token = await options.resolveToken()
  } catch (error) {
    return { slug, ok: false, state: 'unavailable', message: `token resolution failed: ${messageOf(error)}` }
  }
  if (token === undefined || token.trim().length === 0) {
    return { slug, ok: false, state: 'unauthenticated', message: null }
  }

  try {
    options.signal.throwIfAborted()
    await options.createApi(token).repository(slug, options.signal)
    return { slug, ok: true, state: 'ready', message: null }
  } catch (error) {
    if (options.signal.aborted) throw error
    if (error instanceof CnbApiError && error.code === 'unauthenticated') {
      return { slug, ok: false, state: 'unauthenticated', message: error.message }
    }
    return { slug, ok: false, state: 'unavailable', message: messageOf(error) }
  }
}

/**
 * Probe every watched repository in input order.
 *
 * Sequential rather than concurrent keeps one settings-page check to a bounded number of in-flight requests and lets
 * an abort stop between repositories.
 *
 * @param slugs - repositories to probe, already validated and bounded by the RPC payload parser.
 * @param options - host, readiness, seam factories, and cancellation.
 * @returns one connectivity record per slug, in the same order.
 */
export async function probeRepositories(
  slugs: readonly string[],
  options: RepoProbeOptions,
): Promise<RepoConnectivity[]> {
  if (options.readiness.state !== 'ready') {
    const state = inheritedState(options.readiness)
    return slugs.map((slug) => ({ slug, ok: false, state, message: null }))
  }
  const results: RepoConnectivity[] = []
  for (const slug of slugs) {
    options.signal.throwIfAborted()
    results.push(await probeRepository(slug, options))
  }
  return results
}
