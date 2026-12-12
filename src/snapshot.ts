/**
 * The CNB batch reads and their mapping to `ChangeRequestSnapshot` / `ChangeRequestBrief`.
 *
 * Everything here is one level above the transport: it decides which CNB endpoints one `fetch` call spends,
 * how a silently dropped `pull-in-batch` number becomes `not-found`, and how CNB's recorded shapes become
 * the contract's fields. Delivery decisions, documented where they are made:
 *
 * - Refs are grouped by repository, not by host: the registry batches per host, but one `fetch` call may
 *   carry several repositories of that host, and each repository's `pull-in-batch` must run exactly once.
 * - A snapshot is all-or-nothing per change request. `pull`, `pullFiles`, `pullCommitStatuses`, `reviews`
 *   and the review-comment reads are required subs; if any fails, that key reports the failure and never a
 *   snapshot with fabricated zeros. A sibling snapshot is unaffected.
 * - The two repository-level reads (the viewer's access level and the merge settings) are shared by every
 *   change request of the repository in one call. Their failure degrades only the fields they feed, so a
 *   permission read that fails costs `stateChanges`/`canRequestReviews`, and a settings read that fails
 *   costs `mergeMethods`, but neither fails a snapshot.
 * - `unresolvedThreads` is required on every snapshot and CNB's batch endpoint has no thread count, so this
 *   module spends review reads on it. The work is bounded (ten reviews, `maxReviewThreads` comments); when
 *   a bound is hit the count is a lower bound and `threadsTruncated` says so. It never reports `false` for
 *   a number it did not count.
 * - Cancellation: every transport call takes the caller's signal; an aborted call rejects the whole `fetch`
 *   rather than resolving with partial results, because the registry discards an aborted call anyway.
 */

