/**
 * The CNB write path: conversation comments and review submission.
 *
 * Delivery decisions, documented where they are made:
 *
 * - A write is attempted exactly once. CNB has no idempotency key, so a retry after an ambiguous failure could
 *   post the comment or review twice; the contract prefers an honest `unknown` over a duplicate.
 * - `submitReview` reads the merge request before it sends anything and refuses with `stale` when the head is no
 *   longer `request.headSha` (see `guardHead` in `actions.ts`, shared with tickets 06 and 07). The read/write gap
 *   is two requests; CNB offers no expected-head parameter, so a push inside that window is undetectable.
 * - A submission is a published review: CNB has no usable pending review (`event:"pending"` creates an orphan that
 *   `GET /reviews` never lists), so `kind:'comment'` publishes `event:"comment"` with one inline comment.
 * - CNB's review response carries no web URL, so a success URL is the merge request's page with the review id as a
 *   fragment. The page is real and navigable; the fragment is a locator, not an anchor CNB promises to scroll to.
 * - `addComment` reports 401 as `unauthenticated` (the action type has that code) and 403 as `failed`.
 *   `submitReview` reports both as `failed` because `ForgeReviewResult` has no `unauthenticated`. A write 403
 *   is a capability refusal (for example self-approval), not a rejected credential, so the server's own text
 *   is preserved under `failed`.
 */

import type {
  ChangeRequestRef,
  ForgeActionFailure,
  ForgeLineComment,
  ForgeReviewEvent,
  ForgeReviewRequest,
  ForgeReviewResult,
} from '@deepseek-ai/dsh-experimental-forge'

import type { CnbReviewCommentSubmission, CnbReviewSubmission } from './api/types.js'
import {
  type WriteDeps,
  guardHead,
  resolveWriteTarget,
  writeFailure,
} from './actions.js'
import { changeRequestUrl } from './identity.js'
import { rethrowIfAborted } from './support.js'

/**
 * Review body for a contract `kind:'comment'` submission, which has no review summary of its own.
 *
 * The contract models a single published inline comment with an empty body, but CNB refuses an empty string, a
 * missing field, and a whitespace-only body alike with `400 {"errcode":2000088,"errmsg":"pull review body is
 * mandatory"}` (verified live). A zero-width space is the smallest body CNB accepts and the review page renders it
 * as blank, so the published review looks like the inline-only review the contract describes. This is a documented
 * host constraint, not the contract's intent: if CNB ever accepts an empty body, send `''` instead.
 */
const EMPTY_REVIEW_BODY = '\u200b'

/**
 * Use {@link EMPTY_REVIEW_BODY} when a submission carries no review summary, and the author's text verbatim otherwise.
 * `kind:'review'` may legitimately arrive with an empty body even though `kind:'comment'` never has one; CNB refuses
 * both the same way. Approval decisions are permission-checked before the body, so their empty-body path is DOC-ONLY.
 */
function reviewBodyOf(body: string): string {
  return body.trim().length === 0 ? EMPTY_REVIEW_BODY : body
}

/** The contract's review decision to CNB's `event` value. */
const REVIEW_EVENTS: Readonly<Record<ForgeReviewEvent, CnbReviewSubmission['event']>> = {
  comment: 'comment',
  approve: 'approve',
  'request-changes': 'request_changes',
}

/** The contract's diff side to CNB's `start_side`/`end_side` value. */
function sideOf(side: ForgeLineComment['side']): 'left' | 'right' {
  return side === 'L' ? 'left' : 'right'
}

/**
 * Map one contract line comment to CNB's creation form.
 *
 * `subject_type:'line'` is mandatory whenever `comments[]` is present, and `start_line`/`end_line` are both required
 * even for a single line (both verified live; swagger calls them optional). A contract comment always carries both,
 * so every field is sent.
 */
function lineCommentOf(comment: ForgeLineComment): CnbReviewCommentSubmission {
  return {
    path: comment.path,
    start_line: comment.startLine,
    end_line: comment.endLine,
    start_side: sideOf(comment.side),
    end_side: sideOf(comment.side),
    body: comment.body,
    subject_type: 'line',
  }
}

/** Build the exact `POST /reviews` body one contract request becomes. */
function submissionOf(request: ForgeReviewRequest): CnbReviewSubmission {
  if (request.kind === 'comment') {
    // A single published comment: `event:"comment"`, no review summary the contract could carry.
    return { event: 'comment', body: reviewBodyOf(''), comments: [lineCommentOf(request.comment)] }
  }
  return {
    event: REVIEW_EVENTS[request.event],
    body: reviewBodyOf(request.body),
    // CNB requires `subject_type` only when comments exist; an empty array is omitted rather than sent bare.
    ...(request.comments.length === 0 ? {} : { comments: request.comments.map(lineCommentOf) }),
  }
}

/**
 * The web URL a submitted review resolves to.
 *
 * `api.PullReview` has no URL field (verified live), so this is the merge request page plus the review id as a
 * fragment. The page always exists; the fragment is a stable locator for the review, not an anchor CNB documents.
 */
function reviewUrl(ref: ChangeRequestRef, reviewId: string | undefined): string {
  const page = changeRequestUrl(ref)
  const id = reviewId?.trim()
  return id === undefined || id.length === 0 ? page : `${page}#review-${id}`
}

/** Map a guarded-write failure into a `ForgeReviewResult` failure. */
function reviewFailure(failure: ForgeActionFailure): ForgeReviewResult {
  // `ForgeReviewResult` has no `unauthenticated`; a rejected credential is a failure of the submission.
  const code = failure.code === 'unauthenticated' ? 'failed' : failure.code
  return { ok: false, code, message: failure.message }
}

/** The writes this ticket adds. Wired into the provider at its `WIRING` marker. */
export interface WriteReader {
  /** `POST /{repo}/-/pulls/{n}/comments`: one conversation comment, attempted once. */
  addComment(ref: ChangeRequestRef, body: string, signal: AbortSignal): Promise<ForgeActionFailure | undefined>

  /** `POST /{repo}/-/pulls/{n}/reviews`: one published review with inline comments. */
  submitReview(ref: ChangeRequestRef, request: ForgeReviewRequest, signal: AbortSignal): Promise<ForgeReviewResult>
}

/**
 * Build the write path over one transport factory.
 *
 * @param deps token resolution and transport construction, the same pair readiness uses.
 * @returns the `addComment`/`submitReview` members.
 */
export function createWriteReader(deps: WriteDeps): WriteReader {
  return {
    async addComment(ref, body, signal) {
      const resolved = await resolveWriteTarget(ref, deps)
      if (!resolved.ok) return resolved.failure
      const { api, slug, number } = resolved.target
      try {
        await api.createConversationComment(slug, number, body, signal)
        return undefined
      } catch (error) {
        rethrowIfAborted(signal)
        // A refused comment must say so with CNB's own text. Only 401 is `unauthenticated`; 403 is `failed`.
        return writeFailure(error, 'unauthenticated')
      }
    },

    async submitReview(ref, request, signal) {
      // The head guard runs before anything is submitted: a stale head sends no write at all.
      const guarded = await guardHead(ref, request.headSha, deps, signal)
      if (!guarded.ok) return reviewFailure(guarded.failure)
      const { api, slug, number } = guarded.target
      try {
        const review = await api.submitReview(slug, number, submissionOf(request), signal)
        return { ok: true, url: reviewUrl(ref, review.id) }
      } catch (error) {
        rethrowIfAborted(signal)
        const failure = writeFailure(error, 'failed')
        return { ok: false, code: failure.code, message: failure.message }
      }
    },
  }
}
