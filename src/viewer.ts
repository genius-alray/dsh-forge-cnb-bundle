/**
 * The viewer lists of the CNB provider: the signed-in user's merge requests, read across the repositories
 * the user watches.
 *
 * CNB answers no cross-repository merge request list and no "review requested from me" query, so the
 * capability is narrower than GitHub's or GitLab's, and this module says so instead of approximating:
 *
 * - `viewer` exists only when the configuration names at least one watched repository. With none, the
 *   provider declares no viewer, no `listForViewer`, and no `countForViewer`, so the panel shows its
 *   "not configured" state rather than an empty list.
 * - `filters` holds only `authored` and `involved`. `review-requested` cannot be read across repositories
 *   (CNB has no such endpoint), so it is left out of the set and the panel removes that section.
 * - The lists fan out over the watched repositories, one `GET /{repo}/-/pulls` per repository per filter,
 *   and are merged client-side. CNB accepts only `authors=<login>` and `reviewers=<login>`; there is no
 *   `me` alias, so the viewer login is resolved once per read from `GET /user`.
 * - `involved` therefore means "reviewer" here: CNB has no assignee/commenter/mention filter, and this
 *   module never claims a broader list than the one it actually read.
 * - One failing repository never fails the whole read. The items of the reachable repositories are
 *   returned, the failure is logged, and the reader keeps the bounded diagnostic its provider exposes to
 *   the settings page's status channel. When every repository fails, the failure itself is returned.
 *   Nothing is fabricated for a repository that failed.
 * - Cancellation is the caller's: an aborted read rethrows instead of reporting a repository failure.
 */

import type {
  ChangeRequestRef,
  ChangeRequestSummary,
  ChangeRequestState,
  ForgeCommentAuthor,
  ForgeFailure,
  ForgeRepository,
  ForgeViewerCapability,
  ForgeViewerFilter,
  ForgeViewerList,
  ForgeViewerOrder,
  ForgeViewerQuery,
  ReviewDecision,
} from '@deepseek-ai/dsh-experimental-forge'

import { asForgeFailure } from './api/failure.js'
import type { CnbApi } from './api/port.js'
import type { CnbPullSummary } from './api/types.js'
import { branchName, changeRequestUrl, repositorySlug } from './identity.js'

/** The lists this provider offers: `review-requested` cannot be read across repositories. */
const VIEWER_FILTERS: ReadonlySet<ForgeViewerFilter> = new Set(['authored', 'involved'])

/** The filter CNB's `authors` query parameter answers, and the one its `reviewers` parameter answers. */
const AUTHORED: ForgeViewerFilter = 'authored'

/** Order mapping: the contract's order to CNB's `order_by` values. CNB has no ascending `updated`. */
const ORDER_BY: Readonly<Record<ForgeViewerOrder, 'created_at' | '-created_at' | '-updated_at'>> = {
  updated: '-updated_at',
  newest: '-created_at',
  oldest: 'created_at',
}

/** Most raw items one repository is scanned when CNB's state cannot express the query's state. */
const FILTER_SCAN_MULTIPLIER = 10

/** Ceiling of that scan, so one read never pages a repository without bound. */
const MAX_FILTER_SCAN_ITEMS = 500

/** One CNB page. `maxViewerItems` is validated at 100 or less, so one page also bounds an exact list read. */
const CNB_PAGE_SIZE = 100

/** Pages of the open-request scan `findByHead` may read; CNB has no head-branch filter. */
const HEAD_SCAN_PAGES = 3

/** The item cap of that scan: three full CNB pages. */
const HEAD_SCAN_ITEMS = HEAD_SCAN_PAGES * CNB_PAGE_SIZE

/**
 * The failure one viewer read could not avoid: which repositories failed, and why.
 *
 * The contract has no per-repository field on `ForgeViewerList`, so a partial read cannot carry this
 * information itself. It is kept per provider build, bounded to the most recent read and to the queries
 * that actually failed, and the provider exposes it to the settings page's status channel.
 */
