/**
 * `writeReview`: replying to one review thread and editing one of the viewer's own review comments.
 *
 * CNB has no thread object and no thread id. The contract's thread id is the id of the root review comment
 * (see `review.ts`), while CNB's write routes are addressed by the **review** id:
 *
 *   POST  /{repo}/-/pulls/{n}/reviews/{reviewId}/replies     {body, reply_to_comment_id}
 *   PATCH /{repo}/-/pulls/{n}/reviews/{reviewId}/comments/{commentId}  {body}
 *
 * A review's first comment shares the review's id, but no other comment does, so an id is never assumed to be
 * both. The owning review is resolved by reading the merge request's published reviews and their comments,
 * bounded by the same `maxReviewThreads` comment budget `readReview` spends, and cached for the one write call.
 *
 * Delivery decisions, documented where they are made:
 *
 * - Every write is preceded by the shared `guardHead`, so a moved head is `stale` and no request is sent. The
 *   resolution read happens after the guard, so a stale write costs exactly one read.
 * - A write is attempted at most once. CNB has no idempotency key; an unreadable answer is `unknown`, and the
 *   caller checks the host before trying again.
 * - Capabilities CNB does not have (`resolve`, `delete-comment`, and the whole pending-review group) are
 *   `unsupported` and send no request. `ForgeReviewWriteResult` has that code; `ForgeActionFailure` does not.
 * - A pending reply is `unsupported` too: CNB has no pending review (it is invisible to `GET /reviews`, and the
 *   single-review read is 404), so a reply is always published.
 * - The unsupported and pending decisions are made before the head read: they cannot write anything, so they
 *   deliberately cost zero requests instead of a head probe whose answer could not change the outcome.
 * - CNB's PATCH answer is degraded (`review_state:""`, `diff_hunk:null`); it is never fed back into thread
 *   synthesis. The contract only asks the write to succeed, and a caller re-reads through `readReview`.
 * - DOC-ONLY: CNB's authorship enforcement on `PATCH .../comments/{commentId}` is not verifiable live with one
 *   account, so the "editing another account's comment" 403 is covered by the fake only; do not read it as a
 *   live observation. The provider sends the PATCH and preserves whatever CNB answers verbatim under `failed`.
 *   The live script edits one of the viewer's own comments, which is the path that was actually observed.
 */

import type {
  ChangeRequestRef,
  ForgeActionFailure,
  ForgeReviewWrite,
  ForgeReviewWriteResult,
} from '@deepseek-ai/dsh-experimental-forge'

import { asActionFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbPage, CnbReview, CnbReviewComment } from './api/types.js'
import {
  type WriteDeps,
  guardHead,
  rethrowIfAborted,
  writeFailure,
} from './actions.js'

/** One CNB page; the transport clamps a larger `page_size` to this. */
const PAGE_SIZE = 100

/** What the thread writer needs from the provider; the same token path readiness and the other writes use. */
export interface ThreadWriterOptions extends WriteDeps {
  /** Most review comments one comment resolution reads; the same budget `readReview` spends. */
  readonly maxReviewThreads: number
}

/** The single member this ticket adds to the provider. */
export interface ThreadWriter {
  /** Reply to a thread or edit a review comment, once, at the head the user saw. */
  writeReview(
    ref: ChangeRequestRef,
    write: ForgeReviewWrite,
    signal: AbortSignal,
  ): Promise<ForgeReviewWriteResult>
}

/** The contract's answer for a capability CNB does not have; state that no request was sent. */
function unsupported(capability: string, why: string): ForgeReviewWriteResult {
  return { ok: false, code: 'unsupported', message: `CNB cannot ${capability}: ${why}; no request was sent` }
}

/** `ForgeReviewWriteResult` has no `unauthenticated`: a rejected credential is a failed write. */
function reviewFailure(failure: ForgeActionFailure): ForgeReviewWriteResult {
  return {
    ok: false,
    code: failure.code === 'unauthenticated' ? 'failed' : failure.code,
    message: failure.message,
  }
}

/** A located comment plus the id of the review whose comment page contained it. */
interface LocatedComment {
  readonly found: true
  readonly reviewId: string
  readonly comment: CnbReviewComment
}

/** A bounded search that did not find the comment, and whether the budget cut it short. */
interface MissingComment {
  readonly found: false
  readonly truncated: boolean
}

/** Recordings reused inside one write call, so resolving a second id would not repeat a read. */
interface CommentSearchCache {
  reviews?: CnbPage<CnbReview>
  readonly comments: Map<string, CnbPage<CnbReviewComment>>
}

/**
 * Find the review that owns one comment.
 *
 * CNB's reply route is addressed by review id, not by thread id, and its PATCH route additionally names the
 * review. A review's first comment shares the review's id, but no later comment does, so the only safe answer
 * is the page the host listed the comment on. The walk is bounded by `budget` comments and stops at the first
 * match; `truncated` reports that the limit, not the host, ended an unsuccessful search.
 */