import {
  changeRequestKey,
  type ChangeRequestBrief,
  type ChangeRequestCheck,
  type ChangeRequestKey,
  type ChangeRequestRef,
  type ChangeRequestReviewer,
  type ChangeRequestSnapshot,
  type ChangeRequestState,
  type ChangeRequestStateChange,
  type CheckState,
  type ChecksRollup,
  type ForgeFailure,
  type Mergeability,
  type MergeMethod,
  type ReviewDecision,
  type ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError, asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type {
  CnbAccessLevel,
  CnbCommitStatus,
  CnbPull,
  CnbPullCommitStatuses,
  CnbPullFile,
  CnbPullSettings,
  CnbPullSummary,
  CnbReview,
  CnbReviewComment,
  CnbReviewer,
} from './api/types.js'
import { branchName, changeRequestUrl, repositorySlug } from './identity.js'
import { countReviewThreads } from './review-threads.js'

/** Repository access levels that may close, reopen, or request reviews. CNB spells maintainer `Master`. */
const WRITE_ACCESS_LEVELS: ReadonlySet<string> = new Set(['owner', 'master', 'developer'])

/** Most reviews one snapshot inspects while counting threads. */
const MAX_COUNTED_REVIEWS = 10

/** The review page query: one page is enough to decide whether more than {@link MAX_COUNTED_REVIEWS} exist. */
const REVIEW_PAGE = { pageSize: 100, maxItems: MAX_COUNTED_REVIEWS + 1 } as const

/** Inputs a reader needs from the provider; `index.ts` supplies the same token path readiness uses. */
export interface SnapshotReaderOptions {
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
  /** Most review comments one snapshot reads while counting threads. */
  readonly maxReviewThreads: number
}

/** The reads this ticket adds, all keyed by `changeRequestKey`. */
export interface SnapshotReader {
  /** Read full snapshots for the batch's refs; one entry per requested key, success or failure. */
  fetch(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>>

  /** Read briefs for the batch's refs; one entry per requested key, success or failure. */
  fetchBriefs(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>>

  /** Read the same full snapshot `fetch` produces, for one change request on demand. */
  fetchChecks(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestSnapshot | ForgeFailure>
}

/** One repository's share of a batch read. */
interface RepositoryBatch {
  readonly refs: readonly ChangeRequestRef[]
  /** CNB route slug, `owner/repo` or `group/sub/repo`. */
  readonly slug: string
  /** Host the token is resolved for. */
  readonly host: string
}

/** What the repository-level reads feed every snapshot of that repository. */
interface RepositoryContext {
  /** Whether the viewer may write (Owner, Master, or Developer). */
  readonly canWrite: boolean
  readonly mergeMethods: readonly MergeMethod[]
}

/** The thread count for one merge request, and whether it is a lower bound. */
interface ThreadCount {
  readonly unresolved: number
  readonly truncated: boolean
}

/** Separate a resolved transport from the failure token resolution reported instead. */
function isFailure(value: CnbApi | ForgeFailure): value is ForgeFailure {
  return typeof (value as ForgeFailure).code === 'string'
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : String(error)
}

/** Abort-shaped failures are the caller's cancellation, never a `ForgeFailure` the caller should see. */
function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the read was cancelled')
}

/** An empty CNB string means "absent"; the contract wants null there, not `""`. */
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/** Group refs by repository while preserving the caller's order, so `results` stays readable. */
function groupByRepository(refs: readonly ChangeRequestRef[]): readonly RepositoryBatch[] {
  const groups = new Map<string, { refs: ChangeRequestRef[]; slug: string; host: string }>()
  for (const ref of refs) {
    const slug = repositorySlug(ref.repository)
    const host = ref.repository.host.trim().toLowerCase()
    const key = `${host}\u0000${slug}`
    const existing = groups.get(key)
    if (existing === undefined) {
      groups.set(key, { refs: [ref], slug, host })
    } else {
      existing.refs.push(ref)
    }
  }
  return [...groups.values()]
}

/** One entry per number, in request order; CNB returns items in request order but may drop numbers. */
function uniqueNumbers(refs: readonly ChangeRequestRef[]): readonly number[] {
  const seen = new Set<number>()
  const numbers: number[] = []
  for (const ref of refs) {
    if (seen.has(ref.number)) continue
    seen.add(ref.number)
    numbers.push(ref.number)
  }
  return numbers
}

/** The merge request CNB did not return for a requested number. Never shift a neighbour onto this key. */
function notFound(ref: ChangeRequestRef): ForgeFailure {
  return {
    code: 'not-found',
    message: `CNB has no merge request ${ref.number} in ${repositorySlug(ref.repository)}`,
  }
}

/** Map CNB's `mergeable_state`; only two live values are conclusive. */
function mergeabilityOf(state: string | undefined): Mergeability {
  if (state === 'mergeable') return 'mergeable'
  if (state === 'conflict') return 'conflicting'
  return 'unknown'
}

/** CNB's `blocked_on` is `""` and `"unblocked"` when not blocked; any other non-empty value is a blocker. */
function isBlocked(pull: CnbPullSummary): boolean {
  const blockedOn = pull.blocked_on?.trim().toLowerCase() ?? ''
  return blockedOn.length > 0 && blockedOn !== 'unblocked'
}

/** A merged request stays `closed` with `is_merged: true`; CNB never reports `merged`. */
function stateOf(pull: CnbPullSummary): ChangeRequestState {
  if (pull.is_merged === true) return 'merged'
  return pull.state === 'closed' ? 'closed' : 'open'
}

/** The state changes CNB accepts from this state and this viewer. See the ticket's deviation note. */
function stateChangesOf(state: ChangeRequestState, canWrite: boolean): readonly ChangeRequestStateChange[] {
  if (!canWrite || state === 'merged') return []
  return [state === 'open' ? 'close' : 'reopen']
}

/** A reviewer's recorded state as the contract's verdict; `pending` is a request, not a verdict yet. */
function verdictOf(reviewState: string | undefined): ReviewVerdict | null {
  switch (reviewState?.trim().toLowerCase()) {
    case 'approved':
      return 'approved'
    case 'changes_requested':
      return 'changes-requested'
    case 'commented':
      return 'commented'
    case 'dismissed':
      return 'dismissed'
    default:
      return null
  }
}

/** CNB reviewers, author excluded and each login once, in host order. */
function reviewerEntries(pull: CnbPullSummary, author: string | null): readonly CnbReviewer[] {
  const seen = new Set<string>()
  const entries: CnbReviewer[] = []
  for (const reviewer of pull.reviewers ?? []) {
    const login = nonEmpty(reviewer.username)
    if (login === undefined || login === author || seen.has(login)) continue
    seen.add(login)
    entries.push(reviewer)
  }
  return entries
}

/** Aggregate review outcome per the ticket: changes requested, else approved, else any pending request. */
function reviewDecisionOf(entries: readonly CnbReviewer[]): ReviewDecision {
  const states = entries.map((entry) => entry.review_state?.trim().toLowerCase() ?? '')
  if (states.includes('changes_requested')) return 'changes-requested'
  if (states.includes('approved')) return 'approved'
  if (states.includes('pending')) return 'review-required'
  return 'none'
}

/** Map the recorded reviewers, preserving `requested` and the verdict. */
function reviewersOf(entries: readonly CnbReviewer[]): readonly ChangeRequestReviewer[] {
  return entries.map((entry) => ({
    kind: entry.is_npc === true ? 'bot' : 'user',
    login: entry.username?.trim() ?? '',
    avatarUrl: nonEmpty(entry.avatar) ?? null,
    requested: entry.review_state?.trim().toLowerCase() === 'pending',
    codeOwner: false,
    verdict: verdictOf(entry.review_state),
    reviewedSha: null,
  }))
}

/** One CNB status state as a contract check state. `error` is a failure; an unknown word claims nothing. */
function checkStateOf(state: string): CheckState {
  switch (state.trim().toLowerCase()) {
    case 'pending':
      return 'pending'
    case 'success':
      return 'success'
    case 'failure':
    case 'error':
      return 'failure'
    case 'skipped':
      return 'skipped'
    case 'cancelled':
    case 'canceled':
      return 'cancelled'
    default:
      // CNB documents `neutral` but never emitted it; an unrecognised state is neither pass nor fail.
      return 'neutral'
  }
}

/** The object endpoint's rollup; with no items there is nothing to roll up, whatever `.state` says. */
function rollupOf(statuses: CnbPullCommitStatuses): ChecksRollup {
  if (statuses.statuses.length === 0) return 'none'
  switch (statuses.state.trim().toLowerCase()) {
    case 'success':
      return 'success'
    case 'pending':
      return 'pending'
    case 'failure':
    case 'error':
      return 'failure'
    default:
      return 'none'
  }
}

/**
 * The array endpoint's rollup, computed from the statuses it reports.
 *
 * The array carries no aggregate `state`, so the rollup is the host's own precedence: a failure beats a
 * pending check, which beats a success; no status at all is `none`.
 */
function rollupOfArray(statuses: readonly CnbCommitStatus[]): ChecksRollup {
  if (statuses.length === 0) return 'none'
  const states = statuses.map((status) => checkStateOf(status.state))
  if (states.includes('failure')) return 'failure'
  if (states.includes('pending')) return 'pending'
  if (states.includes('success')) return 'success'
  return 'none'
}

/** One CNB commit status as a contract check; every CNB check is a commit status, so `rerun` is always null. */
function checkOf(status: CnbCommitStatus): ChangeRequestCheck {
  return {
    name: status.context,
    state: checkStateOf(status.state),
    url: nonEmpty(status.target_url) ?? null,
    workflow: null,
    startedAt: null,
    completedAt: null,
    rerun: null,
  }
}

/** The two CNB status shapes as the contract's checks and rollup. */
interface CheckRead {
  readonly items: readonly ChangeRequestCheck[]
  readonly rollup: ChecksRollup
}

/** Whether the object route's answer means "this route is not available here", so the array route can be read. */
function objectRouteUnavailable(error: unknown): boolean {
  return error instanceof CnbApiError && (error.status === 404 || error.status === 405)
}

/**
 * Read the head commit's statuses, handling both CNB shapes.
 *
 * `/pulls/{n}/commit-statuses` reports one object with the host's own rollup; `/git/commit-statuses/{sha}`
 * reports a bare array and carries no aggregate. The object route is read first, and only a host that does
 * not serve it (404/405) falls back to the array route for the head commit: a rate limit or a timeout must
 * not double the read.
 */
async function readChecks(
  api: CnbApi,
  slug: string,
  number: number,
  headSha: string,
  signal: AbortSignal,
): Promise<CheckRead> {
  try {
    const statuses = await api.pullCommitStatuses(slug, number, signal)
    return { items: statuses.statuses.map(checkOf), rollup: rollupOf(statuses) }
  } catch (error) {
    rethrowIfAborted(signal)
    if (!objectRouteUnavailable(error) || headSha.trim().length === 0) throw error
  }
  const statuses = await api.commitStatuses(slug, headSha, signal)
  return { items: statuses.map(checkOf), rollup: rollupOfArray(statuses) }
}

/** `GET /settings/pull-request` as the merge methods CNB accepts, in the recorded order. */
function mergeMethodsOf(settings: CnbPullSettings | undefined): readonly MergeMethod[] {
  if (settings === undefined) return []
  const methods: MergeMethod[] = []
  if (settings.allow_merge_commit_merge === true) methods.push('merge')
  if (settings.allow_squash_merge === true) methods.push('squash')
  if (settings.allow_rebase_merge === true) methods.push('rebase')
  return methods
}

/** The viewer's access level on the repository. */
function canWriteOf(level: CnbAccessLevel | undefined): boolean {
  const name = level?.access_level?.trim().toLowerCase()
  return name !== undefined && WRITE_ACCESS_LEVELS.has(name)
}

/** The updated time the batch item carries; the single-PR object has no `updated_at` at all. */
function updatedAtOf(batch: CnbPullSummary): string {
  return nonEmpty(batch.updated_at) ?? nonEmpty(batch.last_acted_at) ?? nonEmpty(batch.created_at) ?? ''
}

/** `closed_at` is `""` while open; the contract wants null then. */
function closedAtOf(pull: CnbPull, batch: CnbPullSummary): string | null {
  return nonEmpty(pull.closed_at) ?? nonEmpty(batch.closed_at) ?? null
}

/**
 * Sum the per-file line counts, refusing to invent a zero for a count CNB did not report.
 *
 * `additions`/`deletions` are not on the merge request object; the file list is the only source. A missing
 * count is silently understated if it becomes zero, so the whole snapshot fails and names the files instead.
 */
function sumCounts(files: readonly CnbPullFile[]): { readonly additions: number; readonly deletions: number } | ForgeFailure {
  let additions = 0
  let deletions = 0
  const missing: string[] = []
  for (const file of files) {
    const added = file.additions as number | undefined
    const deleted = file.deletions as number | undefined
    if (!Number.isSafeInteger(added) || (added as number) < 0 || !Number.isSafeInteger(deleted) || (deleted as number) < 0) {
      const fields = [
        Number.isSafeInteger(added) ? undefined : 'additions',
        Number.isSafeInteger(deleted) ? undefined : 'deletions',
      ].filter((field): field is string => field !== undefined)
      missing.push(`${JSON.stringify(file.filename)} (${fields.join(', ')})`)
      continue
    }
    additions += added as number
    deletions += deleted as number
  }
  if (missing.length > 0) {
    return {
      code: 'unavailable',
      message: `CNB reported no line counts for ${missing.join(', ')}; refusing to sum a partial file list`,
    }
  }
  return { additions, deletions }
}

/**
 * Assemble one snapshot from the required reads.
 *
 * @param input the requested ref, the two CNB objects, the file list, the checks read, the thread count,
 * and the repository context.
 * @returns the contract snapshot, or the failure of a read whose counts cannot be stated honestly.
 */
function snapshotOf(input: {
  readonly ref: ChangeRequestRef
  readonly pull: CnbPull
  readonly batch: CnbPullSummary
  readonly files: readonly CnbPullFile[]
  readonly checks: CheckRead
  readonly threads: ThreadCount
  readonly context: RepositoryContext
}): ChangeRequestSnapshot | ForgeFailure {
  const { ref, pull, batch, files, checks, threads, context } = input
  const counts = sumCounts(files)
  if ('code' in counts) return counts
  const state = stateOf(pull)
  const draft = pull.is_wip === true
  const mergeability = mergeabilityOf(pull.mergeable_state)
  const author = nonEmpty(pull.author?.username) ?? null
  const entries = reviewerEntries(pull, author)

  return {
    ref,
    url: changeRequestUrl(ref),
    title: pull.title,
    state,
    draft,
    stateChanges: stateChangesOf(state, context.canWrite),
    author,
    headBranch: branchName(pull.head.ref),
    headSha: pull.head.sha,
    baseBranch: branchName(pull.base.ref),
    baseSha: pull.base.sha,
    additions: counts.additions,
    deletions: counts.deletions,
    mergeability,
    mergeReady: state === 'open' && !draft && mergeability === 'mergeable' && !isBlocked(pull),
    mergeMethods: context.mergeMethods,
    // CNB has no way to bring the base into the head: no update endpoint, and no ahead/behind read to
    // name one; the contract explicitly allows the empty list.
    branchUpdates: [],
    reviewDecision: reviewDecisionOf(entries),
    reviewers: reviewersOf(entries),
    reviewersTruncated: false,
    canRequestReviews: context.canWrite,
    checks: checks.items,
    checksRollup: checks.rollup,
    checksTruncated: false,
    canRerunChecks: false,
    unresolvedThreads: threads.unresolved,
    threadsTruncated: threads.truncated,
    closingIssues: [],
    closingIssuesTruncated: false,
    updatedAt: updatedAtOf(batch),
    closedAt: closedAtOf(pull, batch),
    // `autoMerge` is omitted: CNB exposes no automatic merge.
  }
}

/**
 * Assemble one brief from the batch item and the statuses read.
 *
 * The batch endpoint carries no `is_merged` and, in the recorded response, an empty `reviewers` list. The
 * brief is therefore best-effort: a merged request may look `closed`, and an unread review state looks
 * `none`. The snapshot is the authoritative read for both.
 */
function briefOf(
  ref: ChangeRequestRef,
  item: CnbPullSummary,
  checks: CheckRead,
): ChangeRequestBrief {
  const author = nonEmpty(item.author?.username) ?? null
  return {
    ref,
    url: changeRequestUrl(ref),
    title: item.title,
    // `is_merged` is absent from the batch item; map it when CNB does send it.
    state: stateOf(item),
    draft: item.is_wip === true,
    mergeability: mergeabilityOf(item.mergeable_state),
    reviewDecision: reviewDecisionOf(reviewerEntries(item, author)),
    checksRollup: checks.rollup,
  }
}

/**
 * Count the review threads of one merge request, exactly when the bound allows it.
 *
 * The count uses the same grouping `review-threads.ts` renders as threads, so an orphan reply counts as the
 * thread it becomes there. CNB has no resolve field, so every counted thread is unresolved. The count is a
 * lower bound whenever the review page or the comment budget cuts the read short.
 *
 * @param api transport.
 * @param slug repository route slug.
 * @param number merge request number.
 * @param page the already-read review page.
 * @param maxComments most review comments to read.
 * @param signal caller cancellation.
 * @returns the count and whether it is a lower bound.
 */
async function countThreads(
  api: CnbApi,
  slug: string,
  number: number,
  page: { readonly items: readonly CnbReview[]; readonly total: number | null; readonly truncated: boolean },
  maxComments: number,
  signal: AbortSignal,
): Promise<ThreadCount> {
  let truncated = page.items.length > MAX_COUNTED_REVIEWS
    || (page.total !== null && page.total > page.items.length)
    || page.truncated
  let remaining = Math.max(maxComments, 0)
  const comments: CnbReviewComment[] = []

  for (const review of page.items.slice(0, MAX_COUNTED_REVIEWS)) {
    if (remaining <= 0) {
      // Another review is unread: its threads cannot be in the count.
      truncated = true
      break
    }
    const pageComments = await api.reviewComments(
      slug,
      number,
      review.id,
      { pageSize: 100, maxItems: remaining + 1 },
      signal,
    )
    comments.push(...pageComments.items.slice(0, remaining))
    if (pageComments.items.length > remaining) {
      truncated = true
      remaining = 0
    } else {
      remaining -= pageComments.items.length
    }
    if (pageComments.total !== null && pageComments.total > pageComments.items.length) truncated = true
    else if (pageComments.total === null && pageComments.truncated) truncated = true
  }

  return { unresolved: countReviewThreads(comments), truncated }
}

/** Build the reader the provider wires into `fetch`, `fetchBriefs`, and `fetchChecks`. */
export function createSnapshotReader(options: SnapshotReaderOptions): SnapshotReader {
  const { apiForToken, resolveToken, maxReviewThreads } = options

  /** Build (or report) the transport for one host, resolving the token once per batch. */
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

  /** The two repository-level reads, each degrading only the fields it feeds. */
  async function repositoryContext(api: CnbApi, slug: string, signal: AbortSignal): Promise<RepositoryContext> {
    const [canWrite, mergeMethods] = await Promise.all([
      api.accessLevel(slug, signal).then(
        (level) => canWriteOf(level),
        (error: unknown) => {
          rethrowIfAborted(signal)
          return false
        },
      ),
      api.pullSettings(slug, signal).then(
        (settings) => mergeMethodsOf(settings),
        (error: unknown) => {
          rethrowIfAborted(signal)
          return [] as readonly MergeMethod[]
        },
      ),
    ])
    rethrowIfAborted(signal)
    return { canWrite, mergeMethods }
  }

  /** One snapshot for a batch item that CNB returned; all required reads or nothing. */
  async function readSnapshot(
    api: CnbApi,
    batch: RepositoryBatch,
    ref: ChangeRequestRef,
    item: CnbPullSummary,
    context: RepositoryContext,
    signal: AbortSignal,
  ): Promise<ChangeRequestSnapshot | ForgeFailure> {
    try {
      const [pull, files, checks, reviews] = await Promise.all([
        api.pull(batch.slug, ref.number, signal),
        api.pullFiles(batch.slug, ref.number, signal),
        // The array route needs a commit; the batch item names the head the caller saw.
        readChecks(api, batch.slug, ref.number, item.head.sha, signal),
        api.reviews(batch.slug, ref.number, REVIEW_PAGE, signal),
      ])
      rethrowIfAborted(signal)
      const threads = await countThreads(api, batch.slug, ref.number, reviews, maxReviewThreads, signal)
      rethrowIfAborted(signal)
      return snapshotOf({ ref, pull, batch: item, files, checks, threads, context })
    } catch (error) {
      rethrowIfAborted(signal)
      return asForgeFailure(error)
    }
  }

  /** Read every ref of one repository's batch; the batch call itself is made once. */
  async function readRepository(
    api: CnbApi,
    batch: RepositoryBatch,
    results: Map<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>,
    signal: AbortSignal,
  ): Promise<void> {
    const context = repositoryContext(api, batch.slug, signal)
    // The context is awaited below; this no-op handler only keeps an early return (batch failure) from
    // leaving a rejected promise unobserved.
    void context.catch(() => undefined)
    const numbers = uniqueNumbers(batch.refs)
    let items: readonly CnbPullSummary[]
    try {
      items = await api.pullsInBatch(batch.slug, numbers, signal)
    } catch (error) {
      rethrowIfAborted(signal)
      const failure = asForgeFailure(error)
      for (const ref of batch.refs) results.set(changeRequestKey(ref), failure)
      return
    }
    const shared = await context
    rethrowIfAborted(signal)

    const byNumber = new Map<number, CnbPullSummary>()
    for (const item of items) {
      const number = Number(item.number)
      if (Number.isSafeInteger(number)) byNumber.set(number, item)
    }

    const entries = await Promise.all(batch.refs.map(async (ref) => {
      const item = byNumber.get(ref.number)
      const value = item === undefined
        ? notFound(ref)
        : await readSnapshot(api, batch, ref, item, shared, signal)
      return [changeRequestKey(ref), value] as const
    }))
    rethrowIfAborted(signal)
    for (const [key, value] of entries) results.set(key, value)
  }

  /** Read every brief of one repository's batch; the batch call itself is made once. */
  async function readBriefs(
    api: CnbApi,
    batch: RepositoryBatch,
    results: Map<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>,
    signal: AbortSignal,
  ): Promise<void> {
    let items: readonly CnbPullSummary[]
    try {
      items = await api.pullsInBatch(batch.slug, uniqueNumbers(batch.refs), signal)
    } catch (error) {
      rethrowIfAborted(signal)
      const failure = asForgeFailure(error)
      for (const ref of batch.refs) results.set(changeRequestKey(ref), failure)
      return
    }
    const byNumber = new Map<number, CnbPullSummary>()
    for (const item of items) {
      const number = Number(item.number)
      if (Number.isSafeInteger(number)) byNumber.set(number, item)
    }

    const entries = await Promise.all(batch.refs.map(async (ref) => {
      const item = byNumber.get(ref.number)
      if (item === undefined) return [changeRequestKey(ref), notFound(ref)] as const
      try {
        const checks = await readChecks(api, batch.slug, ref.number, item.head.sha, signal)
        return [changeRequestKey(ref), briefOf(ref, item, checks)] as const
      } catch (error) {
        rethrowIfAborted(signal)
        return [changeRequestKey(ref), asForgeFailure(error)] as const
      }
    }))
    rethrowIfAborted(signal)
    for (const [key, value] of entries) results.set(key, value)
  }

  /** The full snapshot read; `fetchChecks` is the same path for one ref. */
  async function fetch(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>> {
    const results = new Map<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>()
    for (const batch of groupByRepository(refs)) {
      rethrowIfAborted(signal)
      const api = await apiFor(batch.host)
      if (isFailure(api)) {
        for (const ref of batch.refs) results.set(changeRequestKey(ref), api)
        continue
      }
      await readRepository(api, batch, results, signal)
    }
    return results
  }

  return {
    fetch,

    async fetchBriefs(refs, signal) {
      const results = new Map<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>()
      for (const batch of groupByRepository(refs)) {
        rethrowIfAborted(signal)
        const api = await apiFor(batch.host)
        if (isFailure(api)) {
          for (const ref of batch.refs) results.set(changeRequestKey(ref), api)
          continue
        }
        await readBriefs(api, batch, results, signal)
      }
      return results
    },

    async fetchChecks(ref, signal) {
      const results = await fetch([ref], signal)
      return results.get(changeRequestKey(ref))
        ?? { code: 'not-found' as const, message: `no result for ${ref.number}` }
    },
  }
}
