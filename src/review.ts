/**
 * `readReview`: synthesizing CNB's flat review comments into the contract's threads.
 *
 * CNB has no thread object. A review comment list holds roots and replies together, and a reply names its
 * root with `reply_to_comment_id` (`""` or `"0"` on a root). Everything in this module is one level above
 * the transport; the delivery decisions are documented where they are made:
 *
 * - The head is verified before anything is synthesized. `readReview(ref, headSha)` reads the merge request
 *   and returns `stale` when its head is another commit, so `current` anchors never describe a head the
 *   caller did not ask about (the registry turns `stale` into an immediate re-poll, research §8.5).
 * - A reply whose root is not in the read is **attached as its own thread root** instead of being dropped.
 *   CNB can page a parent out of a bounded read, and silently hiding a reply would misrepresent the
 *   discussion; a thread without its parent is visible and honest, and the thread id is the reply's own id.
 * - Review comments are read oldest first in host order. A review's first comment shares the review's id,
 *   so ids are compared only against other comment ids, never against review ids.
 * - CNB always records a *published* review; a pending review is invisible to `GET /reviews` and to
 *   `GET /reviews/{id}` (research §0, §7), so `pendingReview` is always null and no pending review is
 *   invented from an orphan probe review.
 * - `resolved` is always false and `viewerCanResolve` false: CNB has no resolve field or endpoint. A button
 *   that cannot work must not exist (SPEC user story 15).
 * - `viewerCanReview` is true and `reviewEvents` follows the host's 403: the author of a merge request can
 *   only comment on it, everyone else can also approve or request changes.
 * - Anchors: `original` uses the comment's own `commit_hash`/lines; `current` exists only when that commit
 *   is the read head. A file thread (`subject_type: "file"`) has no line anchor at all, as the contract
 *   specifies, even though CNB records its lines as zero. An orphan reply that becomes a thread root has no
 *   line range of its own (CNB stores `0/0`), so its anchors are null rather than a fabricated `0:0`.
 * - The read is bounded by `maxReviewThreads` comments, the same budget ticket 02 uses to count threads:
 *   CNB can only tell a root from a reply after the comment is read, so a thread budget cannot be applied
 *   before spending comment reads. Hitting either the review-page bound or the comment budget marks
 *   `truncated`; the threads that were read stay complete and honest.
 */

import {
  type ChangeRequestRef,
  type ForgeAnchor,
  type ForgeCommentId,
  type ForgeFailure,
  type ForgeReviewComment,
  type ForgeReviewData,
  type ForgeReviewEvent,
  type ForgeReviewThread,
  type ForgeThreadId,
} from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbDiffHunk, CnbReviewComment, CnbReview } from './api/types.js'
import { repositorySlug } from './identity.js'
import { isThreadRoot } from './snapshot.js'

/** One CNB comment page; CNB clamps a larger `page_size` to this. */
const COMMENT_PAGE_SIZE = 100

/** The `prefix` CNB records for each hunk line type, used only when `prefix` is empty. */
const HUNK_PREFIX: Readonly<Record<string, string>> = {
  addition: '+',
  deletion: '-',
  context: ' ',
}

/** Inputs a review reader needs from the provider; `index.ts` supplies the same token path readiness uses. */
export interface ReviewReaderOptions {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
  /** Most review comments one read spends, which also bounds the threads it can synthesize. */
  readonly maxReviewThreads: number
}

/** The single member this ticket adds to the provider. */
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

/** Object names are hexadecimal; compare case-insensitively as the GitHub provider does. */
function sameCommit(left: string | undefined, right: string): boolean {
  return (left ?? '').trim().toLowerCase() === right.trim().toLowerCase()
}

/** The root a reply names, or undefined for a root comment. */
function parentIdOf(comment: CnbReviewComment): string | undefined {
  const parent = comment.reply_to_comment_id?.trim()
  return parent === undefined || parent.length === 0 || parent === '0' ? undefined : parent
}

/**
 * The comment id that starts the thread this comment belongs to.
 *
 * A root starts its own thread. A reply follows its parent up to the first root; when the chain leaves the
 * read (the parent was not returned) or loops, the reply starts a thread of its own rather than vanishing.
 */
function threadRootIdOf(comment: CnbReviewComment, byId: ReadonlyMap<string, CnbReviewComment>): string {
  if (isThreadRoot(comment)) return comment.id
  let parentId = parentIdOf(comment)
  const seen = new Set<string>([comment.id])
  while (parentId !== undefined && !seen.has(parentId)) {
    const parent = byId.get(parentId)
    if (parent === undefined) break
    if (isThreadRoot(parent)) return parent.id
    seen.add(parentId)
    parentId = parentIdOf(parent)
  }
  // The read did not contain the root (bounded pages) or the chain looped: keep the comment as a thread root.
  return comment.id
}

/** CNB's subject word, where only `file` means a whole-file thread; a root `reply` still needs a subject. */
function subjectOf(comment: CnbReviewComment): 'line' | 'file' {
  return comment.subject_type?.trim().toLowerCase() === 'file' ? 'file' : 'line'
}

/** The side the thread's lines number: the recorded end side wins, then the start side. */
function sideOf(comment: CnbReviewComment): 'L' | 'R' {
  const end = comment.end_side?.trim().toLowerCase()
  if (end === 'left') return 'L'
  if (end === 'right') return 'R'
  const start = comment.start_side?.trim().toLowerCase()
  return start === 'left' ? 'L' : 'R'
}

