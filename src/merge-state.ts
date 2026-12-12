/**
 * The CNB write actions: merge, close/reopen, and review requests.
 *
 * These are the only provider members that change anything on the host, so each one is written around what CNB
 * actually guarantees (all verified live; see `.scratch/cnb-forge-provider/research/01-cnb-api.md`):
 *
 * - `PUT /pulls/{n}/merge` has **no expected-sha parameter** — not in the body, not in the query. The head the
 *   user confirmed is therefore checked by reading the merge request immediately before the write. That window
 *   is real: a push between the read and the `PUT` merges the moved head anyway (probed live, the merge went
 *   through with no warning). The guard only narrows the window; it cannot close it, and no code here may
 *   pretend otherwise. CNB's own `mergeable` is not a guarantee either: it reported `mergeable` for a
 *   rename-driven remove/modify conflict and merged it, silently dropping the branch's change.
 * - CNB requires both `merge_style` and `commit_title` on every merge (`400` otherwise). The merge request's
 *   own title is the only honest title available; no `commit_message` is constructed, because any body text
 *   would be invented rather than read from the host.
 * - There is no retry anywhere in this module. A merge is not idempotent, and a second `POST /reviewers` after
 *   an unknown answer could ask a reviewer twice; an unreadable answer is reported as `unknown` and the caller
 *   checks the host before trying again.
 * - `ForgeActionFailure` has no `unsupported` code (research §8.4). A capability CNB lacks is `failed` with the
 *   reason in the message; only the whole member can be omitted, and these three are implemented.
 * - `changeState` accepts only `open` and `closed`; CNB's `is_wip` flag is read-only, so `ready`/`draft` fail
 *   without sending a request.
 * - CNB answers `201` for a reviewer request it silently ignores (unknown login, or the merge request's own
 *   author). The requested logins are therefore re-read from `reviewers[]`; a 2xx alone is never success.
 */

import type {
  ChangeRequestRef,
  ChangeRequestStateChange,
  ForgeActionFailure,
  ForgeReviewersRequest,
  MergeRequest,
} from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError, asActionFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbMergeRequest, CnbPull } from './api/types.js'
import { repositorySlug } from './identity.js'

/** What the action handler needs from the provider: the same token path readiness and snapshots use. */
export interface ActionHandlerOptions {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
}

/** The three actions ticket 07 wires into the provider. */
export interface ActionHandler {
  /** Merge the head the user confirmed, or refuse with `stale` before writing. */
  merge(
    ref: ChangeRequestRef,
    request: MergeRequest,
    signal: AbortSignal,
  ): Promise<ForgeActionFailure | undefined>

  /** Close or reopen; `ready`/`draft` fail because CNB's WIP flag is read-only. */
  changeState(
    ref: ChangeRequestRef,
    change: ChangeRequestStateChange,
    signal: AbortSignal,
  ): Promise<ForgeActionFailure | undefined>

  /** Request reviews and confirm the logins actually appeared on the merge request. */
  requestReviews(
    ref: ChangeRequestRef,
    request: ForgeReviewersRequest,
    signal: AbortSignal,
  ): Promise<ForgeActionFailure | undefined>
}

/** A merge request read whose head still matches the confirmed commit. */
export interface ConfirmedHead {
  readonly ok: true
  readonly pull: CnbPull
}

/** A merge request read that refused the action. */
export interface RefusedHead {
  readonly ok: false
  readonly failure: ForgeActionFailure
}

/** The result of re-reading a merge request to confirm the commit the user saw. */
export type HeadConfirmation = ConfirmedHead | RefusedHead

/** Abort-shaped failures are the caller's cancellation, never an action failure the caller should see. */
function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the action was cancelled')
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : String(error)
}

/** Separate a resolved transport from the failure token resolution reported instead. */
function isFailure(value: CnbApi | ForgeActionFailure): value is ForgeActionFailure {
  return typeof (value as ForgeActionFailure).code === 'string'
}

/** Whether CNB answered the request, whatever it answered. Only a server answer can be classified as a refusal. */
function serverAnswered(error: unknown): boolean {
  return error instanceof CnbApiError && error.status !== undefined
}

