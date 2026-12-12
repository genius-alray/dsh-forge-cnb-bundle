/**
 * A fixture-driven `CnbApi` fake for provider tests and for every later ticket.
 *
 * Usage:
 *
 * ```ts
 * const api = new FakeCnbApi({
 *   routes: { 'GET /user': userFixture, 'GET /alray-lab/dsh-lab': repositoryFixture },
 *   handlers: { user: async () => { throw raiseForgeFailure('unauthenticated', 'HTTP 401') } },
 * })
 * ```
 *
 * A route key is either the method name (`user`) or the canonical CNB route the method calls
 * (`GET /user`). A call that matches neither throws {@link UnrecordedCnbRouteError} naming the route and
 * the recorded keys, so a missing recording is never mistaken for an empty answer.
 */

import type { ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError } from '../../src/api/failure.ts'
import type { CnbApi, CnbRepoSlug } from '../../src/api/port.ts'
import type {
  CnbAccessLevel,
  CnbBranch,
  CnbBranchQuery,
  CnbCommit,
  CnbCommitStatus,
  CnbCompare,
  CnbConversationComment,
  CnbFileContent,
  CnbGitHead,
  CnbMember,
  CnbMemberAccessLevel,
  CnbMemberQuery,
  CnbMergeRequest,
  CnbMergeResult,
  CnbPage,
  CnbPageQuery,
  CnbPull,
  CnbPullCommitStatuses,
  CnbPullFile,
  CnbPullListQuery,
  CnbPullPatch,
  CnbPullSettings,
  CnbPullSummary,
  CnbRepository,
  CnbReview,
  CnbReviewComment,
  CnbReviewSubmission,
  CnbUser,
} from '../../src/api/types.ts'

/** One method invocation, kept for assertions. */
export interface CnbCall {
  /** Port method that ran. */
  readonly method: keyof CnbApi
  /** Canonical route the HTTP client would have called. */
  readonly route: string
  /** Arguments after the signal. */
  readonly args: readonly unknown[]
  /** The signal the provider passed. */
  readonly signal: AbortSignal
}

/** A handler receives the provider's signal first, then the method arguments. */
export type CnbHandler = (signal: AbortSignal, ...args: any[]) => unknown

/** Options for {@link FakeCnbApi}. */
export interface FakeCnbApiOptions {
  /** Recorded JSON keyed by method name or canonical route. Paginated methods accept a bare array as one page. */
  readonly routes?: Readonly<Record<string, unknown>>
  /** Per-method handlers, which take precedence over `routes`. */
  readonly handlers?: Readonly<Partial<Record<keyof CnbApi, CnbHandler>>>
}

/** Thrown when a test reaches a route it did not record; the message lists what was recorded. */
export class UnrecordedCnbRouteError extends Error {
  readonly method: keyof CnbApi
  readonly route: string
  readonly recorded: readonly string[]

  constructor(method: keyof CnbApi, route: string, recorded: readonly string[]) {
    super(
      `FakeCnbApi: no recording for ${method} (${route}). Recorded keys: `
        + (recorded.length === 0 ? '(none)' : recorded.join(', ')),
    )
    this.name = 'UnrecordedCnbRouteError'
    this.method = method
    this.route = route
    this.recorded = recorded
  }
}

/** Wrap a recorded array as the one page a paginated method returns. */
export function cnbPage<T>(
  items: readonly T[],
  options: { readonly total?: number; readonly truncated?: boolean } = {},
): CnbPage<T> {
  return {
    items,
    page: 1,
    pageSize: Math.max(items.length, 1),
    total: options.total ?? items.length,
    truncated: options.truncated ?? false,
  }
}

/** A `ForgeFailure` value, for asserting a provider maps a transport failure faithfully. */
export function forgeFailure(code: ForgeFailure['code'], message: string): ForgeFailure {
  return { code, message }
}

/** Throw a `CnbApiError` from a fake handler, as the real transport would. */
export function raiseForgeFailure(code: ForgeFailure['code'], message: string, status?: number): never {
  throw new CnbApiError(code, message, status === undefined ? {} : { status })
}

/** A slug encoded the way `http.ts` encodes it, so route keys in fixtures read naturally. */
function slugPath(slug: CnbRepoSlug): string {
  return '/' + slug.split('/').filter((segment) => segment.length > 0).map(encodeURIComponent).join('/')
}

/** The fixture-driven fake. */
export class FakeCnbApi implements CnbApi {
  private readonly routes: Readonly<Record<string, unknown>>
  private readonly handlers: Readonly<Partial<Record<keyof CnbApi, CnbHandler>>>
  private readonly recordedCalls: CnbCall[] = []

  constructor(options: FakeCnbApiOptions = {}) {
    this.routes = options.routes ?? {}
    this.handlers = options.handlers ?? {}
  }

  /** Every call so far, oldest first. */
  get calls(): readonly CnbCall[] {
    return this.recordedCalls
  }