export interface ViewerReadFailure {
  /** The host the read ran on. */
  readonly host: string
  /** One entry per (repository, list) query that failed, in configured and filter order. */
  readonly failed: readonly {
    readonly repository: string
    readonly filter: ForgeViewerFilter
    readonly failure: ForgeFailure
  }[]
  /** Epoch milliseconds of the read. */
  readonly at: number
}

/** Inputs the viewer reader needs from the provider; `index.ts` supplies the token path readiness uses. */
export interface ViewerReaderOptions {
  /** Lowercase hosts the provider serves. */
  readonly hosts: readonly string[]
  /** Watched repository slugs, in configured order. Empty declares no viewer capability at all. */
  readonly watchRepos: readonly string[]
  /** Most merge requests one list read returns, from configuration. */
  readonly maxViewerItems: number
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
  /** Where a partial read's failure is reported; `index.ts` passes the plugin logger. */
  readonly log: (message: string) => void
}

/** The viewer members one provider build declares. */
export interface ViewerReader {
  /** The capability, or undefined when no repository is watched. */
  readonly capability: ForgeViewerCapability | undefined
  /** Read one viewer list. Only present when {@link ViewerReader.capability} is. */
  readonly listForViewer: ((query: ForgeViewerQuery, signal: AbortSignal) => Promise<ForgeViewerList | ForgeFailure>) | undefined
  /** Count the open lists. Only present when {@link ViewerReader.capability} is. */
  readonly countForViewer: ((host: string, signal: AbortSignal) => Promise<ReadonlyMap<ForgeViewerFilter, number> | ForgeFailure>) | undefined
  /** The most recent partial read's failure, if the last read left one; never shared between providers. */
  readonly lastFailure: () => ViewerReadFailure | undefined
}

/** A message for an unsupported query: the registry rejects these before they reach a provider. */
function unsupported(message: string): ForgeFailure {
  return { code: 'unsupported', message }
}

/** Abort-shaped failures are the caller's cancellation, never a `ForgeFailure` the caller should see. */
function rethrowIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('forge-cnb: the read was cancelled')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A repository slug split back into the contract's owner path and name. */
function repositoryOf(host: string, slug: string): ChangeRequestRef['repository'] {
  const segments = slug.split('/').filter((segment) => segment.length > 0)
  const name = segments.pop() ?? slug
  return { forge: 'cnb', host, owner: segments.join('/'), name }
}

/** The slug a list item says it belongs to, falling back to the repository that was read. */
function itemSlug(pull: CnbPullSummary, readSlug: string): string {
  const path = pull.repo?.path?.trim()
  return path === undefined || path.length === 0 ? readSlug : path
}

/** A CNB account as the contract's comment author; `avatar` is empty when CNB reports none. */
function authorOf(pull: CnbPullSummary): ForgeCommentAuthor | null {
  const login = pull.author?.username?.trim()
  if (login === undefined || login.length === 0) return null
  const avatar = pull.author?.avatar?.trim()
  return {
    login,
    avatarUrl: avatar === undefined || avatar.length === 0 ? null : avatar,
    bot: pull.author?.is_npc === true,
  }
}

/** A list item's state: CNB reports merged as closed with `is_merged`, and the query names what was read. */
function stateOf(pull: CnbPullSummary): ChangeRequestState {
  if (pull.is_merged === true) return 'merged'
  return pull.state === 'closed' ? 'closed' : 'open'
}

/**
 * Aggregate review outcome from the reviewers a list item carries.
 *
 * List items do not always carry `reviewers` (the recorded `state=all` page has none), so this is
 * best-effort: an item without reviewers reports `none`, and the snapshot read stays authoritative.
 */
function reviewDecisionOf(pull: CnbPullSummary): ReviewDecision {
  const states = (pull.reviewers ?? [])
    .map((reviewer) => reviewer.review_state?.trim().toLowerCase() ?? '')
  if (states.includes('changes_requested')) return 'changes-requested'
  if (states.includes('approved')) return 'approved'
  if (states.includes('pending')) return 'review-required'
  return 'none'
}

