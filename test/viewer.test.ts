import { describe, expect, it } from 'vitest'
import type {
  ForgeFailure,
  ForgeProvider,
  ForgeViewerFilter,
  ForgeViewerList,
  ForgeViewerQuery,
} from '@deepseek-ai/dsh-experimental-forge'

import type { CnbApi } from '../src/api/port.js'
import { CnbApiError } from '../src/api/failure.ts'
import type { CnbPullSummary } from '../src/api/types.ts'
import { createProvider, type CnbProvider } from '../src/provider.ts'
import { apply, Config } from '../src/index.ts'
import { FakeCnbApi, cnbPage, raiseForgeFailure } from './support/fake-cnb-api.ts'

import userFixture from './fixtures/user.json' with { type: 'json' }
import repositoryFixture from './fixtures/repository.json' with { type: 'json' }
import openAuthoredFixture from './fixtures/pulls-list-open-authors-alray.json' with { type: 'json' }
import gitHeadFixture from './fixtures/git-head.json' with { type: 'json' }

const signal = () => new AbortController().signal

const HOST = 'cnb.cool'
const SLUG = 'alray-lab/dsh-lab'

interface ProviderOptions {
  readonly watchRepos?: readonly string[]
  readonly maxViewerItems?: number
  readonly api?: CnbApi
  readonly log?: (message: string) => void
}

/** Build the provider the way `apply` does, with the ticket 08 configuration. */
function providerWith(options: ProviderOptions = {}): CnbProvider {
  return createProvider({
    hosts: [HOST],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: 'https://api.cnb.cool',
    fetchTimeoutMs: 1_000,
    watchRepos: options.watchRepos ?? [],
    ...(options.maxViewerItems === undefined ? {} : { maxViewerItems: options.maxViewerItems }),
    ...(options.log === undefined ? {} : { log: options.log }),
    resolveToken: async () => 'token',
    createApi: () => options.api ?? new FakeCnbApi(),
  })
}

/** A query with the defaults a panel read would use. */
function query(overrides: Partial<ForgeViewerQuery> = {}): ForgeViewerQuery {
  return {
    host: HOST,
    filter: 'authored',
    repository: null,
    limit: 20,
    state: 'open',
    order: 'updated',
    author: null,
    ...overrides,
  }
}

function isFailure(value: ForgeViewerList | ForgeFailure): value is ForgeFailure {
  return typeof (value as ForgeFailure).code === 'string'
}

/** One synthetic list item, for the states and orders the recorded fixtures do not cover. */
function syntheticPull(
  number: string,
  options: {
    readonly slug?: string
    readonly createdAt?: string
    readonly updatedAt?: string
    readonly state?: 'open' | 'closed'
    readonly merged?: boolean
    readonly reviewers?: readonly { username: string; review_state?: string }[]
  } = {},
): CnbPullSummary {
  const slug = options.slug ?? SLUG
  const branch = { repo: { path: slug } }
  return {
    number,
    state: options.state ?? 'open',
    title: `pull ${number}`,
    author: { username: 'alray', is_npc: false },
    reviewers: options.reviewers ?? [],
    created_at: options.createdAt ?? '2026-01-01T00:00:00Z',
    updated_at: options.updatedAt ?? '2026-01-01T00:00:00Z',
    is_merged: options.merged ?? false,
    base: { ref: 'refs/heads/main', sha: 'b'.repeat(40), ...branch },
    head: { ref: `refs/heads/feat/${number}`, sha: 'a'.repeat(40), ...branch },
    repo: { path: slug },
  }
}

