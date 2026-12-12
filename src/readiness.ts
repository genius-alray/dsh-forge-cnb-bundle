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
 * The viewer login is deliberately not returned: `readReview` reads `GET /user` itself when it needs
 * authorship, so readiness carries only the panel's four states.
 *
 * @param options host, signal, token resolution, and the transport factory.
 * @returns the panel's readiness state.
 */
export async function probeReadiness(options: ReadinessProbeOptions): Promise<ForgeReadiness> {
  const tokenEnv = options.tokenEnv ?? 'CNB_TOKEN'

  let token: string | undefined
  try {
    token = await options.resolveToken()
  } catch (error) {
    return unavailable(`CNB token resolution failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (token === undefined || token.trim().length === 0) {
    return unauthenticated(
      `No CNB token is configured for ${options.host}; run \`${SIGN_IN_COMMAND}\` or set ${tokenEnv}`,
    )
  }

  try {
    await options.createApi(token).user(options.signal)
    return { state: 'ready', message: null, signIn: null }
  } catch (error) {
    return failureReadiness(error)
  }
}
