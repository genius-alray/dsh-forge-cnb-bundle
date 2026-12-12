/**
 * The small helpers every provider module shares.
 *
 * These exist once so a behaviour cannot drift between the read paths, the write paths, and the transport
 * resolution they all spend:
 *
 * - `messageOf` is the one-line explanation of a thrown value used in failure messages.
 * - `rethrowIfAborted` is cancellation control flow: an aborted call is the caller's decision, never a
 *   `ForgeFailure`, and the registry discards it.
 * - `isFailure` separates a resolved transport (or a resolved session) from the failure that replaced it.
 * - `nonEmpty` turns CNB's empty-string-means-absent into `undefined` once.
 * - `resolveApi` resolves the token and builds the one transport for a host, with the one "no token"
 *   wording every path uses.
 */

import type { ForgeActionFailure, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'

/** The one-line message of any thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Abort-shaped failures are the caller's cancellation, never a `ForgeFailure` the caller should see. */
export function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the operation was cancelled')
}

/** Separate a resolved value from the failure that replaced it. */
export function isFailure(value: unknown): value is ForgeFailure {
  return typeof (value as ForgeFailure).code === 'string'
}

/** The write vocabulary's version of {@link isFailure}; `ForgeActionFailure` has different codes. */
export function isActionFailure(value: unknown): value is ForgeActionFailure {
  return typeof (value as ForgeActionFailure).code === 'string'
}

/** An empty CNB string means "absent"; the contract wants null or undefined there, not `""`. */
export function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/** The token/transport seam every reader and writer takes from `index.ts` or from a test. */
export interface TokenAndTransport {
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
}

/**
 * Resolve the token for `host` and build the transport, or say why one could not be built.
 *
 * A missing token is `unauthenticated` (the call never reached the host). A token-resolution failure is
 * mapped through `asForgeFailure`, so a transport-shaped error keeps its code and anything else is
 * `unavailable`.
 *
 * @param deps token resolution and transport construction.
 * @param host host the change request belongs to.
 * @returns the transport, or the read failure that replaced it.
 */
export async function resolveApi(deps: TokenAndTransport, host: string): Promise<CnbApi | ForgeFailure> {
  let token: string | undefined
  try {
    token = await deps.resolveToken(host)
  } catch (error) {
    return asForgeFailure(error)
  }
  if (token === undefined || token.trim().length === 0) {
    return {
      code: 'unauthenticated',
      message: `No CNB token is configured for ${host}; run \`cnb login\` or set the token environment variable`,
    }
  }
  return deps.apiForToken(token.trim())
}