describe('viewer declaration', () => {
  it('declares no viewer list at all when no repository is watched', () => {
    const provider = providerWith()

    // Not an empty list: the panel checks for the capability and shows its "not configured" state instead.
    expect(provider.viewer).toBeUndefined()
    expect(provider.listForViewer).toBeUndefined()
    expect(provider.countForViewer).toBeUndefined()
  })

  it('declares the authored and involved lists, and never review-requested, when repositories are watched', () => {
    const provider = providerWith({ watchRepos: [SLUG] })
    const viewer = provider.viewer

    expect(viewer).toBeDefined()
    expect(viewer?.hosts).toEqual([HOST])
    expect([...(viewer?.filters ?? [])]).toEqual<ForgeViewerFilter[]>(['authored', 'involved'])
    expect(viewer?.filters.has('review-requested')).toBe(false)
    expect(viewer?.maxItems).toBe(50)
    expect(provider.listForViewer).toBeTypeOf('function')
    expect(provider.countForViewer).toBeTypeOf('function')
  })

  it('re-derives the capability when the volatile watchRepos setting changes', () => {
    const registered: ForgeProvider[] = []
    let volatileListener: (() => void) | undefined
    let watched = [SLUG]
    const base = Config({ hosts: [HOST] }) as unknown as Record<string, unknown>
    const config = { ...base, watchRepos: { get: () => watched } }
    const ctx = {
      forge: {
        register: (provider: ForgeProvider) => {
          registered.push(provider)
          return Object.assign(async () => {}, { replace: (next: ForgeProvider) => { registered.push(next) } })
        },
      },
      get: () => undefined,
      on: (event: string, listener: () => void) => {
        if (event === 'loader/volatile-update') volatileListener = listener
        return () => {}
      },
      // Cordis runs an `inject` callback once its services exist; this composition mounts no connection
      // service, so the settings RPC route is skipped and only the provider replacement matters here.
      inject: (_names: readonly string[], callback: (scope: unknown) => void) => {
        callback({})
      },
    }

    apply(ctx as never, config as never)
    expect(registered[0]?.viewer).toBeDefined()

    // An emptied watch list must remove the whole capability, not leave a stale empty-list viewer behind.
    watched = []
    volatileListener?.()
    expect(registered[1]).not.toBe(registered[0])
    expect(registered[1]?.viewer).toBeUndefined()
    expect(registered[1]?.listForViewer).toBeUndefined()
    expect(registered[1]?.countForViewer).toBeUndefined()
  })
})

describe('listForViewer validation', () => {
  it('refuses a host it does not serve and a filter it does not offer, without a read', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.listForViewer!(query({ host: 'github.com' }), signal())).resolves.toMatchObject({
      code: 'unsupported',
    })
    await expect(provider.listForViewer!(query({ filter: 'review-requested' }), signal())).resolves.toMatchObject({
      code: 'unsupported',
    })
    expect(api.calls).toEqual([])
  })

  it('throws, rather than silently exceeding maxItems, for a limit outside 1..maxItems', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith({ watchRepos: [SLUG], maxViewerItems: 10, api })

    await expect(provider.listForViewer!(query({ limit: 11 }), signal())).rejects.toThrow(/limit/)
    await expect(provider.listForViewer!(query({ limit: 0 }), signal())).rejects.toThrow(/limit/)
    await expect(provider.listForViewer!(query({ limit: 1.5 }), signal())).rejects.toThrow(/limit/)
    expect(api.calls).toEqual([])
  })
})

describe('listForViewer mapping', () => {
  function authoredApi(): FakeCnbApi {
    return new FakeCnbApi({
      routes: {
        user: userFixture,
        [`GET /${SLUG}/-/pulls`]: cnbPage(openAuthoredFixture, { total: 7 }),
      },
    })
  }

  it('reads the authored open list of the watched repository and maps every summary field', async () => {
    const api = authoredApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    const result = await provider.listForViewer!(query({ filter: 'authored', state: 'open', order: 'updated' }), signal())
    expect(isFailure(result)).toBe(false)
    const list = result as ForgeViewerList

    // The viewer login is resolved once and used as the author filter; CNB has no `me` alias.
    expect(list.viewer).toBe('alray')
    expect(api.callsTo('user')).toHaveLength(1)
    expect(api.callsTo('listPulls')[0]?.args).toEqual([
      SLUG,
      { state: 'open', authors: 'alray', orderBy: '-updated_at', pageSize: 20, maxItems: 20 },
    ])

    // `total` is what the host reports for the whole filtered list, not the number of items returned.
    expect(list.total).toBe(7)
    expect(list.items.map((item) => item.ref.number)).toEqual([2, 1])

    // Reviewers are best-effort on a list item; when CNB carries them the aggregate is reported.
    expect(list.items[0]?.reviewDecision).toBe('none')

    const first = list.items[0]!
    expect(first).toEqual({
      ref: { repository: { forge: 'cnb', host: HOST, owner: 'alray-lab', name: 'dsh-lab' }, number: 2 },
      state: 'open',
      url: 'https://cnb.cool/alray-lab/dsh-lab/-/pulls/2',
      title: 'chore: ticket 07 fixture anchor',
      draft: false,
      author: { login: 'alray', avatarUrl: null, bot: false },
      headSha: 'af489edb823c4e7005e4134acd0f155545cea682',
      checksRollup: 'none',
      reviewDecision: 'none',
      viewerReview: null,
      viewerRequest: null,
      updatedAt: '2026-12-12T05:45:08Z',
      createdAt: '2026-12-12T05:45:07Z',
    })
  })

  it('aggregates reviewDecision from the reviewers a list item carries', async () => {
    const api = new FakeCnbApi({
      routes: {
        user: userFixture,
        [`GET /${SLUG}/-/pulls`]: cnbPage([
          syntheticPull('1', { reviewers: [{ username: 'alray', review_state: 'changes_requested' }] }),
        ]),
      },
    })
    const provider = providerWith({ watchRepos: [SLUG], api })

    const result = await provider.listForViewer!(query(), signal())
    expect(isFailure(result)).toBe(false)
    expect((result as ForgeViewerList).items[0]?.reviewDecision).toBe('changes-requested')
  })
})

