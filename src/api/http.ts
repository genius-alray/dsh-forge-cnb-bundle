/**
 * The REST implementation of {@link CnbApi}.
 *
 * One class, every port method. The ticket that introduces the port deliberately implements the whole
 * surface now, so later tickets add provider-level mapping and never edit this file again.
 *
 * Transport rules, all verified against `https://api.cnb.cool`:
 *  - `Authorization: Bearer <token>` and `Accept: application/vnd.cnb.api+json`;
 *  - the base endpoint comes from configuration and defaults to `https://api.cnb.cool`;
 *  - every request composes the caller's signal with a per-request `fetchTimeoutMs` deadline;
 *  - `x-cnb-page` / `x-cnb-page-size` / `x-cnb-total` drive pagination, which stops as soon as the
 *    cursor stops advancing and reports truncation instead of looping;
 *  - a response over the size guard is `too-large`, and `contents` decodes base64 for the provider.
 */

import type { CnbErrorBody } from './types.js'
import {
  type CnbCommit,
  type CnbPage,
  type CnbPageQuery,
  type CnbPullListQuery,
} from './types.js'
import { CnbApiError, httpFailure, isAbortLike } from './failure.js'
import type { CnbApi, CnbRepoSlug } from './port.js'
import type {
  CnbAccessLevel,
  CnbBranch,
  CnbBranchQuery,
  CnbCompare,
  CnbContent,
  CnbConversationComment,
  CnbFileContent,
  CnbGitHead,
  CnbMember,
  CnbMemberAccessLevel,
  CnbMemberQuery,
  CnbMergeRequest,
  CnbMergeResult,
  CnbPull,
  CnbPullCommitStatuses,
  CnbPullFile,
  CnbPullPatch,
  CnbPullSettings,
  CnbPullSummary,
  CnbRepository,
  CnbReview,
  CnbReviewComment,
  CnbReviewSubmission,
  CnbUser,
} from './types.js'

/** The vendor media type CNB documents; plain JSON also works, this is the contract. */
export const CNB_ACCEPT = 'application/vnd.cnb.api+json'

/** Default base URL of the CNB OpenAPI. */
export const CNB_API_ENDPOINT = 'https://api.cnb.cool'

/** Default response-size guard: a body above this is refused as `too-large`, not buffered forever. */
export const CNB_MAX_RESPONSE_BYTES = 8 * 1024 * 1024

/** CNB clamps `page_size` to 100 and defaults to 10; the transport always asks for the clamp. */
export const CNB_MAX_PAGE_SIZE = 100

/** Options for {@link createHttpCnbApi}. */
export interface HttpCnbApiOptions {
  /** Base URL, with or without a trailing slash. */
  readonly endpoint?: string
  /** Token the client sends on every request. */
  readonly token: string
  /** Deadline for one request, composed with the caller's signal. Defaults to 30 000 ms. */
  readonly fetchTimeoutMs?: number
  /** Refuse a response body above this many bytes as `too-large`. Defaults to 8 MiB. */
  readonly maxResponseBytes?: number
  /** Injectable `fetch` for tests; defaults to the runtime's. */
  readonly fetch?: typeof fetch
}

/** A method used for the request; `GET` reads, every other verb is a write for failure classification. */
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

interface RequestOptions {
  readonly signal: AbortSignal
  readonly body?: unknown
  /** Write requests classify 403 as `failed` and keep the server's text. */
  readonly mode?: 'read' | 'write'
}

