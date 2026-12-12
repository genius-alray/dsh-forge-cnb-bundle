/**
 * The CNB reads the panel needs beside a snapshot: the description and labels of a merge request, its
 * activity timeline, and the accounts a review can be requested from.
 *
 * Delivery decisions, documented where they are made:
 *
 * - A description's private images are left unmapped. CNB serves them only with the web session, and the
 *   provider has no way to mint an unauthenticated address, so `images` is empty and `imagesExpireAt` null
 *   instead of pointing a browser at an address that will answer 401 (an explicit SPEC decision).
 * - The single merge request object carries neither `created_at` nor `updated_at`; `readDescription` therefore
 *   also reads the batch item, which does, and refuses to invent a time the host did not report.
 * - The activity timeline is assembled from three recorded sources only: conversation comments, published
 *   reviews, and the merge request's commits. CNB reports no state-change, rename, or force-push event, so no
 *   such item is fabricated. Entries are sorted by the instant each reports, oldest first.
 * - The timeline keeps the latest {@link MAX_ACTIVITY_ITEMS} entries. CNB's list endpoints are oldest first,
 *   so an overflowing source is re-read from its last page; both ends are combined before the cut so either
 *   ordering the host uses still yields the newest entries.
 * - CNB has no user search. Reviewer candidates are the repository members, filtered here on `username` and
 *   `nickname`; the host's `search=` semantics were never recorded, so the provider does its own matching and
 *   offers the first {@link MAX_REVIEWER_CANDIDATES} matches of one member page.
 */

