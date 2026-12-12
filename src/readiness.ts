/**
 * The real readiness probe: `GET /user` with the currently resolved token.
 *
 * Readiness never throws. The panel renders `signIn.command` only for `unauthenticated`, so that is the
 * one state that carries the copyable `cnb login` command; a network failure carries its cause in
 * `message` and no sign-in command.
 */

import type { ForgeReadiness } from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError } from './api/failure.js'
import type { CnbApi } from './api/port.js'

/** The one command a CNB user runs to obtain a token. */
export const SIGN_IN_COMMAND = 'cnb login'

/** Inputs to {@link probeReadiness}. */
export interface ReadinessProbeOptions {
  /** Host being probed; recorded in messages so a multi-host configuration stays readable. */
  readonly host: string
  /** Cancellation from the registry or the panel. */
  readonly signal: AbortSignal
  /** Resolve the token for this host, or undefined when neither the GUI nor the environment nor the file has one. */
  readonly resolveToken: () => Promise<string | undefined>
  /** Build the transport for a resolved token. */
  readonly createApi: (token: string) => CnbApi
  /** Environment name used in the sign-in hint; defaults to `CNB_TOKEN`. */
  readonly tokenEnv?: string
}

/** Readiness plus the viewer login a successful probe learned, which `fetch` reuses. */
export interface ReadinessProbeResult {
  readonly readiness: ForgeReadiness
  /** `username` of the signed-in account, or null when the probe did not reach the host. */
  readonly viewer: string | null
}

function unauthenticated(message: string): ForgeReadiness {
  return { state: 'unauthenticated', message, signIn: { command: SIGN_IN_COMMAND } }
}

function unavailable(message: string): ForgeReadiness {
  return { state: 'unavailable', message, signIn: null }
}

/** Turn a transport rejection into the panel's read-only vocabulary. */
function failureReadiness(error: unknown): ForgeReadiness {
  if (error instanceof CnbApiError && error.code === 'unauthenticated') {
    return unauthenticated(error.message)
  }
  if (error instanceof CnbApiError) {
    return unavailable(error.message)
  }
  return unavailable(error instanceof Error ? error.message : String(error))
}

/**
 * Probe `/user` and report readiness.
 *
 * @param options host, signal, token resolution, and the transport factory.
 * @returns readiness and the viewer login when the probe succeeded.
 */
export async function probeReadiness(options: ReadinessProbeOptions): Promise<ReadinessProbeResult> {
  const tokenEnv = options.tokenEnv ?? 'CNB_TOKEN'

  let token: string | undefined
  try {
    token = await options.resolveToken()
  } catch (error) {
    return {
      readiness: unavailable(`CNB token resolution failed: ${error instanceof Error ? error.message : String(error)}`),
      viewer: null,
    }
  }

  if (token === undefined || token.trim().length === 0) {
    return {
      readiness: unauthenticated(
        `No CNB token is configured for ${options.host}; run \`${SIGN_IN_COMMAND}\` or set ${tokenEnv}`,
      ),
      viewer: null,
    }
  }

  try {
    const user = await options.createApi(token).user(options.signal)
    const viewer = typeof user.username === 'string' && user.username.trim().length > 0
      ? user.username.trim()
      : null
    return { readiness: { state: 'ready', message: null, signIn: null }, viewer }
  } catch (error) {
    return { readiness: failureReadiness(error), viewer: null }
  }
}