/** Encode a repository slug while keeping its `/` hierarchy. */
function repoPath(slug: CnbRepoSlug): string {
  return '/' + slug
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/** Encode a path or ref operand, preserving `/` so branch names like `feat/probe` stay routable. */
function pathOperand(value: string): string {
  return value
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function pageSizeOf(query: CnbPageQuery | undefined): number {
  const requested = query?.pageSize
  if (requested === undefined || !Number.isSafeInteger(requested) || requested <= 0) return CNB_MAX_PAGE_SIZE
  return Math.min(requested, CNB_MAX_PAGE_SIZE)
}

function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name)
  if (raw === null) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** One response body and the headers that describe it. */
interface Answer<T> {
  readonly data: T
  readonly headers: Headers
}

/** The REST client. */
export class HttpCnbApi implements CnbApi {
  private readonly endpoint: string
  private readonly token: string
  private readonly fetchTimeoutMs: number
  private readonly maxResponseBytes: number
  private readonly fetchImpl: typeof fetch

  constructor(options: HttpCnbApiOptions) {
    this.endpoint = (options.endpoint ?? CNB_API_ENDPOINT).replace(/\/+$/, '')
    this.token = options.token
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 30_000
    this.maxResponseBytes = options.maxResponseBytes ?? CNB_MAX_RESPONSE_BYTES
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * One HTTP request, with the timeout and size guard every port method shares.
   *
   * @throws CnbApiError when the host refuses, the body is too large, the deadline passes, or the network fails.
   */
  private async request<T>(method: Method, path: string, options: RequestOptions): Promise<Answer<T>> {
    const timeout = AbortSignal.timeout(this.fetchTimeoutMs)
    const operation = AbortSignal.any([options.signal, timeout])
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: CNB_ACCEPT,
    }
    if (options.body !== undefined) headers['content-type'] = 'application/json'

    let response: Response
    let text: string
    try {
      response = await this.fetchImpl(`${this.endpoint}${path}`, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: operation,
      })
      const declared = headerNumber(response.headers, 'content-length')
      if (declared !== null && declared > this.maxResponseBytes) {
        throw new CnbApiError('too-large', `CNB response is ${declared} bytes, above the ${this.maxResponseBytes}-byte guard`, {
          status: response.status,
        })
      }
      text = await response.text()
    } catch (error) {
      if (error instanceof CnbApiError) throw error
      // The caller's cancellation wins: the registry discards an aborted call, and its reason is the contract.
      if (options.signal.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new CnbApiError('unavailable', 'CNB request was cancelled')
      }
      if (timeout.aborted || isAbortLike(error)) {
        throw new CnbApiError('unavailable', `CNB request timed out after ${this.fetchTimeoutMs}ms`)
      }
      throw new CnbApiError('unavailable', `CNB request failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (byteLength(text) > this.maxResponseBytes) {
      throw new CnbApiError('too-large', `CNB response is above the ${this.maxResponseBytes}-byte guard`, {
        status: response.status,
      })
    }

    if (!response.ok) {
      let body: CnbErrorBody | undefined
      try {
        const parsed: unknown = text.length === 0 ? undefined : JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object') body = parsed as CnbErrorBody
      } catch {
        // A non-JSON error body still maps by status; the server text is the best message we have.
        body = { errmsg: text.trim() }
      }
      throw httpFailure(response.status, body, options.mode ?? 'read')
    }

    if (text.length === 0) return { data: undefined as T, headers: response.headers }
    let data: T
    try {
      data = JSON.parse(text) as T
    } catch {
      throw new CnbApiError('unavailable', `CNB returned a non-JSON body for ${method} ${path}`, {
        status: response.status,
      })
    }
    return { data, headers: response.headers }
  }

  /** Read every page of one list endpoint, stopping on a short page, the total, the item cap, or a stalled cursor. */
  private async paged<T>(
    path: string,
    filters: URLSearchParams,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<T>> {
    const pageSize = pageSizeOf(query)
    let page = query?.page !== undefined && Number.isSafeInteger(query.page) && query.page > 0 ? query.page : 1
    let lastPage = page - 1
    let total: number | null = null
    let stalled = false
    const items: T[] = []

    for (;;) {
      const params = new URLSearchParams(filters)
      params.set('page', String(page))
      params.set('page_size', String(pageSize))
      const { data, headers } = await this.request<readonly T[]>(
        'GET',
        `${path}?${params.toString()}`,
        { signal },
      )
      const pageItems = Array.isArray(data) ? data : []

      const headerPage = headerNumber(headers, 'x-cnb-page')
      const headerTotal = headerNumber(headers, 'x-cnb-total')
      if (headerTotal !== null) total = headerTotal
      const cursor = headerPage ?? page
      if (cursor <= lastPage) {
        // The host repeated a page; stop rather than loop, and say the result may be incomplete.
        stalled = true
        break
      }
      lastPage = cursor
      items.push(...pageItems)

      const maxItems = query?.maxItems
      if (maxItems !== undefined && maxItems >= 0 && items.length >= maxItems) {
        if (items.length > maxItems) items.length = maxItems
        break
      }
      if (pageItems.length === 0) break
      if (pageItems.length < pageSize) break
      if (total !== null && items.length >= total) break
      page = cursor + 1
    }

    const capped = query?.maxItems !== undefined && query.maxItems >= 0 && items.length >= query.maxItems
    const truncated = stalled || (total !== null ? total > items.length : capped)
    return { items, page: lastPage, pageSize, total, truncated }
  }

  /** `GET /user`. */
  async user(signal: AbortSignal): Promise<CnbUser> {
    return (await this.request<CnbUser>('GET', '/user', { signal })).data
  }

  /** `GET /{repo}`. */
  async repository(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbRepository> {
    return (await this.request<CnbRepository>('GET', repoPath(slug), { signal })).data
  }

  /** `GET /{repo}/-/settings/pull-request`. */
  async pullSettings(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbPullSettings> {
    return (await this.request<CnbPullSettings>('GET', `${repoPath(slug)}/-/settings/pull-request`, { signal })).data
  }

  /** `GET /{repo}/-/pulls`. */
  async listPulls(
    slug: CnbRepoSlug,
    query: CnbPullListQuery & CnbPageQuery,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbPullSummary>> {
    const filters = new URLSearchParams()
    if (query.state !== undefined) filters.set('state', query.state)
    if (query.authors !== undefined) filters.set('authors', query.authors)
    if (query.reviewers !== undefined) filters.set('reviewers', query.reviewers)
    if (query.assignees !== undefined) filters.set('assignees', query.assignees)
    if (query.labels !== undefined) filters.set('labels', query.labels)
    if (query.baseRef !== undefined) filters.set('base_ref', query.baseRef)
    if (query.orderBy !== undefined) filters.set('order_by', query.orderBy)
    return this.paged<CnbPullSummary>(`${repoPath(slug)}/-/pulls`, filters, query, signal)
  }

  /** `GET /{repo}/-/pull-in-batch?n=…`; missing numbers are simply absent from the answer. */
  async pullsInBatch(
    slug: CnbRepoSlug,
    numbers: readonly number[],
    signal: AbortSignal,
  ): Promise<readonly CnbPullSummary[]> {
    if (numbers.length === 0) return []
    const params = new URLSearchParams()
    for (const number of numbers) params.append('n', String(number))
    return (await this.request<readonly CnbPullSummary[]>(
      'GET',
      `${repoPath(slug)}/-/pull-in-batch?${params.toString()}`,
      { signal },
    )).data
  }

  /** `GET /{repo}/-/pulls/{number}`. */
  async pull(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<CnbPull> {
    return (await this.request<CnbPull>('GET', `${repoPath(slug)}/-/pulls/${number}`, { signal })).data
  }

  /** `GET /{repo}/-/pulls/{number}/files`. */
  async pullFiles(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<readonly CnbPullFile[]> {
    return (await this.request<readonly CnbPullFile[]>(
      'GET',
      `${repoPath(slug)}/-/pulls/${number}/files`,
      { signal },
    )).data
  }

  /** `GET /{repo}/-/pulls/{number}/commits`. */
  async pullCommits(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbCommit>> {
    return this.paged<CnbCommit>(`${repoPath(slug)}/-/pulls/${number}/commits`, new URLSearchParams(), query, signal)
  }

  /** `GET /{repo}/-/git/compare/{base}...{head}`. */
  async compare(slug: CnbRepoSlug, base: string, head: string, signal: AbortSignal): Promise<CnbCompare> {
    return (await this.request<CnbCompare>(
      'GET',
      `${repoPath(slug)}/-/git/compare/${pathOperand(base)}...${pathOperand(head)}`,
      { signal },
    )).data
  }

  /** `GET /{repo}/-/pulls/{number}/commit-statuses` (an object). */
  async pullCommitStatuses(
    slug: CnbRepoSlug,
    number: number,
    signal: AbortSignal,
  ): Promise<CnbPullCommitStatuses> {
    return (await this.request<CnbPullCommitStatuses>(
      'GET',
      `${repoPath(slug)}/-/pulls/${number}/commit-statuses`,
      { signal },
    )).data
  }

  /** `GET /{repo}/-/git/commit-statuses/{commitish}` (an array). */
  async commitStatuses(
    slug: CnbRepoSlug,
    commitish: string,
    signal: AbortSignal,
  ): Promise<readonly import('./types.js').CnbCommitStatus[]> {
    return (await this.request<readonly import('./types.js').CnbCommitStatus[]>(
      'GET',
      `${repoPath(slug)}/-/git/commit-statuses/${pathOperand(commitish)}`,
      { signal },
    )).data
  }

  /** `GET /{repo}/-/git/contents/{path}?ref={commit}`, base64-decoded, keeping CNB's entry type. */
  async contents(slug: CnbRepoSlug, path: string, ref: string, signal: AbortSignal): Promise<CnbFileContent> {
    const params = new URLSearchParams({ ref })
    const { data } = await this.request<CnbContent>(
      'GET',
      `${repoPath(slug)}/-/git/contents/${pathOperand(path)}?${params.toString()}`,
      { signal },
    )
    const text = data.encoding === 'base64'
      ? Buffer.from(data.content ?? '', 'base64').toString('utf8')
      : data.content ?? ''
    // `type` is CNB's word for the entry; the provider uses it to tell an empty blob from a directory.
    return { type: (data.type ?? '').trim().toLowerCase(), text }
  }

  /** `GET /{repo}/-/pulls/{number}/comments`. */
  async conversationComments(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbConversationComment>> {
    return this.paged<CnbConversationComment>(
      `${repoPath(slug)}/-/pulls/${number}/comments`,
      new URLSearchParams(),
      query,
      signal,
    )
  }

  /** `POST /{repo}/-/pulls/{number}/comments`. */
  async createConversationComment(
    slug: CnbRepoSlug,
    number: number,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbConversationComment> {
    return (await this.request<CnbConversationComment>(
      'POST',
      `${repoPath(slug)}/-/pulls/${number}/comments`,
      { signal, body: { body }, mode: 'write' },
    )).data
  }

  /** `GET /{repo}/-/pulls/{number}/reviews`. */
  async reviews(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbReview>> {
    return this.paged<CnbReview>(
      `${repoPath(slug)}/-/pulls/${number}/reviews`,
      new URLSearchParams(),
      query,
      signal,
    )
  }

  /** `POST /{repo}/-/pulls/{number}/reviews`. */
  async submitReview(
    slug: CnbRepoSlug,
    number: number,
    submission: CnbReviewSubmission,
    signal: AbortSignal,
  ): Promise<CnbReview> {
    return (await this.request<CnbReview>(
      'POST',
      `${repoPath(slug)}/-/pulls/${number}/reviews`,
      { signal, body: submission, mode: 'write' },
    )).data
  }

  /** `GET /{repo}/-/pulls/{number}/reviews/{reviewId}/comments`. */
  async reviewComments(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbReviewComment>> {
    return this.paged<CnbReviewComment>(
      `${repoPath(slug)}/-/pulls/${number}/reviews/${pathOperand(reviewId)}/comments`,
      new URLSearchParams(),
      query,
      signal,
    )
  }

  /** `POST /{repo}/-/pulls/{number}/reviews/{reviewId}/replies`. */
  async replyToReviewComment(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    body: string,
    replyToCommentId: string,
    signal: AbortSignal,
  ): Promise<CnbReviewComment> {
    return (await this.request<CnbReviewComment>(
      'POST',
      `${repoPath(slug)}/-/pulls/${number}/reviews/${pathOperand(reviewId)}/replies`,
      { signal, body: { body, reply_to_comment_id: replyToCommentId }, mode: 'write' },
    )).data
  }

  /** `PATCH /{repo}/-/pulls/{number}/reviews/{reviewId}/comments/{commentId}`. */
  async editReviewComment(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    commentId: string,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbReviewComment> {
    return (await this.request<CnbReviewComment>(
      'PATCH',
      `${repoPath(slug)}/-/pulls/${number}/reviews/${pathOperand(reviewId)}/comments/${pathOperand(commentId)}`,
      { signal, body: { body }, mode: 'write' },
    )).data
  }

  /** `PATCH /{repo}/-/pulls/{number}/reviews/{reviewId}`: edit the review's body. */
  async editReviewBody(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbReview> {
    return (await this.request<CnbReview>(
      'PATCH',
      `${repoPath(slug)}/-/pulls/${number}/reviews/${pathOperand(reviewId)}`,
      { signal, body: { body }, mode: 'write' },
    )).data
  }

  /** `PUT /{repo}/-/pulls/{number}/merge`. */
  async mergePull(
    slug: CnbRepoSlug,
    number: number,
    request: CnbMergeRequest,
    signal: AbortSignal,
  ): Promise<CnbMergeResult> {
    return (await this.request<CnbMergeResult>(
      'PUT',
      `${repoPath(slug)}/-/pulls/${number}/merge`,
      { signal, body: request, mode: 'write' },
    )).data
  }

  /** `PATCH /{repo}/-/pulls/{number}`. */
  async patchPull(
    slug: CnbRepoSlug,
    number: number,
    patch: CnbPullPatch,
    signal: AbortSignal,
  ): Promise<CnbPull> {
    return (await this.request<CnbPull>(
      'PATCH',
      `${repoPath(slug)}/-/pulls/${number}`,
      { signal, body: patch, mode: 'write' },
    )).data
  }

  /** `POST /{repo}/-/pulls/{number}/reviewers`. */
  async addReviewers(
    slug: CnbRepoSlug,
    number: number,
    reviewers: readonly string[],
    signal: AbortSignal,
  ): Promise<CnbPull> {
    return (await this.request<CnbPull>(
      'POST',
      `${repoPath(slug)}/-/pulls/${number}/reviewers`,
      { signal, body: { reviewers }, mode: 'write' },
    )).data
  }

  /** `DELETE /{repo}/-/pulls/{number}/reviewers`. */
  async removeReviewers(
    slug: CnbRepoSlug,
    number: number,
    reviewers: readonly string[],
    signal: AbortSignal,
  ): Promise<CnbPull> {
    return (await this.request<CnbPull>(
      'DELETE',
      `${repoPath(slug)}/-/pulls/${number}/reviewers`,
      { signal, body: { reviewers }, mode: 'write' },
    )).data
  }

  /** `GET /{repo}/-/members`. */
  async listMembers(
    slug: CnbRepoSlug,
    query: CnbMemberQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbMember>> {
    const filters = new URLSearchParams()
    if (query?.search !== undefined) filters.set('search', query.search)
    if (query?.role !== undefined) filters.set('role', query.role)
    return this.paged<CnbMember>(`${repoPath(slug)}/-/members`, filters, query, signal)
  }

  /** `GET /{repo}/-/members/access-level`. */
  async accessLevel(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbAccessLevel> {
    return (await this.request<CnbAccessLevel>('GET', `${repoPath(slug)}/-/members/access-level`, { signal })).data
  }

  /** `GET /{repo}/-/members/{username}/access-level` (an array). */
  async memberAccessLevel(
    slug: CnbRepoSlug,
    username: string,
    signal: AbortSignal,
  ): Promise<readonly CnbMemberAccessLevel[]> {
    return (await this.request<readonly CnbMemberAccessLevel[]>(
      'GET',
      `${repoPath(slug)}/-/members/${pathOperand(username)}/access-level`,
      { signal },
    )).data
  }

  /** `GET /{repo}/-/git/head`. */
  async gitHead(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbGitHead> {
    return (await this.request<CnbGitHead>('GET', `${repoPath(slug)}/-/git/head`, { signal })).data
  }

  /** `GET /{repo}/-/git/branches`. */
  async branches(
    slug: CnbRepoSlug,
    query: CnbBranchQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbBranch>> {
    const filters = new URLSearchParams()
    if (query?.search !== undefined) filters.set('search', query.search)
    return this.paged<CnbBranch>(`${repoPath(slug)}/-/git/branches`, filters, query, signal)
  }
}

/**
 * Build the REST transport.
 *
 * @param options endpoint, token, deadline, size guard, and an optional `fetch`.
 * @returns a client implementing every {@link CnbApi} method.
 */
export function createHttpCnbApi(options: HttpCnbApiOptions): CnbApi {
  return new HttpCnbApi(options)
}