  /** Calls to one method name or one exact route. */
  callsTo(methodOrRoute: keyof CnbApi | string): readonly CnbCall[] {
    return this.recordedCalls.filter((call) => call.method === methodOrRoute || call.route === methodOrRoute)
  }

  /** Assert that a method or route ran at least once. */
  assertCalled(methodOrRoute: keyof CnbApi | string): this {
    const count = this.callsTo(methodOrRoute).length
    if (count === 0) {
      throw new Error(`FakeCnbApi: expected ${String(methodOrRoute)} to be called, and it was not`)
    }
    return this
  }

  /** Assert that a method or route never ran. */
  assertNotCalled(methodOrRoute: keyof CnbApi | string): this {
    const calls = this.callsTo(methodOrRoute)
    if (calls.length > 0) {
      throw new Error(
        `FakeCnbApi: expected ${String(methodOrRoute)} never to be called, and it ran ${calls.length} time(s): `
          + calls.map((call) => call.route).join(', '),
      )
    }
    return this
  }

  /** Read a recording or invoke a handler; both paths record the call first. */
  private async value<T>(
    method: keyof CnbApi,
    route: string,
    signal: AbortSignal,
    ...args: readonly unknown[]
  ): Promise<T> {
    this.recordedCalls.push({ method, route, args, signal })
    const handler = this.handlers[method]
    if (handler !== undefined) return await handler(signal, ...args) as T
    const recorded = this.routes[route] ?? this.routes[method]
    if (recorded === undefined) {
      throw new UnrecordedCnbRouteError(method, route, Object.keys(this.routes))
    }
    // Arrays are the natural recording for a paginated endpoint; wrap them as one full page.
    if (Array.isArray(recorded) && PAGINATED.has(method)) {
      return cnbPage(recorded) as T
    }
    return structuredClone(recorded) as T
  }

  async user(signal: AbortSignal): Promise<CnbUser> {
    return this.value('user', 'GET /user', signal)
  }