/** Map one CNB list item to the contract's summary; `query.state` is the state the list was read for. */
function summaryOf(host: string, readSlug: string, state: ChangeRequestState, pull: CnbPullSummary): ChangeRequestSummary | undefined {
  const number = Number(pull.number)
  if (!Number.isSafeInteger(number) || number <= 0) return undefined
  const ref: ChangeRequestRef = {
    repository: repositoryOf(host, itemSlug(pull, readSlug)),
    number,
  }
  return {
    ref,
    state,
    url: changeRequestUrl(ref),
    title: pull.title,
    draft: pull.is_wip === true,
    author: authorOf(pull),
    headSha: pull.head.sha,
    // CNB's list endpoints report no commit statuses; the snapshot read is where checks live.
    checksRollup: 'none',
    reviewDecision: reviewDecisionOf(pull),
    // A list page carries no review of the viewer and no review request; only a snapshot does.
    viewerReview: null,
    viewerRequest: null,
    updatedAt: pull.updated_at ?? pull.created_at ?? '',
    createdAt: pull.created_at ?? '',
  }
}

/** The epoch milliseconds of a CNB timestamp, or 0 when CNB reports none. */
function timeOf(value: string | undefined): number {
  if (value === undefined) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Sort the merged items in the query's order, ties broken by repository then number for determinism. */
function sortItems(items: ChangeRequestSummary[], order: ForgeViewerOrder): void {
  const time = (item: ChangeRequestSummary): number => (
    order === 'updated' ? timeOf(item.updatedAt) : timeOf(item.createdAt)
  )
  items.sort((left, right) => {
    const difference = time(right) - time(left)
    if (difference !== 0) return order === 'oldest' ? -difference : difference
    const leftSlug = repositorySlug(left.ref.repository)
    const rightSlug = repositorySlug(right.ref.repository)
    if (leftSlug !== rightSlug) return leftSlug < rightSlug ? -1 : 1
    return left.ref.number - right.ref.number
  })
}

/**
 * Read the viewer lists of one provider build.
 *
 * @param options token path, watched repositories, and the read bound.
 * @returns the capability (undefined when nothing is watched) and the two members that pair with it.
 */
export function createViewerReader(options: ViewerReaderOptions): ViewerReader {
  const watched = [...new Set(options.watchRepos.map((slug) => slug.trim()).filter((slug) => slug.length > 0))]
  if (watched.length === 0) {
    return { capability: undefined, listForViewer: undefined, countForViewer: undefined, lastFailure: () => undefined }
  }
  const hosts = [...new Set(options.hosts.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0))]
  // Per build, not module-global: replacing the provider with a new `watchRepos` must not inherit a stale
  // diagnostic from the provider it replaced.
  let lastFailure: ViewerReadFailure | undefined
  const capability: ForgeViewerCapability = {
    hosts,
    filters: new Set(VIEWER_FILTERS),
    maxItems: options.maxViewerItems,
  }

  /** The gate the registry also applies: a query outside the declared capability is `unsupported`. */
  function hostFailure(host: string): ForgeFailure | undefined {
    if (hosts.includes(host)) return undefined
    return unsupported(`forge-cnb serves ${hosts.join(', ') || 'no host'}, not ${JSON.stringify(host)}`)
  }

  /**
   * Validate the read bound.
   *
   * A `limit` above `maxItems` throws instead of being clamped: silently returning fewer items than asked
   * would let the panel believe the list was empty past the point it was cut, while the contract obliges
   * the caller to keep the limit within `maxItems` (the registry does). Both shipped precedents throw here.
   */
  function checkLimit(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > capability.maxItems) {
      throw new Error(`forge-cnb: viewer list limit must be a positive integer no greater than ${capability.maxItems}`)
    }
  }

  /**
   * The CNB query one list read of one repository spends, and how many raw items it may scan.
   *
   * An `open` list is exact server-side, so one page of `limit` items is enough for the merged top list.
   * `merged` and `closed` cannot be asked for: CNB reports both as `closed`, so the read scans a bounded
   * multiple of the requested limit and filters client-side. The scan is a best-effort bound, not a
   * guarantee that `limit` matching items exist; when it runs out the list may hold fewer items than
   * `limit` even though the host has more.
   */
  function readBound(query: ForgeViewerQuery): { readonly pageSize: number; readonly maxItems: number } {
    if (query.state === 'open') {
      return { pageSize: Math.min(query.limit, CNB_PAGE_SIZE), maxItems: query.limit }
    }
    const scan = Math.min(Math.max(query.limit, query.limit * FILTER_SCAN_MULTIPLIER), MAX_FILTER_SCAN_ITEMS)
    return { pageSize: CNB_PAGE_SIZE, maxItems: scan }
  }

  /** The CNB state and login filter of one list read. */
  function filtersOf(query: ForgeViewerQuery, login: string): {
    readonly state: 'open' | 'closed'
    readonly authors?: string
    readonly reviewers?: string
  } {
    // `merged` is not a valid CNB list filter (it is a 400); a merged request is `closed` with `is_merged`.
    const state = query.state === 'open' ? 'open' : 'closed'
    if (query.filter === AUTHORED) return { state, authors: login }
    // `involved` maps to CNB's reviewer filter only (no assignee/commenter/mention filter exists). A query
    // that also names an author sends both parameters; CNB applies them together, which is the narrowing
    // the query asked for.
    return query.author === null ? { state, reviewers: login } : { state, reviewers: login, authors: query.author }
  }

  /** Whether one list item belongs in the query's state; `closed` leaves the merged ones out. */
  function inState(pull: CnbPullSummary, state: ChangeRequestState): boolean {
    return state === 'open' ? pull.state === 'open' : stateOf(pull) === state
  }

  /**
   * Keep a partial read's failures observable.
   *
   * `ForgeViewerList` has no field for a repository-level failure, so a partial read cannot carry it in
   * the result. The reader keeps the most recent partial failure for the provider's status channel and
   * logs it here; it never reports a failed repository as an empty one.
   */
  function reportPartial(
    host: string,
    failed: readonly { readonly repository: string; readonly filter: ForgeViewerFilter; readonly failure: ForgeFailure }[],
  ): void {
    lastFailure = { host, failed: [...failed], at: Date.now() }
    for (const entry of failed) {
      options.log(
        `forge-cnb: viewer list ${entry.filter} on ${host} could not read ${entry.repository}: `
          + `${entry.failure.code}: ${entry.failure.message}`,
      )
    }
  }

  /** Separate a resolved transport and login from the failure that prevented them. */
  function isFailure(value: { readonly api: CnbApi; readonly login: string } | ForgeFailure): value is ForgeFailure {
    return typeof (value as ForgeFailure).code === 'string'
  }

  /**
   * Resolve the token and the viewer login that every read of one host needs.
   *
   * The contract requires the login (`ForgeViewerList.viewer` is a non-null string) and CNB has no `me`
   * alias, so `GET /user` is spent once per read and reused for every repository.
   */
  async function session(
    host: string,
    signal: AbortSignal,
  ): Promise<{ readonly api: CnbApi; readonly login: string } | ForgeFailure> {
    const token = await options.resolveToken(host)
    if (token === undefined || token.trim().length === 0) {
      return {
        code: 'unauthenticated',
        message: `forge-cnb: no token is configured for ${host}; cannot read the viewer lists`,
      }
    }
    const api = options.apiForToken(token)
    let login: string
    try {
      login = (await api.user(signal)).username?.trim() ?? ''
    } catch (error) {
      rethrowIfAborted(signal)
      return asForgeFailure(error)
    }
    if (login.length === 0) {
      return { code: 'unavailable', message: 'CNB /user reported no username, so the viewer cannot be identified' }
    }
    return { api, login }
  }

  /** Read one repository's list, map its items, and report the host's own total for the filtered set. */
  async function readRepository(
    api: CnbApi,
    host: string,
    slug: string,
    login: string,
    query: ForgeViewerQuery,
    signal: AbortSignal,
  ): Promise<{ readonly items: ChangeRequestSummary[]; readonly total: number }> {
    const bound = readBound(query)
    const page = await api.listPulls(
      slug,
      { ...filtersOf(query, login), orderBy: ORDER_BY[query.order], ...bound },
      signal,
    )
    const items: ChangeRequestSummary[] = []
    for (const pull of page.items) {
      if (!inState(pull, query.state)) continue
      const summary = summaryOf(host, slug, query.state, pull)
      if (summary !== undefined) items.push(summary)
    }
    // `x-cnb-total` counts the whole filtered set; a missing header can only claim what came back.
    return { items, total: page.total ?? page.items.length }
  }

  async function listForViewer(query: ForgeViewerQuery, signal: AbortSignal): Promise<ForgeViewerList | ForgeFailure> {
    const refusedHost = hostFailure(query.host)
    if (refusedHost !== undefined) return refusedHost
    if (!VIEWER_FILTERS.has(query.filter)) {
      return unsupported(`forge-cnb does not offer the ${JSON.stringify(query.filter)} viewer list`)
    }
    checkLimit(query.limit)
    // The diagnostic describes the most recent read; a new one starts with no inherited failure.
    lastFailure = undefined

    const host = query.host
    const opened = await session(host, signal)
    if (isFailure(opened)) return opened
    const { api, login } = opened

    // The authored list of another author than the viewer is empty, not the viewer's own list relabelled.
    if (query.filter === AUTHORED && query.author !== null && query.author.toLowerCase() !== login.toLowerCase()) {
      return { viewer: login, items: [], total: 0 }
    }

    const slugs = query.repository === null
      ? watched
      : [repositorySlug({ forge: 'cnb', host, owner: query.repository.owner, name: query.repository.name })]
    const items: ChangeRequestSummary[] = []
    const seen = new Set<string>()
    let total = 0
    const failed: { readonly repository: string; readonly filter: ForgeViewerFilter; readonly failure: ForgeFailure }[] = []
    for (const slug of slugs) {
      let read: { readonly items: ChangeRequestSummary[]; readonly total: number }
      try {
        read = await readRepository(api, host, slug, login, query, signal)
      } catch (error) {
        // Cancellation is the caller's, not a repository failure.
        rethrowIfAborted(signal)
        failed.push({ repository: slug, filter: query.filter, failure: asForgeFailure(error) })
        continue
      }
      total += read.total
      for (const item of read.items) {
        const key = `${repositorySlug(item.ref.repository)}\u0000${item.ref.number}`
        if (seen.has(key)) continue
        seen.add(key)
        items.push(item)
      }
    }
    if (failed.length === slugs.length) {
      // Every repository failed: the whole read is that failure, and there is no partial list to qualify.
      return failed[0]?.failure ?? {
        code: 'unavailable',
        message: `forge-cnb: no repository could be read for the ${query.filter} list`,
      }
    }
    if (failed.length > 0) reportPartial(host, failed)
    sortItems(items, query.order)
    return { viewer: login, items: items.slice(0, query.limit), total }
  }

  async function countForViewer(host: string, signal: AbortSignal): Promise<ReadonlyMap<ForgeViewerFilter, number> | ForgeFailure> {
    const refusedHost = hostFailure(host)
    if (refusedHost !== undefined) return refusedHost
    lastFailure = undefined
    const opened = await session(host, signal)
    if (isFailure(opened)) return opened
    const { api, login } = opened

    const counts = new Map<ForgeViewerFilter, number>([['authored', 0], ['involved', 0]])
    const failed: { readonly repository: string; readonly filter: ForgeViewerFilter; readonly failure: ForgeFailure }[] = []
    const queries = watched.length * VIEWER_FILTERS.size
    for (const slug of watched) {
      for (const filter of VIEWER_FILTERS) {
        // Only the host total is needed, so one item is requested: the same open query the list spends,
        // with the smallest page that still carries `x-cnb-total`.
        const probe: ForgeViewerQuery = {
          host,
          filter,
          repository: null,
          limit: 1,
          state: 'open',
          order: 'updated',
          author: null,
        }
        try {
          const page = await api.listPulls(
            slug,
            { ...filtersOf(probe, login), orderBy: ORDER_BY.updated, pageSize: 1, maxItems: 1 },
            signal,
          )
          const total = page.total ?? page.items.length
          counts.set(filter, (counts.get(filter) ?? 0) + total)
        } catch (error) {
          rethrowIfAborted(signal)
          failed.push({ repository: slug, filter, failure: asForgeFailure(error) })
        }
      }
    }
    if (queries > 0 && failed.length === queries) {
      // Every query failed: the whole count is that failure.
      return failed[0]?.failure ?? { code: 'unavailable', message: 'forge-cnb: no repository could be counted' }
    }
    if (failed.length > 0) reportPartial(host, failed)
    return counts
  }

  return { capability, listForViewer, countForViewer, lastFailure: () => lastFailure }
}

