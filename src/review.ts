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
 *   contain — lives in one place, `review-threads.ts`, which the snapshot's thread count also imports.
 * - Review comments are read oldest first in host order. A review's first comment shares the review's id,
 *   so ids are compared only against other comment ids, never against review ids.
 * - CNB always records a *published* review; a pending review is invisible to `GET /reviews` and to
 *   `GET /reviews/{id}`, so `pendingReview` is always null and no pending review is invented from an orphan
 *   probe review.
 * - `viewerCanReview` is true and `reviewEvents` follows the host's 403: the author of a merge request can
 *   only comment on it, everyone else can also approve or request changes.
 * - The read is bounded by `maxReviewThreads` comments, the same budget the snapshot spends to count
 *   threads: CNB can only tell a root from a reply after the comment is read, so a thread budget cannot be
 *   applied before spending comment reads. Hitting either the review-page bound or the comment budget marks
 *   `truncated`; the threads that were read stay complete and honest.
 */

import type {
  ChangeRequestRef,
  ForgeFailure,
  ForgeReviewData,
  ForgeReviewEvent,
} from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbPage, CnbReview, CnbReviewComment } from './api/types.js'
import { repositorySlug } from './identity.js'
import { sameCommit, synthesizeThreads } from './review-threads.js'

/** One CNB comment page; CNB clamps a larger `page_size` to this. */
const COMMENT_PAGE_SIZE = 100

/** Inputs a review reader needs from the provider; `index.ts` supplies the same token path readiness uses. */
export interface ReviewReaderOptions {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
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

/** Separate a resolved transport from the failure token resolution reported instead. */
function isFailure(value: CnbApi | ForgeFailure): value is ForgeFailure {
  return typeof (value as ForgeFailure).code === 'string'
}

/** An empty CNB string means "absent"; the contract wants null there, not `""`. */
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/** Abort-shaped failures are the caller's cancellation, never a `ForgeFailure` the caller should see. */
function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the read was cancelled')
}

/** The decisions CNB lets this viewer record: its author may only comment, because self-approval is a 403. */
function reviewEventsFor(viewer: string | null, author: string | null): readonly ForgeReviewEvent[] {
  if (viewer !== null && author !== null && viewer.toLowerCase() === author.toLowerCase()) return ['comment']
  return ['comment', 'approve', 'request-changes']
}

/**
 * Read the review comments of every review in host order, bounded by the comment budget.
 *
 * @returns the comments in read order and whether a page or the budget cut the read short.
 */
async function readComments(
  api: CnbApi,
  slug: string,
  number: number,
  reviews: CnbPage<CnbReview>,
  maxReviewThreads: number,
  signal: AbortSignal,
): Promise<{ readonly comments: readonly CnbReviewComment[]; readonly truncated: boolean }> {
  // The review page itself is bounded by the same budget: one review can hold one or more threads, and CNB
  // offers no thread count, so reading every review of a huge merge request would be unbounded.
  let truncated = reviews.items.length > maxReviewThreads
    || (reviews.total !== null && reviews.total > reviews.items.length)
    || reviews.truncated
  let remaining = Math.max(maxReviewThreads, 0)
  const comments: CnbReviewComment[] = []
  for (const review of reviews.items.slice(0, maxReviewThreads)) {
    if (remaining <= 0) {
      truncated = true
      break
    }
    const page = await api.reviewComments(
      slug,
      number,
      review.id,
      { pageSize: COMMENT_PAGE_SIZE, maxItems: remaining + 1 },
      signal,
    )
    comments.push(...page.items.slice(0, remaining))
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
  return { comments, truncated }
}

/** Build the reader the provider wires into `readReview`. */
export function createReviewReader(options: ReviewReaderOptions): ReviewReader {
  const { apiForToken, resolveToken, maxReviewThreads } = options

  /** Build (or report) the transport for one host, resolving the token once per read. */
  async function apiFor(host: string): Promise<CnbApi | ForgeFailure> {
    let token: string | undefined
    try {
      token = await resolveToken(host)
    } catch (error) {
      return asForgeFailure(error)
    }
    if (token === undefined || token.trim().length === 0) {
      return {
        code: 'unauthenticated',
        message: `No CNB token is configured for ${host}; run \`cnb login\` or set the token environment variable`,
      }
    }
    return apiForToken(token)
  }

  return {
    async readReview(ref, headSha, signal) {
      try {
        const api = await apiFor(ref.repository.host.trim().toLowerCase())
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
          // The review page is bounded by the same budget as the comments; see `readComments`.
          api.reviews(slug, ref.number, { pageSize: COMMENT_PAGE_SIZE, maxItems: maxReviewThreads + 1 }, signal),
        ])
        rethrowIfAborted(signal)
        const { comments, truncated } = await readComments(api, slug, ref.number, reviews, maxReviewThreads, signal)
        rethrowIfAborted(signal)
        const viewer = nonEmpty(user.username) ?? null
        return {
          headSha,
          viewer,
          threads: synthesizeThreads(comments, headSha, viewer),
          truncated,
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