describe('listForViewer filters', () => {
  it('reads the involved list through CNB reviewers, never a review-requested list', async () => {
    const api = new FakeCnbApi({
      routes: {
        user: userFixture,
        [`GET /${SLUG}/-/pulls`]: cnbPage([], { total: 0 }),
      },
    })
    const provider = providerWith({ watchRepos: [SLUG], api })

    const result = await provider.listForViewer!(query({ filter: 'involved' }), signal())
    expect(result).toEqual({ viewer: 'alray', items: [], total: 0 })
    expect(api.callsTo('listPulls')[0]?.args).toEqual([
      SLUG,
      { state: 'open', reviewers: 'alray', orderBy: '-updated_at', pageSize: 20, maxItems: 20 },
    ])
  })

  it('answers another author\'s authored list empty instead of relabelling the viewer\'s list', async () => {
    const api = new FakeCnbApi({ routes: { user: userFixture } })
    const provider = providerWith({ watchRepos: [SLUG], api })

    const result = await provider.listForViewer!(query({ filter: 'authored', author: 'someone-else' }), signal())
    expect(result).toEqual({ viewer: 'alray', items: [], total: 0 })
    expect(api.callsTo('listPulls')).toHaveLength(0)
  })
})

describe('listForViewer order', () => {
  const pulls = [
    syntheticPull('1', { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
    syntheticPull('2', { createdAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-04T00:00:00Z' }),
    syntheticPull('3', { createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-06T00:00:00Z' }),
  ]

  const cases = [
    { order: 'updated', orderBy: '-updated_at', numbers: [3, 1, 2] },
    { order: 'newest', orderBy: '-created_at', numbers: [2, 3, 1] },
    { order: 'oldest', orderBy: 'created_at', numbers: [1, 3, 2] },
  ] as const

  for (const { order, orderBy, numbers } of cases) {
    it(`maps the ${order} order to CNB's ${orderBy} and returns items in it`, async () => {
      const api = new FakeCnbApi({
        routes: { user: userFixture, [`GET /${SLUG}/-/pulls`]: cnbPage(pulls) },
      })
      const provider = providerWith({ watchRepos: [SLUG], api })

      const result = await provider.listForViewer!(query({ order }), signal())
      expect(isFailure(result)).toBe(false)
      expect((result as ForgeViewerList).items.map((item) => item.ref.number)).toEqual(numbers)
      expect(api.callsTo('listPulls')[0]?.args[1]).toMatchObject({ orderBy })
    })
  }
})

describe('listForViewer state mapping', () => {
  function closedApi(): FakeCnbApi {
    const pulls = [
      syntheticPull('1', { createdAt: '2026-01-01T00:00:00Z' }),
      syntheticPull('2', { state: 'closed', merged: true, createdAt: '2026-01-02T00:00:00Z' }),
      syntheticPull('3', { state: 'closed', merged: false, createdAt: '2026-01-03T00:00:00Z' }),
    ]
    return new FakeCnbApi({
      routes: { user: userFixture, [`GET /${SLUG}/-/pulls`]: cnbPage(pulls, { total: 3 }) },
    })
  }

  it('reads merged as CNB closed and keeps only the merged items', async () => {
    const api = closedApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    const result = await provider.listForViewer!(query({ state: 'merged', order: 'oldest' }), signal())
    expect(isFailure(result)).toBe(false)
    const list = result as ForgeViewerList

    // `?state=merged` is a 400, so the read asks for `closed` and filters with `is_merged`.
    expect(api.callsTo('listPulls')[0]?.args[1]).toEqual({
      state: 'closed',
      authors: 'alray',
      orderBy: 'created_at',
      pageSize: 100,
      maxItems: 200,
    })
    expect(list.items.map((item) => item.ref.number)).toEqual([2])
    expect(new Set(list.items.map((item) => item.state))).toEqual(new Set(['merged']))
    // The host's total for the underlying `closed` query counts merged and unmerged requests together.
    expect(list.total).toBe(3)
  })

  it('reads closed as CNB closed and leaves the merged items out', async () => {
    const api = closedApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    const result = await provider.listForViewer!(query({ state: 'closed', order: 'oldest' }), signal())
    expect(isFailure(result)).toBe(false)
    const list = result as ForgeViewerList

    expect(list.items.map((item) => item.ref.number)).toEqual([3])
    expect(list.items[0]?.state).toBe('closed')
  })
})

describe('listForViewer fan-out', () => {
  const OTHER = 'alray-lab/other'

  function fanOutApi(pages: Readonly<Record<string, { readonly items: readonly CnbPullSummary[]; readonly total: number }>>): FakeCnbApi {
    return new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: (_signal, slug: string) => {
          const page = pages[slug]
          if (page === undefined) throw new CnbApiError('unavailable', `no recording for ${slug}`)
          return cnbPage(page.items, { total: page.total })
        },
      },
    })
  }

  it('merges every watched repository in the query order, cuts to the limit, and sums the host totals', async () => {
    const api = fanOutApi({
      [SLUG]: {
        items: [
          syntheticPull('1', { updatedAt: '2026-01-05T00:00:00Z' }),
          syntheticPull('2', { updatedAt: '2026-01-06T00:00:00Z' }),
        ],
        total: 4,
      },
      [OTHER]: {
        items: [syntheticPull('3', { slug: OTHER, updatedAt: '2026-01-05T12:00:00Z' })],
        total: 9,
      },
    })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api })

    const result = await provider.listForViewer!(query({ limit: 2 }), signal())
    expect(isFailure(result)).toBe(false)
    const list = result as ForgeViewerList

    expect(list.items.map((item) => `${item.ref.repository.name}#${item.ref.number}`)).toEqual([
      'dsh-lab#2',
      'other#3',
    ])
    // `total` is the sum of what the hosts reported, not the cut list's length.
    expect(list.total).toBe(13)
    expect(api.callsTo('listPulls')).toHaveLength(2)
  })

  it('dedupes the same (repository, number) read twice instead of listing it twice', async () => {
    const page = { items: [syntheticPull('1')], total: 1 }
    // Both watched repositories answer with a list that reports the same owning repository.
    const api = fanOutApi({ [SLUG]: page, [OTHER]: page })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api })

    const result = await provider.listForViewer!(query(), signal())
    expect(isFailure(result)).toBe(false)
    expect((result as ForgeViewerList).items.map((item) => item.ref.number)).toEqual([1])
  })

  it('reads only the named repository when the query names one, even with several watched', async () => {
    const api = fanOutApi({
      [SLUG]: { items: [syntheticPull('1')], total: 1 },
      [OTHER]: { items: [syntheticPull('3', { slug: OTHER })], total: 1 },
    })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api })

    const repository = { owner: 'alray-lab', name: 'dsh-lab' }
    const result = await provider.listForViewer!(query({ repository, limit: 5 }), signal())
    expect(isFailure(result)).toBe(false)
    expect((result as ForgeViewerList).items).toHaveLength(1)
    expect(api.callsTo('listPulls').map((call) => call.args[0])).toEqual([SLUG])
  })
})