/** Inputs `findByHead` needs; it exists whether or not any repository is watched. */
export interface HeadFinderOptions {
  /** Lowercase hosts the provider serves. */
  readonly hosts: readonly string[]
  /** Build the transport for a resolved token. */
  readonly apiForToken: (token: string) => CnbApi
  /** Resolve the token for one host, exactly as `readiness` does. */
  readonly resolveToken: (host: string) => Promise<string | undefined>
}

/** Find the open change requests whose head branch is a given branch. */
export type HeadFinder = (
  repository: ForgeRepository,
  branch: string,
  signal: AbortSignal,
) => Promise<readonly ChangeRequestRef[]>

/**
 * Build the `findByHead` member.
 *
 * CNB has no head-branch filter, so this reads `state=open` and compares the stripped `head.ref` itself.
 * The contract's rule is followed exactly: the repository's default branch never resolves to a merge
 * request (a change request whose head is the default branch cannot be its own), and a head that lives in
 * another repository (a fork) is skipped because it is not this repository's branch.
 *
 * The scan is bounded to three CNB pages: a repository with more open requests than that can hold a merge
 * request this read does not see. The contract has no way to report a truncated answer, so the bound is
 * documented here instead of being silently unbounded.
 *
 * `findByHead` has no failure result in the contract, so a missing token, an unserved host, or a genuine
 * transport failure is thrown rather than reported as "no merge request".
 */