import type {
  ChangeRequestActivity,
  ChangeRequestActivityItem,
  ChangeRequestDescription,
  ChangeRequestLabel,
  ChangeRequestRef,
  ForgeCommentAuthor,
  ForgeFailure,
  ForgeReviewerCandidate,
  ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type {
  CnbActor,
  CnbCommit,
  CnbConversationComment,
  CnbLabel,
  CnbPage,
  CnbPageQuery,
  CnbReview,
} from './api/types.js'
import { repositorySlug } from './identity.js'

/** Most activity entries one read returns; CNB's page maximum, so one full page per source. */
export const MAX_ACTIVITY_ITEMS = 100

/** Most reviewer candidates one read offers, from one page of repository members. */
export const MAX_REVIEWER_CANDIDATES = 20

/** CNB clamps `page_size` to 100; asking for less only adds requests. */
const MEMBER_PAGE_SIZE = 100

/** Six-digit hexadecimal, the form the contract asks for; a leading `#` is not that form. */
const HEX_COLOR = /^[0-9a-f]{6}$/i

/** CNB review state to the contract's verdict. A state outside this set is not a published verdict. */
const VERDICTS: Readonly<Record<string, ReviewVerdict>> = {
  approved: 'approved',
  changes_requested: 'changes-requested',
  commented: 'commented',
  dismissed: 'dismissed',
}

/** Inputs a reader needs from the provider; `index.ts` supplies the same token path readiness uses. */
export interface DescriptionReaderOptions {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
}

/** The reads this ticket adds. */
export interface DescriptionReader {
  /** The description, labels, and creation time of one merge request. */
  readDescription(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestDescription | ForgeFailure>

  /** The conversation comments, published reviews, and commits of one merge request as one timeline. */
  readActivity(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestActivity | ForgeFailure>

  /** Repository members whose login or name matches `query`, for a review request. */
  reviewerCandidates(
    ref: ChangeRequestRef,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly ForgeReviewerCandidate[] | ForgeFailure>
}

/** One source's contribution to the timeline, and whether entries older than it holds were left out. */
interface ActivitySource<T> {
  readonly items: readonly T[]
  /** A source longer than one page has older entries the read did not keep. */
  readonly truncated: boolean
}

function isFailure(value: CnbApi | ForgeFailure): value is ForgeFailure {
  return typeof (value as ForgeFailure).code === 'string'
}

/** An empty CNB string means "absent"; the contract wants null or undefined there, not `""`. */
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/** A time the contract can order, or undefined when the host reported none or not an ISO 8601 instant. */
function timeOf(value: string | undefined): string | undefined {
  const time = nonEmpty(value)
  return time !== undefined && !Number.isNaN(Date.parse(time)) ? time : undefined
}

/** Abort-shaped failures are the caller's cancellation, never a `ForgeFailure` the caller should see. */
function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the read was cancelled')
}

/** The contract's author shape, with an absent account reported as null. */
function authorOf(actor: CnbActor | undefined): ForgeCommentAuthor | null {
  const login = nonEmpty(actor?.username)
  if (login === undefined) return null
  return {
    login,
    avatarUrl: nonEmpty(actor?.avatar) ?? null,
    bot: actor?.is_npc === true,
  }
}

/** Map the labels the pull object carries in host order. */
function labelsOf(labels: readonly CnbLabel[] | undefined): ChangeRequestLabel[] {
  const mapped: ChangeRequestLabel[] = []
  for (const label of labels ?? []) {
    // The contract requires a name; a nameless label cannot be shown or matched.
    const name = label.name ?? ''
    if (name.trim().length === 0) continue
    const color = nonEmpty(label.color)
    mapped.push({ name, color: color !== undefined && HEX_COLOR.test(color) ? color : null })
  }
  return mapped
}

/**
 * A review's line-comment count when the host reports one. No recorded CNB review carries it, so this is 0
 * unless CNB starts reporting `comment_count`; the provider never counts by spending extra review reads.
 */
function commentCountOf(review: CnbReview): number {
  const reported = (review as CnbReview & { readonly comment_count?: unknown }).comment_count
  return typeof reported === 'number' && Number.isSafeInteger(reported) && reported >= 0 ? reported : 0
}

function commentItem(comment: CnbConversationComment): ChangeRequestActivityItem | undefined {
  const at = timeOf(comment.created_at)
  if (at === undefined) return undefined
  return {
    kind: 'comment',
    at,
    actor: authorOf(comment.author),
    body: comment.body ?? '',
    url: null,
  }
}

function reviewItem(review: CnbReview): ChangeRequestActivityItem | undefined {
  const at = timeOf(review.created_at) ?? timeOf(review.updated_at)
  const verdict = VERDICTS[(review.state ?? '').trim().toLowerCase()]
  // A state CNB adds later is not one of the four published verdicts; leave it out rather than mislabel it.
  if (at === undefined || verdict === undefined) return undefined
  return {
    kind: 'review',
    at,
    actor: authorOf(review.author),
    verdict,
    body: review.body ?? '',
    comments: commentCountOf(review),
    url: null,
  }
}

/** The first line of a commit message, as the contract's `title` asks. */
function titleOf(message: string | undefined): string {
  return (message ?? '').split(/\r?\n/, 1)[0] ?? ''
}

function commitItem(commit: CnbCommit): ChangeRequestActivityItem | undefined {
  const at = timeOf(commit.commit.author?.date) ?? timeOf(commit.commit.committer?.date)
  if (at === undefined) return undefined
  return {
    kind: 'commit',
    at,
    // A commit can name an email that no CNB account owns; the item then names no account.
    actor: authorOf(commit.author),
    sha: commit.sha,
    title: titleOf(commit.commit.message),
  }
}

/** Order entries by the instant they report, oldest first; equal times keep the source order. */
function byTime(left: ChangeRequestActivityItem, right: ChangeRequestActivityItem): number {
  return Date.parse(left.at) - Date.parse(right.at)
}

/**
 * Read the newest entries of one list endpoint.
 *
 * CNB's list endpoints are oldest first. The first page tells whether a source overflows and its total; an
 * overflowing source is then re-read from its last page, and the two ends are combined so the host's exact
 * ordering cannot hide the newest entries. The caller still cuts the combined timeline.
 */
async function newestSource<T>(
  load: (query: CnbPageQuery) => Promise<CnbPage<T>>,
  key: (item: T) => string,
): Promise<ActivitySource<T>> {
  const first = await load({ page: 1, pageSize: MAX_ACTIVITY_ITEMS, maxItems: MAX_ACTIVITY_ITEMS })
  if (!first.truncated) return { items: first.items, truncated: false }
  const total = first.total
  const pageSize = first.pageSize > 0 ? first.pageSize : MAX_ACTIVITY_ITEMS
  if (total === null) {
    // No `x-cnb-total`: only one page was seen, and older entries may exist beyond it.
    return { items: first.items, truncated: true }
  }
  const pages = Math.max(1, Math.ceil(total / pageSize))
  // Start one page before the last so a partial final page cannot make the newest bound look full.
  const start = Math.max(1, pages - 1)
  const tail = await load({ page: start, pageSize, maxItems: MAX_ACTIVITY_ITEMS * 2 })
  const merged = new Map<string, T>()
  for (const item of [...first.items, ...tail.items]) merged.set(key(item), item)
  return { items: [...merged.values()], truncated: true }
}

/** Build the reader the provider wires into its three description and activity members. */
export function createDescriptionReader(options: DescriptionReaderOptions): DescriptionReader {
  const { apiForToken, resolveToken } = options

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
    async readDescription(ref, signal) {
      const api = await apiFor(ref.repository.host)
      if (isFailure(api)) return api
      const slug = repositorySlug(ref.repository)
      try {
        const [pull, batch] = await Promise.all([
          api.pull(slug, ref.number, signal),
          api.pullsInBatch(slug, [ref.number], signal),
        ])
        rethrowIfAborted(signal)
        const item = batch.find((candidate) => Number(candidate.number) === ref.number)
        const createdAt = timeOf(item?.created_at)
        if (createdAt === undefined) {
          return {
            code: 'unavailable',
            message: `CNB reported no creation time for merge request #${ref.number}`,
          }
        }
        return {
          // Markdown source, verbatim: never rendered and never HTML-escaped.
          body: pull.body ?? '',
          labels: labelsOf(pull.labels),
          // CNB carries labels inline on the pull object and reports no total, so nothing can overflow here.
          labelsTruncated: false,
          // Private CNB image addresses answer only with the web session; the provider names none it cannot issue.
          images: {},
          imagesExpireAt: null,
          createdAt,
        }
      } catch (error) {
        rethrowIfAborted(signal)
        return asForgeFailure(error)
      }
    },

    async readActivity(ref, signal) {
      const api = await apiFor(ref.repository.host)
      if (isFailure(api)) return api
      const slug = repositorySlug(ref.repository)
      try {
        const [comments, reviews, commits] = await Promise.all([
          newestSource((query) => api.conversationComments(slug, ref.number, query, signal), (comment) => comment.id),
          newestSource((query) => api.reviews(slug, ref.number, query, signal), (review) => review.id),
          newestSource((query) => api.pullCommits(slug, ref.number, query, signal), (commit) => commit.sha),
        ])
        rethrowIfAborted(signal)
        const items = [
          ...comments.items.map(commentItem),
          ...reviews.items.map(reviewItem),
          ...commits.items.map(commitItem),
        ].filter((item): item is ChangeRequestActivityItem => item !== undefined)
        items.sort(byTime)
        const older = comments.truncated || reviews.truncated || commits.truncated || items.length > MAX_ACTIVITY_ITEMS
        return {
          items: items.slice(-MAX_ACTIVITY_ITEMS),
          truncated: older,
          // The merge request conversation accepts comments (ticket 05 adds `addComment`); CNB has no lock.
          viewerCanComment: true,
        }
      } catch (error) {
        rethrowIfAborted(signal)
        return asForgeFailure(error)
      }
    },

    async reviewerCandidates(ref, query, signal) {
      const api = await apiFor(ref.repository.host)
      if (isFailure(api)) return api
      const slug = repositorySlug(ref.repository)
      const needle = query.trim().toLowerCase()
      try {
        const page = await api.listMembers(
          slug,
          // One CNB page. The host's own `search=` is not used: its matching rules were never recorded, and
          // filtering here on login and name keeps a match the host would spell differently.
          { page: 1, pageSize: MEMBER_PAGE_SIZE, maxItems: MEMBER_PAGE_SIZE },
          signal,
        )
        rethrowIfAborted(signal)
        const candidates: ForgeReviewerCandidate[] = []
        for (const member of page.items) {
          if (candidates.length >= MAX_REVIEWER_CANDIDATES) break
          const login = nonEmpty(member.username)
          // An account with no login cannot be requested; never invent one.
          if (login === undefined) continue
          const name = nonEmpty(member.nickname) ?? null
          if (needle.length > 0) {
            const matches = login.toLowerCase().includes(needle) || (name?.toLowerCase().includes(needle) ?? false)
            if (!matches) continue
          }
          candidates.push({
            login,
            name,
            avatarUrl: nonEmpty(member.avatar) ?? null,
            // CNB suggests accounts from no history at all; it has no user search.
            suggested: false,
          })
        }
        return candidates
      } catch (error) {
        rethrowIfAborted(signal)
        return asForgeFailure(error)
      }
    },
  }
}
