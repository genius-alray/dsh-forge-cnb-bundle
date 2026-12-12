/**
 * Shared plumbing for the CNB write path: token resolution, the transport handle, and the head guard that every
 * write which names a commit needs.
 *
 * CNB has no expected-head parameter on any write route (`POST /pulls/{n}/reviews` and `PUT /pulls/{n}/merge` both
 * take none, verified live), so the only way to refuse a write against a moved head is to read the merge request
 * first and compare `head.sha`. The read and the write are two requests: a push between them is still possible, and
 * that window is part of the honest contract, not something this helper can close. Callers document it.
 *
 * `writeFailure` is here rather than in `failure.ts` because it is the contract's action vocabulary, not the
 * transport's: the transport reports HTTP facts, the provider decides what `unknown` means for one call.
 */

import type { ChangeRequestRef, ForgeActionFailure } from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError, asActionFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbPull } from './api/types.js'
import { repositorySlug } from './identity.js'

/** The two inputs every write needs from the provider; `index.ts` builds them from configuration. */
export interface WriteDeps {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
}

/** A resolved transport plus the CNB route operands of one change request. */
export interface WriteTarget {
  readonly api: CnbApi
  /** CNB route slug, `owner/repo` or `group/sub/repo`. */
  readonly slug: string
  readonly number: number
}

/** Either a write target or the action failure that kept one from being built. */
export type TargetResult =
  | { readonly ok: true; readonly target: WriteTarget }
  | { readonly ok: false; readonly failure: ForgeActionFailure }

/** A target whose merge request was read and whose head is still the commit the user saw. */
export type GuardedWrite =
  | { readonly ok: true; readonly target: WriteTarget; readonly pull: CnbPull }
  | { readonly ok: false; readonly failure: ForgeActionFailure }

/** The one-line message of any thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Abort-shaped failures are the caller's cancellation. The registry discards an aborted call, so never answer it. */
export function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the write was cancelled')
}

/**
 * Resolve the token and transport for one write.
 *
 * A missing token is `unauthenticated`, because the action did not reach the host. `ForgeReviewResult` has no
 * `unauthenticated`, so callers whose result union lacks it remap this code themselves.
 *
 * @param ref change request to write to.
 * @param deps token resolution and transport construction.
 * @returns the transport operands, or the failure that kept them from being built.
 */
export async function resolveWriteTarget(
  ref: ChangeRequestRef,
  deps: WriteDeps,
): Promise<TargetResult> {
  const host = ref.repository.host.trim().toLowerCase()
  let token: string | undefined
  try {
    token = await deps.resolveToken(host)
  } catch (error) {
    return { ok: false, failure: { code: 'failed', message: messageOf(error) } }
  }
  if (token === undefined || token.trim().length === 0) {
    return {
      ok: false,
      failure: {
        code: 'unauthenticated',
        message: `forge-cnb: no token is configured for ${host}; run \`cnb login\` and save the token in the plugin settings`,
      },
    }
  }
  return { ok: true, target: { api: deps.apiForToken(token.trim()), slug: repositorySlug(ref.repository), number: ref.number } }
}

/**
 * Build a write target and prove its head is still `headSha`.
 *
 * The read is a plain `GET /pulls/{n}`; a read failure is reported as an action failure (`failed`, or
 * `unauthenticated` when the token was rejected) because nothing was written. When the head moved the caller gets
 * `stale` and must send no write. Tickets 06 and 07 use this same guard; do not copy it.
 *
 * @param ref change request to write to.
 * @param headSha commit the user saw.
 * @param deps token resolution and transport construction.
 * @param signal caller's cancellation.
 * @returns the target and the pull that proved the head, or a failure.
 */
export async function guardHead(
  ref: ChangeRequestRef,
  headSha: string,
  deps: WriteDeps,
  signal: AbortSignal,
): Promise<GuardedWrite> {
  const resolved = await resolveWriteTarget(ref, deps)
  if (!resolved.ok) return resolved
  const { target } = resolved
  let pull: CnbPull
  try {
    pull = await target.api.pull(target.slug, target.number, signal)
  } catch (error) {
    rethrowIfAborted(signal)
    return { ok: false, failure: asActionFailure(error) }
  }
  const head = pull.head?.sha?.trim()
  if (head === undefined || head.length === 0) {
    return {
      ok: false,
      failure: {
        code: 'failed',
        message: `CNB did not report a head commit for merge request ${target.number}; refusing to write`,
      },
    }
  }
  if (head !== headSha) {
    return {
      ok: false,
      failure: {
        code: 'stale',
        message: `CNB merge request ${target.number} is now at ${head}, not ${headSha}; read it again before writing`,
      },
    }
  }
  return { ok: true, target, pull }
}

/** A contract code a write can report; `ForgeReviewResult` has no `unauthenticated`. */
export type WriteFailureCode = 'unauthenticated' | 'failed' | 'unknown'

/** The classified outcome of one thrown write; `C` is the code a rejected credential becomes. */
export interface WriteFailure<C extends 'unauthenticated' | 'failed'> {
  readonly code: C | 'failed' | 'unknown'
  /** The host's own text when it sent one, else the transport's one-line cause. */
  readonly message: string
}

/**
 * Classify one thrown write request.
 *
 * - 401: the credential was rejected. `credentials` names the code to report, because `addComment` uses
 *   `ForgeActionFailure` (which has `unauthenticated`) while `submitReview` uses `ForgeReviewResult` (which
 *   does not).
 * - 403 on a write is a capability refusal, not a rejected credential: SPEC:100 requires the server's own
 *   text preserved under `failed`, so 403 never becomes `unauthenticated` here.
 * - Any other 4xx (except 408): the host read the request and refused it, so nothing was written — `failed`.
 * - 5xx, 408/504, an unparsable 2xx body, or a transport failure with no status: the request may have reached the
 *   host — `unknown`. The caller must check the host before trying again. A flush is impossible to prove from here.
 * - Anything else thrown (not a `CnbApiError`) is treated the same way: the request was in flight and the outcome
 *   is not known.
 *
 * @param error thrown by a `CnbApi` write.
 * @param credentials code to report for a rejected credential (401 only).
 * @returns the contract code and the message to preserve verbatim.
 */
export function writeFailure<C extends 'unauthenticated' | 'failed'>(
  error: unknown,
  credentials: C,
): WriteFailure<C> {
  const message = messageOf(error)
  if (!(error instanceof CnbApiError)) return { code: 'unknown', message }
  const status = error.status
  if (status === 401) return { code: credentials, message }
  if (status === 403) return { code: 'failed', message }
  if (status === 408) return { code: 'unknown', message }
  if (status !== undefined && status >= 400 && status < 500) return { code: 'failed', message }
  // 5xx, a 2xx whose body could not be read, or no status at all: the outcome is unconfirmed.
  return { code: 'unknown', message }
}