export function createHeadFinder(options: HeadFinderOptions): HeadFinder {
  const served = new Set(
    options.hosts.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0),
  )

  return async (repository: ForgeRepository, branch: string, signal: AbortSignal): Promise<readonly ChangeRequestRef[]> => {
    const host = repository.host.trim().toLowerCase()
    if (!served.has(host)) {
      throw new Error(`forge-cnb does not serve ${repository.host}; add it to the provider's hosts setting`)
    }
    const slug = repositorySlug(repository)
    const token = await options.resolveToken(host)
    if (token === undefined || token.trim().length === 0) {
      throw new Error(`forge-cnb: no token is configured for ${host}; cannot look up ${slug}`)
    }
    const api = options.apiForToken(token)

    // A branch on the default branch is the repository itself, never one of its merge requests.
    const defaultBranch = await api.gitHead(slug, signal)
    if (defaultBranch.name === branch) return []

    const page = await api.listPulls(
      slug,
      { state: 'open', pageSize: CNB_PAGE_SIZE, maxItems: HEAD_SCAN_ITEMS },
      signal,
    )
    const matches: ChangeRequestRef[] = []
    const seen = new Set<number>()
    for (const pull of page.items) {
      if (branchName(pull.head.ref) !== branch) continue
      // "excluding forks": only a head in this repository can make this branch's merge request.
      const headPath = pull.head.repo?.path
      if (headPath !== undefined && headPath !== slug) continue
      const number = Number(pull.number)
      if (!Number.isSafeInteger(number) || number <= 0 || seen.has(number)) continue
      seen.add(number)
      matches.push({ repository, number })
    }
    return matches
  }
}
