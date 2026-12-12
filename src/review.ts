/**
 * `readReview`: reading one merge request's review comments and rendering them as threads.
 *
 * Everything in this module is one level above the transport; the delivery decisions are documented where
 * they are made:
 *
 * - The head is verified before anything is synthesized. `readReview(ref, headSha)` reads the merge request
 *   and returns `stale` when its head is another commit, so `current` anchors never describe a head the
 *   caller did not ask about (the registry turns `stale` into an immediate re-poll).
 * - How a root and its replies become a thread — including a reply whose root the bounded read did not
 *   contain — lives in one place, `review-threads.ts`, which the snapshot's thread count also imports. The
 *   bounded comment walk is shared there too.
 * - Review comments are read oldest first in host order. A review's first comment shares the review's id,
 *   so ids are compared only against other comment ids, never against review ids.
 * - CNB always records a *published* review; a pending review is invisible to `GET /reviews` and to
 *   `GET /reviews/{id}`, so `pendingReview` is always null and no pending review is invented from an orphan
 *   probe review.
 * - `viewerCanReview` is true and `reviewEvents` follows the host's 403: the author of a merge request can
 *   only comment on it, everyone else can also approve or request changes.
 * - The read is bounded by `maxReviewThreads` comments, the same budget the snapshot spends to count
 *   threads. Hitting either the review-page bound or the comment budget marks `truncated`; the threads that
 *   were read stay complete and honest.
 */

import type {
  ChangeRequestRef,
  ForgeFailure,
  ForgeReviewData,
  ForgeReviewEvent,
} from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import { repositorySlug } from './identity.js'
import { sameCommit, synthesizeThreads, walkReviewComments } from './review-threads.js'
import { isFailure, nonEmpty, rethrowIfAborted, resolveApi, type TokenAndTransport } from './support.js'

/** One CNB comment page; CNB clamps a larger `page_size` to this. */
const COMMENT_PAGE_SIZE = 100

/** Inputs a review reader needs from the provider; `index.ts` supplies the same token path readiness uses. */
export interface ReviewReaderOptions extends TokenAndTransport {
  /** Most review comments one read spends, which also bounds the threads it can synthesize. */
  readonly maxReviewThreads: number
}

/** The single member this module adds to the provider. */
export interface ReviewReader {
  /** Read the threads of one merge request at `headSha`, or why the host cannot provide them at that head. */
  readReview(
    ref: ChangeRequestRef,
    headSha: string,
    signal: AbortSignal,
  ): Promise<ForgeReviewData | ForgeFailure>
}

/** The decisions CNB lets this viewer record: its author may only comment, because self-approval is a 403. */
function reviewEventsFor(viewer: string | null, author: string | null): readonly ForgeReviewEvent[] {
  if (viewer !== null && author !== null && viewer.toLowerCase() === author.toLowerCase()) return ['comment']
  return ['comment', 'approve', 'request-changes']
}

/** Build the reader the provider wires into `readReview`. */
export function createReviewReader(options: ReviewReaderOptions): ReviewReader {
  const { maxReviewThreads } = options

  return {
    async readReview(ref, headSha, signal) {
      try {
        const api = await resolveApi(options, ref.repository.host.trim().toLowerCase())
        if (isFailure(api)) return api
        const slug = repositorySlug(ref.repository)
        const pull = await api.pull(slug, ref.number, signal)
        rethrowIfAborted(signal)
        if (!sameCommit(pull.head.sha, headSha)) {
          return {
            code: 'stale',
            message: `the merge request head moved from ${headSha} to ${pull.head.sha}`,
          }
        }
        const [user, reviews] = await Promise.all([
          api.user(signal),
          // The review page is bounded by the same budget as the comments; see `walkReviewComments`.
          api.reviews(slug, ref.number, { pageSize: COMMENT_PAGE_SIZE, maxItems: maxReviewThreads + 1 }, signal),
        ])
        rethrowIfAborted(signal)
        const walk = await walkReviewComments({
          api,
          slug,
          number: ref.number,
          reviews,
          maxComments: maxReviewThreads,
          maxReviews: maxReviewThreads,
          signal,
        })
        rethrowIfAborted(signal)
        const viewer = nonEmpty(user.username) ?? null
        return {
          headSha,
          viewer,
          threads: synthesizeThreads(walk.comments.map((entry) => entry.comment), headSha, viewer),
          truncated: walk.truncated,
          // CNB cannot discover a pending review (not in `GET /reviews`, and the single-review read 404s),
          // so claiming one would be fabrication.
          pendingReview: null,
          viewerCanReview: true,
          reviewEvents: reviewEventsFor(viewer, nonEmpty(pull.author?.username) ?? null),
        }
      } catch (error) {
        rethrowIfAborted(signal)
        return asForgeFailure(error)
      }
    },
  }
}