/** The comment's own line range, or null when CNB recorded no usable range (`0/0` for a reply or a file). */
function linesOf(comment: CnbReviewComment): { readonly startLine: number; readonly endLine: number } | null {
  const end = comment.end_line
  if (end === undefined || !Number.isSafeInteger(end) || end < 1) return null
  const start = comment.start_line
  const startLine = start !== undefined && Number.isSafeInteger(start) && start >= 1 && start <= end ? start : end
  return { startLine, endLine: end }
}

/** The anchor at `commit`, or null when the comment recorded no line range. */
function anchorAt(comment: CnbReviewComment, commit: string): ForgeAnchor | null {
  const lines = linesOf(comment)
  return lines === null ? null : { commit, startLine: lines.startLine, endLine: lines.endLine }
}

/** Rebuild the recorded hunk as text: use `prefix` when CNB filled it, else derive it from `type`. */
function diffHunkOf(hunk: readonly CnbDiffHunk[] | null | undefined): string | null {
  if (hunk === null || hunk === undefined || hunk.length === 0) return null
  return hunk
    .map((line) => {
      const prefix = line.prefix.length > 0 ? line.prefix : HUNK_PREFIX[line.type.trim().toLowerCase()] ?? ' '
      return `${prefix}${line.content}`
    })
    .join('\n')
}

/** Map one CNB review comment; `viewerCanEdit` is the only host permission CNB can answer from authorship. */
function commentOf(comment: CnbReviewComment, viewer: string | null): ForgeReviewComment {
  const author = comment.author
  const login = nonEmpty(author?.username)
  const isViewer = viewer !== null && login !== undefined && login.toLowerCase() === viewer.toLowerCase()
  return {
    id: comment.id as ForgeCommentId,
    author: author === undefined
      ? null
      : { login: login ?? '', avatarUrl: nonEmpty(author.avatar) ?? null, bot: author.is_npc === true },
    body: comment.body,
    createdAt: nonEmpty(comment.created_at) ?? '',
    pending: false,
    url: null,
    viewerCanEdit: isViewer,
    viewerCanDelete: false,
  }
}

/** Map one root comment and its comments into a thread; the root supplies the thread's position and hunk. */
function threadOf(
  root: CnbReviewComment,
  comments: readonly CnbReviewComment[],
  headSha: string,
  viewer: string | null,
): ForgeReviewThread {
  const subject = subjectOf(root)
  const commit = nonEmpty(root.commit_hash)
  // A whole-file thread has no line position in the contract, even when CNB records a commit for it.
  const original = subject === 'file' || commit === undefined ? null : anchorAt(root, commit)
  // `current` exists only while the thread's own commit is the head the caller asked about.
  const current = subject === 'line' && sameCommit(root.commit_hash, headSha) ? anchorAt(root, headSha) : null
  const ordered = [...comments].sort((left, right) =>
    (left.created_at ?? '').localeCompare(right.created_at ?? ''))
  return {
    id: root.id as ForgeThreadId,
    path: nonEmpty(root.path) ?? '',
    side: sideOf(root),
    subject,
    current,
    original,
    diffHunk: diffHunkOf(root.diff_hunk),
    // CNB has no resolve field and no endpoint that changes one, so a thread is never resolved.
    resolved: false,
    viewerCanReply: true,
    viewerCanResolve: false,
    comments: ordered.map((comment) => commentOf(comment, viewer)),
  }
}

/** Group the read comments into threads, in host root order and oldest comment first inside a thread. */
function synthesizeThreads(
  comments: readonly CnbReviewComment[],
  headSha: string,
  viewer: string | null,
): readonly ForgeReviewThread[] {
  const byId = new Map<string, CnbReviewComment>()
  for (const comment of comments) {
    if (!byId.has(comment.id)) byId.set(comment.id, comment)
  }
  const grouped = new Map<string, CnbReviewComment[]>()
  const rootOrder: string[] = []
  for (const comment of comments) {
    const rootId = threadRootIdOf(comment, byId)
    const group = grouped.get(rootId)
    if (group === undefined) grouped.set(rootId, [comment])
    else group.push(comment)
    // A root comment (or an orphan reply that became one) fixes its thread's place in host order.
    if (rootId === comment.id) rootOrder.push(rootId)
  }
  const threads: ForgeReviewThread[] = []
  for (const rootId of rootOrder) {
    const root = byId.get(rootId)
    const group = grouped.get(rootId)
    if (root === undefined || group === undefined) continue
    threads.push(threadOf(root, group, headSha, viewer))
  }
  return threads
}

/** The decisions CNB lets this viewer record: its author may only comment, because self-approval is a 403. */
function reviewEventsFor(viewer: string | null, author: string | null): readonly ForgeReviewEvent[] {
  if (viewer !== null && author !== null && viewer.toLowerCase() === author.toLowerCase()) return ['comment']
  return ['comment', 'approve', 'request-changes']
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

  /**
   * Read the review comments of every review in host order, bounded by the comment budget.
   *
   * @returns the comments in read order and whether a page or the budget cut the read short.
   */
  async function readComments(
    api: CnbApi,
    slug: string,
    number: number,
    reviews: { readonly items: readonly CnbReview[]; readonly total: number | null; readonly truncated: boolean },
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
        const { comments, truncated } = await readComments(api, slug, ref.number, reviews, signal)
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