/**
 * Re-read one merge request and confirm its head is still `headSha`.
 *
 * Tickets 05/06 need the same guard before commenting or submitting a review; this is that shared
 * implementation. CNB has no expected-sha write, so this read is the only check possible, and a push between
 * this read and the write still wins.
 *
 * @param api transport already built for the repository's host.
 * @param ref change request to read.
 * @param headSha commit the user confirmed.
 * @param signal caller cancellation, passed through to the read.
 * @param activity word for the message, e.g. `merging` or `commenting`; it only shapes the explanation.
 * @returns the fresh merge request, or the `stale`/transport failure that refuses the action.
 */
export async function confirmHead(
  api: CnbApi,
  ref: ChangeRequestRef,
  headSha: string,
  signal: AbortSignal,
  activity = 'writing',
): Promise<HeadConfirmation> {
  const slug = repositorySlug(ref.repository)
  let pull: CnbPull
  try {
    pull = await api.pull(slug, ref.number, signal)
  } catch (error) {
    rethrowIfAborted(signal)
    return { ok: false, failure: asActionFailure(error) }
  }
  rethrowIfAborted(signal)

  const actual = pull.head.sha
  if (actual.trim().toLowerCase() === headSha.trim().toLowerCase()) return { ok: true, pull }

  return {
    ok: false,
    failure: {
      code: 'stale',
      message: `CNB merge request ${ref.number} head is now ${actual}, not the confirmed ${headSha}; `
        + `refresh before ${activity}`,
    },
  }
}

/** CNB's observable state word, including the merged flag its `state` field does not carry. */
function observedState(pull: CnbPull): 'open' | 'closed' | 'merged' {
  if (pull.is_merged === true) return 'merged'
  return pull.state === 'closed' ? 'closed' : 'open'
}

/** A `ForgeActionFailure` for a capability CNB does not have. `ForgeActionFailure` has no `unsupported`. */
function cannot(action: string, why: string): ForgeActionFailure {
  return { code: 'failed', message: `CNB cannot ${action}: ${why}` }
}