  async repository(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbRepository> {
    return this.value('repository', `GET ${slugPath(slug)}`, signal, slug)
  }

  async pullSettings(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbPullSettings> {
    return this.value('pullSettings', `GET ${slugPath(slug)}/-/settings/pull-request`, signal, slug)
  }

  async listPulls(
    slug: CnbRepoSlug,
    query: CnbPullListQuery & CnbPageQuery,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbPullSummary>> {
    return this.value('listPulls', `GET ${slugPath(slug)}/-/pulls`, signal, slug, query)
  }

  async pullsInBatch(
    slug: CnbRepoSlug,
    numbers: readonly number[],
    signal: AbortSignal,
  ): Promise<readonly CnbPullSummary[]> {
    return this.value('pullsInBatch', `GET ${slugPath(slug)}/-/pull-in-batch`, signal, slug, numbers)
  }

  async pull(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<CnbPull> {
    return this.value('pull', `GET ${slugPath(slug)}/-/pulls/${number}`, signal, slug, number)
  }

  async pullFiles(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<readonly CnbPullFile[]> {
    return this.value('pullFiles', `GET ${slugPath(slug)}/-/pulls/${number}/files`, signal, slug, number)
  }

  async pullCommits(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbCommit>> {
    return this.value('pullCommits', `GET ${slugPath(slug)}/-/pulls/${number}/commits`, signal, slug, number, query)
  }

  async compare(slug: CnbRepoSlug, base: string, head: string, signal: AbortSignal): Promise<CnbCompare> {
    return this.value(
      'compare',
      `GET ${slugPath(slug)}/-/git/compare/${base}...${head}`,
      signal,
      slug,
      base,
      head,
    )
  }

  async pullCommitStatuses(
    slug: CnbRepoSlug,
    number: number,
    signal: AbortSignal,
  ): Promise<CnbPullCommitStatuses> {
    return this.value(
      'pullCommitStatuses',
      `GET ${slugPath(slug)}/-/pulls/${number}/commit-statuses`,
      signal,
      slug,
      number,
    )
  }

  async commitStatuses(
    slug: CnbRepoSlug,
    commitish: string,
    signal: AbortSignal,
  ): Promise<readonly CnbCommitStatus[]> {
    return this.value(
      'commitStatuses',
      `GET ${slugPath(slug)}/-/git/commit-statuses/${commitish}`,
      signal,
      slug,
      commitish,
    )
  }

  async contents(slug: CnbRepoSlug, path: string, ref: string, signal: AbortSignal): Promise<CnbFileContent> {
    return this.value('contents', `GET ${slugPath(slug)}/-/git/contents/${path}?ref=${ref}`, signal, slug, path, ref)
  }

  async conversationComments(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbConversationComment>> {
    return this.value(
      'conversationComments',
      `GET ${slugPath(slug)}/-/pulls/${number}/comments`,
      signal,
      slug,
      number,
      query,
    )
  }

  async createConversationComment(
    slug: CnbRepoSlug,
    number: number,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbConversationComment> {
    return this.value(
      'createConversationComment',
      `POST ${slugPath(slug)}/-/pulls/${number}/comments`,
      signal,
      slug,
      number,
      body,
    )
  }

  async reviews(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbReview>> {
    return this.value('reviews', `GET ${slugPath(slug)}/-/pulls/${number}/reviews`, signal, slug, number, query)
  }

  async submitReview(
    slug: CnbRepoSlug,
    number: number,
    submission: CnbReviewSubmission,
    signal: AbortSignal,
  ): Promise<CnbReview> {
    return this.value(
      'submitReview',
      `POST ${slugPath(slug)}/-/pulls/${number}/reviews`,
      signal,
      slug,
      number,
      submission,
    )
  }

  async reviewComments(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbReviewComment>> {
    return this.value(
      'reviewComments',
      `GET ${slugPath(slug)}/-/pulls/${number}/reviews/${reviewId}/comments`,
      signal,
      slug,
      number,
      reviewId,
      query,
    )
  }

  async replyToReviewComment(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    body: string,
    replyToCommentId: string,
    signal: AbortSignal,
  ): Promise<CnbReviewComment> {
    return this.value(
      'replyToReviewComment',
      `POST ${slugPath(slug)}/-/pulls/${number}/reviews/${reviewId}/replies`,
      signal,
      slug,
      number,
      reviewId,
      body,
      replyToCommentId,
    )
  }

  async editReviewComment(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    commentId: string,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbReviewComment> {
    return this.value(
      'editReviewComment',
      `PATCH ${slugPath(slug)}/-/pulls/${number}/reviews/${reviewId}/comments/${commentId}`,
      signal,
      slug,
      number,
      reviewId,
      commentId,
      body,
    )
  }

  async editReviewBody(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbReview> {
    return this.value(
      'editReviewBody',
      `PATCH ${slugPath(slug)}/-/pulls/${number}/reviews/${reviewId}`,
      signal,
      slug,
      number,
      reviewId,
      body,
    )
  }

  async mergePull(
    slug: CnbRepoSlug,
    number: number,
    request: CnbMergeRequest,
    signal: AbortSignal,
  ): Promise<CnbMergeResult> {
    return this.value(
      'mergePull',
      `PUT ${slugPath(slug)}/-/pulls/${number}/merge`,
      signal,
      slug,
      number,
      request,
    )
  }

  async patchPull(
    slug: CnbRepoSlug,
    number: number,
    patch: CnbPullPatch,
    signal: AbortSignal,
  ): Promise<CnbPull> {
    return this.value('patchPull', `PATCH ${slugPath(slug)}/-/pulls/${number}`, signal, slug, number, patch)
  }

  async addReviewers(
    slug: CnbRepoSlug,
    number: number,
    reviewers: readonly string[],
    signal: AbortSignal,
  ): Promise<CnbPull> {
    return this.value(
      'addReviewers',
      `POST ${slugPath(slug)}/-/pulls/${number}/reviewers`,
      signal,
      slug,
      number,
      reviewers,
    )
  }

  async removeReviewers(
    slug: CnbRepoSlug,
    number: number,
    reviewers: readonly string[],
    signal: AbortSignal,
  ): Promise<CnbPull> {
    return this.value(
      'removeReviewers',
      `DELETE ${slugPath(slug)}/-/pulls/${number}/reviewers`,
      signal,
      slug,
      number,
      reviewers,
    )
  }

  async listMembers(
    slug: CnbRepoSlug,
    query: CnbMemberQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbMember>> {
    return this.value('listMembers', `GET ${slugPath(slug)}/-/members`, signal, slug, query)
  }

  async accessLevel(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbAccessLevel> {
    return this.value('accessLevel', `GET ${slugPath(slug)}/-/members/access-level`, signal, slug)
  }

  async memberAccessLevel(
    slug: CnbRepoSlug,
    username: string,
    signal: AbortSignal,
  ): Promise<readonly CnbMemberAccessLevel[]> {
    return this.value(
      'memberAccessLevel',
      `GET ${slugPath(slug)}/-/members/${username}/access-level`,
      signal,
      slug,
      username,
    )
  }

  async gitHead(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbGitHead> {
    return this.value('gitHead', `GET ${slugPath(slug)}/-/git/head`, signal, slug)
  }

  async branches(
    slug: CnbRepoSlug,
    query: CnbBranchQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbBranch>> {
    return this.value('branches', `GET ${slugPath(slug)}/-/git/branches`, signal, slug, query)
  }
}

/** Methods whose port return is a `CnbPage`, so a bare array recording is wrapped. */
const PAGINATED: ReadonlySet<keyof CnbApi> = new Set([
  'listPulls',
  'pullCommits',
  'conversationComments',
  'reviews',
  'reviewComments',
  'listMembers',
  'branches',
])