async function locateComment(
  api: CnbApi,
  slug: string,
  number: number,
  commentId: string,
  budget: number,
  signal: AbortSignal,
  cache: CommentSearchCache,
): Promise<LocatedComment | MissingComment> {
  if (cache.reviews === undefined) {
    cache.reviews = await api.reviews(
      slug,
      number,
      { pageSize: PAGE_SIZE, maxItems: Math.max(budget, 1) + 1 },
      signal,
    )
  }
  const reviews = cache.reviews
  let truncated = reviews.items.length > budget
    || (reviews.total !== null && reviews.total > reviews.items.length)
    || reviews.truncated
  let remaining = Math.max(budget, 0)
  for (const review of reviews.items.slice(0, Math.max(budget, 0))) {
    if (remaining <= 0) {
      truncated = true
      break
    }
    let page = cache.comments.get(review.id)
    if (page === undefined) {
      page = await api.reviewComments(
        slug,
        number,
        review.id,
        { pageSize: PAGE_SIZE, maxItems: remaining + 1 },
        signal,
      )
      cache.comments.set(review.id, page)
    }
    // A transport asked for `remaining + 1` items returns one past the budget to prove the budget was hit;
    // that extra comment is evidence of truncation, never a write target.
    const comment = page.items.slice(0, remaining).find((item) => item.id === commentId)
    if (comment !== undefined) return { found: true, reviewId: review.id, comment }
    if (page.items.length > remaining || (page.total !== null && page.total > page.items.length)) {
      truncated = true
      remaining = 0
      break
    }
    remaining -= page.items.length
    if (page.total === null && page.truncated) {
      truncated = true
      break
    }
  }
  return { found: false, truncated }
}

/** A failure that names what could not be found, and says no write followed it. */
function missingComment(write: ForgeReviewWrite, id: string, number: number, truncated: boolean, budget: number): ForgeReviewWriteResult {
  const what = write.kind === 'reply' ? `thread ${JSON.stringify(id)}` : `review comment ${JSON.stringify(id)}`
  const scope = truncated
    ? `within the first ${budget} review comments the provider reads`
    : "among the merge request's published reviews"
  return {
    ok: false,
    code: 'failed',
    message: `CNB merge request ${number} has no ${what} ${scope}; refusing to write`,
  }
}

/** Build the thread writer over one transport factory. */
export function createThreadWriter(options: ThreadWriterOptions): ThreadWriter {
  /**
   * Resolve one comment id to its owning review, then send exactly one write.
   *
   * The head guard runs first, so a stale write costs one read and sends nothing. A resolution read that fails
   * is a `failed` write: the request that failed was a read, so nothing was written. Only the write itself can
   * be `unknown`.
   */
  async function writeThreadComment(
    ref: ChangeRequestRef,
    write: Extract<ForgeReviewWrite, { kind: 'reply' | 'edit-comment' }>,
    commentId: string,
    signal: AbortSignal,
  ): Promise<ForgeReviewWriteResult> {
    const guarded = await guardHead(ref, write.headSha, options, signal)
    if (!guarded.ok) return reviewFailure(guarded.failure)
    const { api, slug, number } = guarded.target
    let located: LocatedComment | MissingComment
    try {
      located = await locateComment(
        api,
        slug,
        number,
        commentId,
        options.maxReviewThreads,
        signal,
        { comments: new Map() },
      )
    } catch (error) {
      rethrowIfAborted(signal)
      return reviewFailure(asActionFailure(error))
    }
    rethrowIfAborted(signal)
    if (!located.found) {
      return missingComment(write, commentId, number, located.truncated, options.maxReviewThreads)
    }
    try {
      if (write.kind === 'reply') {
        await api.replyToReviewComment(
          slug,
          number,
          located.reviewId,
          write.body,
          located.comment.id,
          signal,
        )
      } else {
        await api.editReviewComment(slug, number, located.reviewId, located.comment.id, write.body, signal)
      }
      return { ok: true }
    } catch (error) {
      rethrowIfAborted(signal)
      const failure = writeFailure(error, 'failed')
      return { ok: false, code: failure.code, message: failure.message }
    }
  }

  return {
    async writeReview(ref, write, signal) {
      switch (write.kind) {
        case 'resolve':
          return unsupported(
            write.resolved ? 'resolve a review thread' : 'unresolve a review thread',
            'review threads carry no resolve state and CNB has no endpoint that changes one',
          )
        case 'delete-comment':
          return unsupported(
            'delete a review comment',
            'CNB exposes no delete route for review comments',
          )
        case 'add-pending':
          return unsupported(
            'add a comment to a pending review',
            'CNB has no pending review a comment could join',
          )
        case 'submit-pending':
          return unsupported(
            'submit a pending review',
            'CNB has no pending review to submit',
          )
        case 'discard-pending':
          return unsupported(
            'discard a pending review',
            'CNB has no pending review to discard',
          )
        case 'reply':
          if (write.pending) {
            return unsupported(
              'add a reply to a pending review',
              'CNB has no pending review; every reply is published immediately',
            )
          }
          return await writeThreadComment(ref, write, write.thread as string, signal)
        case 'edit-comment':
          return await writeThreadComment(ref, write, write.comment as string, signal)
      }
    },
  }
}