/** Build the action handler the provider spreads into its three action members. */
export function createActionHandler(options: ActionHandlerOptions): ActionHandler {
  const { apiForToken, resolveToken } = options

  /** Resolve the transport for one ref, or the `unauthenticated` failure that replaces it. */
  async function apiFor(ref: ChangeRequestRef): Promise<CnbApi | ForgeActionFailure> {
    const host = ref.repository.host.trim().toLowerCase()
    let token: string | undefined
    try {
      token = await resolveToken(host)
    } catch (error) {
      return asActionFailure(error)
    }
    if (token === undefined || token.trim().length === 0) {
      return {
        code: 'unauthenticated',
        message: `No CNB token is configured for ${host}; run \`cnb login\` or set the token environment variable`,
      }
    }
    return apiForToken(token)
  }

  /** Read the head, refusing `stale` before any write; the read's own failure is an action failure too. */
  async function confirmed(
    api: CnbApi,
    ref: ChangeRequestRef,
    headSha: string,
    signal: AbortSignal,
    activity: string,
  ): Promise<ConfirmedHead | ForgeActionFailure> {
    const result = await confirmHead(api, ref, headSha, signal, activity)
    return result.ok ? result : result.failure
  }

  return {
    async merge(ref, request, signal) {
      const api = await apiFor(ref)
      if (isFailure(api)) return api
      const slug = repositorySlug(ref.repository)

      // No expected-sha parameter exists on CNB's merge route; this read narrows the race to the window
      // between this request and the PUT below, and only narrows it. See the module comment.
      const fresh = await confirmed(api, ref, request.headSha, signal, 'merging')
      if ('code' in fresh) return fresh

      const body: CnbMergeRequest = {
        // The contract's three merge methods are exactly the three CNB styles the repository settings can allow.
        merge_style: request.method,
        // Required by CNB. The merge request's own title is the only title we can state truthfully; a
        // `commit_message` is omitted because any body would be invented rather than read.
        commit_title: fresh.pull.title,
      }

      let result: { readonly merged: boolean; readonly message?: string; readonly sha?: string }
      try {
        result = await api.mergePull(slug, ref.number, body, signal)
      } catch (error) {
        rethrowIfAborted(signal)
        if (serverAnswered(error)) return asActionFailure(error)
        // The request may have been written before the answer was lost. A merge is not idempotent, so the
        // honest answer is `unknown`: the caller checks the merge request before any retry.
        return {
          code: 'unknown',
          message: `CNB merge request ${ref.number} may have been merged: ${messageOf(error)}; `
            + 'check the merge request before trying again',
        }
      }
      rethrowIfAborted(signal)

      if (result.merged === true) return undefined
      // A 200 with `merged: false` is a refusal we can read; keep CNB's own explanation when it sent one.
      return {
        code: 'failed',
        message: result.message?.trim()
          || `CNB answered the merge of ${ref.number} without reporting it merged`,
      }
    },

    async changeState(ref, change, signal) {
      if (change === 'ready' || change === 'draft') {
        return cannot(
          `change merge request ${ref.number} to ${change}`,
          'its is_wip flag is read-only. Use the CNB web UI to toggle WIP.',
        )
      }

      const api = await apiFor(ref)
      if (isFailure(api)) return api
      const slug = repositorySlug(ref.repository)
      const target = change === 'close' ? 'closed' : 'open'

      let patched: CnbPull
      try {
        patched = await api.patchPull(slug, ref.number, { state: target }, signal)
      } catch (error) {
        rethrowIfAborted(signal)
        return asActionFailure(error)
      }
      rethrowIfAborted(signal)

      // Read the state back instead of trusting the PATCH echo alone. If that read fails, the PATCH's own
      // full-PR answer is the best observation we have; neither path fabricates a success.
      let observed: CnbPull
      try {
        observed = await api.pull(slug, ref.number, signal)
      } catch {
        rethrowIfAborted(signal)
        observed = patched
      }
      rethrowIfAborted(signal)

      const actual = observedState(observed)
      if (actual === target) return undefined
      return {
        code: 'failed',
        message: `CNB answered the ${change} of merge request ${ref.number} but still reports state `
          + `"${actual}"; refresh before trying again`,
      }
    },

    async requestReviews(ref, request, signal) {
      const reviewers = request.reviewers
      const teams = reviewers.filter((reviewer) => reviewer.kind === 'team')
      if (teams.length > 0) {
        // CNB reviewers are user accounts; there is no team concept. Dropping a team silently would claim
        // it was asked, so the whole request is refused and names the unsupported kind.
        return cannot(
          `request the reviewers ${teams.map((reviewer) => reviewer.login).join(', ')}`,
          'CNB reviews are requested from user accounts only and it has no team concept, '
            + `so reviewer kind "team" is unsupported`,
        )
      }

      const logins: string[] = []
      const seen = new Set<string>()
      for (const reviewer of reviewers) {
        const login = reviewer.login.trim()
        if (login.length === 0) continue
        const key = login.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        logins.push(login)
      }
      if (logins.length === 0) {
        return cannot(
          `request reviews of merge request ${ref.number}`,
          'no reviewer login was named',
        )
      }

      const api = await apiFor(ref)
      if (isFailure(api)) return api
      const slug = repositorySlug(ref.repository)

      try {
        await api.addReviewers(slug, ref.number, logins, signal)
      } catch (error) {
        rethrowIfAborted(signal)
        return asActionFailure(error)
      }
      rethrowIfAborted(signal)

      // CNB answers 2xx for a well-formed request even when it silently ignores an unknown login or the
      // merge request's author. The re-read is the only evidence that anything was requested.
      let observed: CnbPull
      try {
        observed = await api.pull(slug, ref.number, signal)
      } catch (error) {
        rethrowIfAborted(signal)
        return {
          code: 'unknown',
          message: `CNB accepted the review request for ${ref.number} but the reviewer list could not be `
            + `re-read: ${messageOf(error)}; check the merge request before trying again`,
        }
      }
      rethrowIfAborted(signal)

      const present = new Set(
        (observed.reviewers ?? [])
          .map((reviewer) => reviewer.username?.trim().toLowerCase())
          .filter((login): login is string => login !== undefined && login.length > 0),
      )
      const missing = logins.filter((login) => !present.has(login.toLowerCase()))
      if (missing.length === 0) return undefined

      return {
        code: 'failed',
        message: `CNB accepted the review request but its reviewer list does not contain `
          + `${missing.join(', ')}; CNB silently ignores unknown logins and never adds the merge request `
          + 'author, so nothing was confirmed as changed',
      }
    },
  }
}