describe('listForViewer failure isolation', () => {
  const OTHER = 'alray-lab/other'

  it('returns the reachable repositories when one fails, and logs plus records the failure', async () => {
    const logged: string[] = []
    const api = new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: (_signal, slug: string) => {
          if (slug === OTHER) throw new CnbApiError('unavailable', 'boom from other')
          return cnbPage([syntheticPull('1')], { total: 4 })
        },
      },
    })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api, log: (message) => { logged.push(message) } })

    const result = await provider.listForViewer!(query(), signal())
    expect(isFailure(result)).toBe(false)
    const list = result as ForgeViewerList
    expect(list.items.map((item) => item.ref.number)).toEqual([1])
    // Nothing is fabricated for the repository that failed: its claimed total is not added.
    expect(list.total).toBe(4)

    // The failure is observable twice over: logged now, and kept for ticket 09's per-repository status.
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(OTHER)
    expect(logged[0]).toContain('boom from other')
    expect(provider.viewerReadFailure()).toMatchObject({
      host: HOST,
      failed: [{ repository: OTHER, filter: 'authored', failure: { code: 'unavailable', message: 'boom from other' } }],
    })
  })

  it('returns the failure itself when every repository fails, and records no partial diagnostic', async () => {
    const logged: string[] = []
    const api = new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: () => { throw new CnbApiError('rate-limited', 'slow down') },
      },
    })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api, log: (message) => { logged.push(message) } })

    const result = await provider.listForViewer!(query(), signal())
    expect(result).toEqual({ code: 'rate-limited', message: 'slow down' })
    expect(provider.viewerReadFailure()).toBeUndefined()
    expect(logged).toEqual([])
  })

  it('keeps the diagnostic per provider build, so a replacement cannot inherit it', async () => {
    const api = new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: (_signal, slug: string) => {
          if (slug === OTHER) throw new CnbApiError('unavailable', 'boom from other')
          return cnbPage([syntheticPull('1')])
        },
      },
    })
    const replaced = providerWith({ watchRepos: [SLUG, OTHER], api })
    await replaced.listForViewer!(query(), signal())
    expect(replaced.viewerReadFailure()).toBeDefined()

    // A volatile `watchRepos` replacement builds a new provider; it must not inherit the old diagnostic.
    const replacement = providerWith({ watchRepos: [SLUG], api })
    expect(replacement.viewerReadFailure()).toBeUndefined()
  })

  it('clears the diagnostic when a later read completes without a partial failure', async () => {
    let failOther = true
    const api = new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: (_signal, slug: string) => {
          if (slug === OTHER && failOther) throw new CnbApiError('unavailable', 'boom from other')
          return cnbPage([syntheticPull('1')])
        },
      },
    })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api })

    await provider.listForViewer!(query(), signal())
    expect(provider.viewerReadFailure()).toBeDefined()

    failOther = false
    await provider.listForViewer!(query(), signal())
    expect(provider.viewerReadFailure()).toBeUndefined()
  })

  it('returns the credential failure when the viewer login cannot be read', async () => {
    const api = new FakeCnbApi({
      handlers: { user: () => { throw new CnbApiError('unauthenticated', 'HTTP 401') } },
    })
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.listForViewer!(query(), signal())).resolves.toEqual({
      code: 'unauthenticated',
      message: 'HTTP 401',
    })
    expect(api.callsTo('listPulls')).toHaveLength(0)
  })

  it('rethrows an aborted read instead of reporting it as a repository failure', async () => {
    const controller = new AbortController()
    const api = new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: () => {
          controller.abort(new Error('cancelled by the caller'))
          throw new Error('cancelled by the caller')
        },
      },
    })
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.listForViewer!(query(), controller.signal)).rejects.toThrow('cancelled by the caller')
    expect(provider.viewerReadFailure()).toBeUndefined()
  })
})

