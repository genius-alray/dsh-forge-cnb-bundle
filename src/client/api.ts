/**
 * The browser half's two Host calls, isolated from React so they can be unit-tested in Node.
 *
 *   1. `requestStatus` wraps the `/forge-cnb` RPC and decodes its answer. The transport error and the malformed answer
 *      stay distinguishable, because the page words them differently.
 *   2. The credential helpers write the token through `remote.credentials` only. There is deliberately no config
 *      field and no `role('secret')`: the credential store is the one place a token may live.
 *
 * Types here are structural copies of the generated Remote shapes, so this module does not depend on the generated
 * client assembly. Values are projected field by field; nothing but `masked` ever crosses back from the store.
 */

import { decodeStatus } from './model.ts'
import { RPC_CHANNEL, RPC_STATUS, type StatusValue } from '../protocol.ts'

/** `RemoteResult<T>` as the generated Remote client returns it (the failure carries a message). */
export type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string; readonly code?: string } }

/** The `connection.rpc` face the page needs. */
export interface RpcLike {
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<RemoteResultLike<unknown>>
}

/** One credential reference's presence, exactly the fields the generated Remote projects. */
export interface TokenPresence {
  readonly configured: boolean
  readonly writable: boolean
  readonly source?: string
  readonly masked?: string
}

/** The `remote.credentials` face the page needs. */
export interface CredentialsRemoteLike {
  describe(refs: string[]): Promise<RemoteResultLike<Record<string, TokenPresence>>>
  set(ref: string, value: string): Promise<RemoteResultLike<void>>
  unset(ref: string): Promise<RemoteResultLike<void>>
}

/** The three outcomes the status region must tell apart. */
export type StatusOutcome =
  | { readonly kind: 'status'; readonly status: StatusValue }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'invalid' }

/**
 * Ask the Host to probe the host and each saved repository.
 *
 * @param caller - the connection RPC face.
 * @param repos - saved watch list; always sent explicitly so the Host never substitutes its own.
 * @param signal - cancellation from the page.
 * @returns the typed status, the Host's refusal, or a malformed-answer marker.
 */
export async function requestStatus(
  caller: RpcLike,
  repos: readonly string[],
  signal: AbortSignal,
): Promise<StatusOutcome> {
  const result = await caller.call(RPC_CHANNEL, RPC_STATUS, { repos }, signal)
  if (!result.ok) return { kind: 'failed', message: result.error.message }
  const status = decodeStatus(result.value)
  return status === undefined ? { kind: 'invalid' } : { kind: 'status', status }
}

function projectPresence(value: unknown): TokenPresence | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.configured !== 'boolean') return undefined
  const presence: TokenPresence = {
    configured: record.configured,
    writable: record.writable === true,
    ...(typeof record.source === 'string' ? { source: record.source } : {}),
    ...(typeof record.masked === 'string' ? { masked: record.masked } : {}),
  }
  return presence
}

/**
 * Read the token badge without ever receiving the value.
 *
 * @param credentials - the `remote.credentials` face.
 * @param ref - credential reference (`tokenEnv`).
 * @returns the presence badge, or undefined when the host could not answer.
 */
export async function describeToken(
  credentials: CredentialsRemoteLike,
  ref: string,
): Promise<TokenPresence | undefined> {
  const result = await credentials.describe([ref])
  if (!result.ok) return undefined
  const presence = projectPresence(result.value[ref])
  // A reference the answer omitted is not evidence of a stored token.
  return presence ?? { configured: false, writable: false }
}

/**
 * Store a token through the credential service, never through configuration.
 * @param credentials - the `remote.credentials` face.
 * @param ref - credential reference (`tokenEnv`).
 * @param value - the token to store.
 * @returns the Host's refusal message, or undefined on success.
 */
export async function saveToken(
  credentials: CredentialsRemoteLike,
  ref: string,
  value: string,
): Promise<string | undefined> {
  const result = await credentials.set(ref, value)
  return result.ok ? undefined : result.error.message
}

/**
 * Remove the stored token.
 * @param credentials - the `remote.credentials` face.
 * @param ref - credential reference (`tokenEnv`).
 * @returns the Host's refusal message, or undefined on success.
 */
export async function clearToken(
  credentials: CredentialsRemoteLike,
  ref: string,
): Promise<string | undefined> {
  const result = await credentials.unset(ref)
  return result.ok ? undefined : result.error.message
}
