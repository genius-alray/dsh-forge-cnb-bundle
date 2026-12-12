/**
 * The one rule that turns CNB's flat review comments into the contract's threads.
 *
 * CNB has no thread object. A review comment list holds roots and replies together, and a reply names its
 * root with `reply_to_comment_id` (`""` or `"0"` on a root). `readReview` renders these groups as threads and
 * the snapshot counts them, so both paths import this module: the two numbers must agree by construction and
 * never drift apart.
 *
 * Decisions documented where they are made:
 *
 * - A root starts its own thread. A reply follows `reply_to_comment_id` up to the first root; when the chain
 *   leaves the read (the parent was paged out) or loops, the reply starts a thread of its own rather than
 *   vanishing. A comment without its parent is still a thread, and the snapshot counts it as one.
 * - Threads keep host root order, and a thread's comments are ordered oldest first inside it.
 * - `resolved` is always false and `viewerCanResolve` false: CNB has no resolve field or endpoint. A button
 *   that cannot work must not exist (SPEC user story 15).
 * - Anchors: `original` uses the comment's own `commit_hash`/lines; `current` exists only when that commit is
 *   the read head. A file thread (`subject_type: "file"`) has no line anchor at all, as the contract
 *   specifies, even though CNB records its lines as zero. An orphan reply that becomes a thread root has no
 *   line range of its own (CNB stores `0/0`), so its anchors are null rather than a fabricated `0:0`.
 */

import type {
  ForgeAnchor,
  ForgeCommentId,
  ForgeReviewComment,
  ForgeReviewThread,
  ForgeThreadId,
} from '@deepseek-ai/dsh-experimental-forge'

import type { CnbApi } from './api/port.js'
import type { CnbDiffHunk, CnbPage, CnbReview, CnbReviewComment } from './api/types.js'
import { nonEmpty, rethrowIfAborted } from './support.js'

/** One CNB comment page; CNB clamps a larger `page_size` to this. */
const COMMENT_PAGE_SIZE = 100

/** The `prefix` CNB records for each hunk line type, used only when `prefix` is empty. */
const HUNK_PREFIX: Readonly<Record<string, string>> = {
  addition: '+',
  deletion: '-',
  context: ' ',
}

/** Object names are hexadecimal; compare case-insensitively as the GitHub provider does. */
export function sameCommit(left: string | undefined, right: string): boolean {
  return (left ?? '').trim().toLowerCase() === right.trim().toLowerCase()
}

/** A root review comment starts a thread; a reply names the comment it answers. */
export function isThreadRoot(comment: CnbReviewComment): boolean {
  const parent = comment.reply_to_comment_id?.trim()
  return parent === undefined || parent.length === 0 || parent === '0'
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

/** One thread's root and the comments grouped under it, in host root order and oldest comment first. */
export interface ThreadGroup {
  readonly root: CnbReviewComment
  readonly comments: readonly CnbReviewComment[]
}

/** Group the read comments into threads, the rule every consumer shares. */
export function groupThreads(comments: readonly CnbReviewComment[]): readonly ThreadGroup[] {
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
  const output: ThreadGroup[] = []
  for (const rootId of rootOrder) {
    const root = byId.get(rootId)
    const group = grouped.get(rootId)
    if (root === undefined || group === undefined) continue
    output.push({ root, comments: group })
  }
  return output
}

/** Synthesize the contract's threads from the read comments. */
export function synthesizeThreads(
  comments: readonly CnbReviewComment[],
  headSha: string,
  viewer: string | null,
): readonly ForgeReviewThread[] {
  return groupThreads(comments).map((group) => threadOf(group.root, group.comments, headSha, viewer))
}

/**
 * Count the synthesized threads of one read.
 *
 * This is the same grouping `synthesizeThreads` renders, so an orphan reply counts exactly once here and
 * appears as its own thread there.
 */
export function countReviewThreads(comments: readonly CnbReviewComment[]): number {
  return groupThreads(comments).length
}

/** One walked comment and the review whose comment page listed it. */
export interface WalkedComment {
  readonly reviewId: string
  readonly comment: CnbReviewComment
}

/** The comments one bounded walk read, and whether a page or a budget cut it short. */
export interface ReviewCommentWalk {
  readonly comments: readonly WalkedComment[]
  readonly truncated: boolean
}

/** Inputs of {@link walkReviewComments}. */
export interface ReviewCommentWalkOptions {
  /** Transport already built for the repository's host. */
  readonly api: CnbApi
  /** Repository route slug. */
  readonly slug: string
  /** Merge request number. */
  readonly number: number
  /** The already-read review page; the caller owns its own page/budget choice. */
  readonly reviews: CnbPage<CnbReview>
  /** Most review comments the walk may read. */
  readonly maxComments: number
  /** Most reviews the walk may inspect. */
  readonly maxReviews: number
  /** Caller cancellation, passed to every page read. */
  readonly signal: AbortSignal
  /** Stop at the first page that contains this comment id, instead of reading every page. */
  readonly findCommentId?: string
}

/**
 * Walk the review comments of a merge request in host order, one bounded page at a time.
 *
 * This is the one bounded read of `review.ts` (rendering threads), `snapshot.ts` (counting them), and
 * `threads.ts` (resolving a write target): CNB tells a root from a reply only after the comment is read, so
 * a thread budget cannot be applied before spending comment reads.
 *
 * Truncation is reported whenever the review page, a comment page, or the comment budget cuts the read
 * short. A `findCommentId` search that hits inside the budget reports no truncation, because the answer was
 * found; a search that does not is bounded like any other read.
 *
 * @returns the comments read and whether the read was cut short.
 */
export async function walkReviewComments(options: ReviewCommentWalkOptions): Promise<ReviewCommentWalk> {
  const { api, slug, number, reviews, maxComments, maxReviews, signal, findCommentId } = options
  let truncated = reviews.items.length > maxReviews
    || (reviews.total !== null && reviews.total > reviews.items.length)
    || reviews.truncated
  let remaining = Math.max(maxComments, 0)
  const comments: WalkedComment[] = []

  for (const review of reviews.items.slice(0, Math.max(maxReviews, 0))) {
    if (remaining <= 0) {
      // Another review is unread: its comments cannot be in the walk.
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
    rethrowIfAborted(signal)
    const kept = page.items.slice(0, remaining)
    comments.push(...kept.map((comment) => ({ reviewId: review.id, comment })))
    if (findCommentId !== undefined && kept.some((comment) => comment.id === findCommentId)) {
      return { comments, truncated }
    }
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