describe('countForViewer', () => {
  const OTHER = 'alray-lab/other'

  function countApi(
    totals: Readonly<Record<string, { readonly authored?: number; readonly involved?: number }>>,
    failures: Readonly<Record<string, string>> = {},
  ): FakeCnbApi {
    return new FakeCnbApi({
      routes: { user: userFixture },
      handlers: {
        listPulls: (_signal, slug: string, listQuery: { readonly authors?: string }) => {
          const reason = failures[slug]
          if (reason !== undefined) throw new CnbApiError('unavailable', reason)
          const total = listQuery.authors === undefined
            ? totals[slug]?.involved ?? 0
            : totals[slug]?.authored ?? 0
          return cnbPage([], { total })
        },
      },
    })
  }

  it('sums the open authored and involved totals over every watched repository', async () => {
    const api = countApi({
      [SLUG]: { authored: 2, involved: 0 },
      [OTHER]: { authored: 1, involved: 3 },
    })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api })

    const counts = await provider.countForViewer!(HOST, signal())
    expect(counts).toEqual(new Map<ForgeViewerFilter, number>([['authored', 3], ['involved', 3]]))
    // Only `authored` and `involved` are counted; `review-requested` does not exist here.
    expect([...(counts as Map<ForgeViewerFilter, number>).keys()]).toEqual(['authored', 'involved'])

    const queries = api.callsTo('listPulls').map((call) => call.args[1])
    expect(queries).toContainEqual({ state: 'open', authors: 'alray', orderBy: '-updated_at', pageSize: 1, maxItems: 1 })
    expect(queries).toContainEqual({ state: 'open', reviewers: 'alray', orderBy: '-updated_at', pageSize: 1, maxItems: 1 })
  })

  it('counts the reachable repositories when one fails, and records the failure', async () => {
    const logged: string[] = []
    const api = countApi(
      { [SLUG]: { authored: 2, involved: 1 }, [OTHER]: { authored: 9, involved: 9 } },
      { [OTHER]: 'boom from other' },
    )
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api, log: (message) => { logged.push(message) } })

    const counts = await provider.countForViewer!(HOST, signal())
    expect(counts).toEqual(new Map<ForgeViewerFilter, number>([['authored', 2], ['involved', 1]]))
    expect(logged).toHaveLength(2)
    expect(provider.viewerReadFailure()?.failed).toEqual([
      expect.objectContaining({ repository: OTHER, filter: 'authored', failure: expect.objectContaining({ code: 'unavailable' }) }),
      expect.objectContaining({ repository: OTHER, filter: 'involved', failure: expect.objectContaining({ code: 'unavailable' }) }),
    ])
  })

  it('returns the failure itself when every count query fails', async () => {
    const api = countApi({}, { [SLUG]: 'no access', [OTHER]: 'no access' })
    const provider = providerWith({ watchRepos: [SLUG, OTHER], api })

    await expect(provider.countForViewer!(HOST, signal())).resolves.toEqual({
      code: 'unavailable',
      message: 'no access',
    })
    expect(provider.viewerReadFailure()).toBeUndefined()
  })

  it('refuses a host it does not serve without a read', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.countForViewer!('github.com', signal())).resolves.toMatchObject({ code: 'unsupported' })
    expect(api.calls).toEqual([])
  })
})

describe('findByHead', () => {
  const repository = { forge: 'cnb', host: HOST, owner: 'alray-lab', name: 'dsh-lab' } as const

  function headApi(): FakeCnbApi {
    return new FakeCnbApi({
      routes: {
        user: userFixture,
        gitHead: gitHeadFixture,
        [`GET /${SLUG}/-/pulls`]: cnbPage(openAuthoredFixture),
      },
    })
  }

  it('finds the recorded PR #1 on feat/probe within a bounded open scan', async () => {
    const api = headApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.findByHead(repository, 'feat/probe', signal())).resolves.toEqual([
      { repository, number: 1 },
    ])
    // CNB has no head filter, so the scan compares `head.ref` itself, bounded to three CNB pages.
    expect(api.callsTo('listPulls')[0]?.args).toEqual([SLUG, { state: 'open', pageSize: 100, maxItems: 300 }])
  })

  it('never scans for the default branch, so main does not resolve to a merge request', async () => {
    const api = headApi()
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.findByHead(repository, 'main', signal())).resolves.toEqual([])
    expect(api.callsTo('listPulls')).toHaveLength(0)
  })

  it('throws a transport failure instead of returning an empty list', async () => {
    const api = new FakeCnbApi({
      handlers: { gitHead: () => { throw new CnbApiError('unavailable', 'CNB is down') } },
    })
    const provider = providerWith({ watchRepos: [SLUG], api })

    await expect(provider.findByHead(repository, 'feat/probe', signal())).rejects.toThrow('CNB is down')
  })
})
