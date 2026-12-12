import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type {
  ChangeRequestActivity,
  ChangeRequestDescription,
  ChangeRequestRef,
  ForgeFailure,
  ForgeReviewerCandidate,
} from '@deepseek-ai/dsh-experimental-forge'

import type {
  CnbCommit,
  CnbConversationComment,
  CnbMember,
  CnbPull,
  CnbPullSummary,
  CnbReview,
} from '../src/api/types.ts'
import { MAX_ACTIVITY_ITEMS, MAX_REVIEWER_CANDIDATES } from '../src/description.ts'
import { createProvider, type ProviderDeps } from '../src/provider.ts'
import { FakeCnbApi, cnbPage, raiseForgeFailure } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

/** A fixture is a recorded response; tests never edit one. */
async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8')) as T
}

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' } as const
const REF: ChangeRequestRef = { repository: REPOSITORY, number: 1 }

const signal = () => new AbortController().signal

/** Build the provider the way `index.ts` does, against one fake transport. */
function providerWith(api: FakeCnbApi, overrides: Partial<ProviderDeps> = {}) {
  return createProvider({
    hosts: ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: 'https://api.cnb.cool',
    fetchTimeoutMs: 1_000,
    snapshotBatchSize: 4,
    briefBatchSize: 8,
    maxReviewThreads: 500,
    resolveToken: async () => 'token',
    createApi: () => api,
    ...overrides,
  })
}

async function descriptionOf(ref: ChangeRequestRef, api: FakeCnbApi): Promise<ChangeRequestDescription> {
  const provider = providerWith(api)
  const read = provider.readDescription
  if (read === undefined) throw new Error('the provider omits readDescription')
  const value = await read.call(provider, ref, signal())
  if ('code' in value) throw new Error(`expected a description, got ${value.code}: ${value.message}`)
  return value
}

async function descriptionFailureOf(ref: ChangeRequestRef, api: FakeCnbApi): Promise<ForgeFailure> {
  const provider = providerWith(api)
  const read = provider.readDescription
  if (read === undefined) throw new Error('the provider omits readDescription')
  const value = await read.call(provider, ref, signal())
  if (!('code' in value)) throw new Error('expected a failure, got a description')
  return value
}

async function activityOf(ref: ChangeRequestRef, api: FakeCnbApi): Promise<ChangeRequestActivity> {
  const provider = providerWith(api)
  const read = provider.readActivity
  if (read === undefined) throw new Error('the provider omits readActivity')
  const value = await read.call(provider, ref, signal())
  if ('code' in value) throw new Error(`expected activity, got ${value.code}: ${value.message}`)
  return value
}

async function candidatesOf(
  ref: ChangeRequestRef,
  query: string,
  api: FakeCnbApi,
): Promise<readonly ForgeReviewerCandidate[]> {
  const provider = providerWith(api)
  const read = provider.reviewerCandidates
  if (read === undefined) throw new Error('the provider omits reviewerCandidates')
  const value = await read.call(provider, ref, query, signal())
  if ('code' in value) throw new Error(`expected candidates, got ${value.code}: ${value.message}`)
  return value
}

/**
 * Serve a list the way the real transport pages it: every page up to `maxItems`, with `total` and
 * `truncated` derived from the whole list. A provider read that asks for a later page sees the real tail.
 */
function paged<T>(
  all: readonly T[],
  query: { readonly page?: number; readonly pageSize?: number; readonly maxItems?: number } | undefined,
) {
  const pageSize = query?.pageSize ?? 100
  const maxItems = query?.maxItems ?? Number.POSITIVE_INFINITY
  let page = query?.page ?? 1
  const items: T[] = []
  let lastPage = page - 1
  while (items.length < maxItems) {
    const slice = all.slice((page - 1) * pageSize, page * pageSize)
    items.push(...slice)
    lastPage = page
    if (slice.length < pageSize) break
    page += 1
  }
  if (items.length > maxItems) items.length = maxItems
  return { items, page: lastPage, pageSize, total: all.length, truncated: items.length < all.length }
}

describe('readDescription: recorded PR #1', () => {
  it('maps body and empty labels, takes createdAt from the batch item, and names no unauthenticated image', async () => {
    const api = new FakeCnbApi({
      routes: {
        pull: await fixture<CnbPull>('pull-1.json'),
        pullsInBatch: await fixture<readonly CnbPullSummary[]>('pull-in-batch-n-1-n-99.json'),
      },
    })

    const description = await descriptionOf(REF, api)

    expect(description).toEqual({
      body: 'Sandbox PR for API probing.',
      labels: [],
      // CNB returns labels inline on the pull object without a truncation signal; there is nothing to overflow yet.
      labelsTruncated: false,
      // Private CNB image addresses need the web session, so the provider maps none rather than inventing one.
      images: {},
      imagesExpireAt: null,
      // The single-PR object carries neither created_at nor updated_at; the batch item carries created_at.
      createdAt: '2026-12-12T05:01:40Z',
    })
  })

  it('keeps Markdown source verbatim and maps CNB labels, nulling a color it cannot read', async () => {
    const pull = await fixture<CnbPull>('pull-1.json')
    const api = new FakeCnbApi({
      routes: {
        pull: {
          ...pull,
          body: '## Heading\n\n<b>raw HTML</b> & `code`\n',
          labels: [
            { name: 'bug', color: 'ff8800' },
            { name: 'docs', color: '#00ff00' },
            { name: 'needs review' },
            { name: '', color: '123456' },
          ],
        },
        pullsInBatch: await fixture<readonly CnbPullSummary[]>('pull-in-batch-n-1-n-99.json'),
      },
    })

    const description = await descriptionOf(REF, api)

    expect(description.body).toBe('## Heading\n\n<b>raw HTML</b> & `code`\n')
    expect(description.labels).toEqual([
      { name: 'bug', color: 'ff8800' },
      // With a `#` the host is not giving the six-digit form the contract asks for.
      { name: 'docs', color: null },
      { name: 'needs review', color: null },
    ])
    expect(description.labelsTruncated).toBe(false)
  })

  it('fails rather than inventing a creation time when the batch omits the merge request', async () => {
    const api = new FakeCnbApi({
      routes: {
        pull: await fixture<CnbPull>('pull-2.json'),
        // The batch endpoint silently drops numbers it does not find; #2 is not in this recording.
        pullsInBatch: await fixture<readonly CnbPullSummary[]>('pull-in-batch-n-1-n-99.json'),
      },
    })

    const failure = await descriptionFailureOf({ repository: REPOSITORY, number: 2 }, api)

    expect(failure.code).toBe('unavailable')
    expect(failure.message).toContain('2')
  })

  it('reports a transport failure with the code the transport gave it', async () => {
    const api = new FakeCnbApi({
      handlers: {
        pull: () => raiseForgeFailure('not-found', 'pull not found', 404),
      },
    })

    const failure = await descriptionFailureOf(REF, api)

    expect(failure).toEqual({ code: 'not-found', message: 'pull not found' })
  })
})

describe('readActivity: recorded PR #1', () => {
  it('joins comments, published reviews, and commits oldest first and fabricates no other event', async () => {
    const api = new FakeCnbApi({
      routes: {
        conversationComments: await fixture<readonly CnbConversationComment[]>('pull-1-comments.json'),
        reviews: await fixture<readonly CnbReview[]>('pull-1-reviews.json'),
        pullCommits: await fixture<readonly CnbCommit[]>('pull-1-commits.json'),
      },
    })

    const activity = await activityOf(REF, api)

    expect(activity.items).toEqual([
      {
        kind: 'commit',
        // The commit's authored time, kept as CNB spells it.
        at: '2026-12-12T13:01:39+08:00',
        actor: { login: 'alray', avatarUrl: null, bot: false },
        sha: 'b7fe22b261993a2c02c0529f496f9895c86ec246',
        title: 'feat: add probe files',
      },
      {
        kind: 'review',
        at: '2026-12-12T05:01:58Z',
        actor: { login: 'alray', avatarUrl: null, bot: false },
        verdict: 'commented',
        body: 'published review',
        // CNB reports no line-comment count on a review in any recorded response.
        comments: 0,
        url: null,
      },
      {
        kind: 'comment',
        at: '2026-12-12T05:02:47Z',
        actor: { login: 'alray', avatarUrl: null, bot: false },
        body: 'conversation comment via API',
        url: null,
      },
    ])
    expect(activity.truncated).toBe(false)
    expect(activity.viewerCanComment).toBe(true)
    // The three sources are the whole timeline: no merged/closed/renamed/force-pushed event exists on CNB.
    expect(new Set(activity.items.map((item) => item.kind))).toEqual(new Set(['comment', 'review', 'commit']))
  })
})

describe('readActivity: mapping and ordering', () => {
  it('maps every verdict, bot accounts, review comment counts, commit titles, and a null commit actor', async () => {
    const api = new FakeCnbApi({
      handlers: {
        conversationComments: () => cnbPage<CnbConversationComment>([
          {
            id: 'c2',
            body: 'from a bot',
            author: { username: 'cnb-bot', is_npc: true, avatar: 'https://cnb.cool/bot.png' },
            created_at: '2026-12-12T04:05:00Z',
          },
          {
            id: 'c1',
            body: 'first',
            author: { username: 'alray' },
            created_at: '2026-12-12T04:00:00Z',
          },
        ]),
        reviews: () => cnbPage([
          { id: 'r1', state: 'approved', body: 'ship it', author: { username: 'alray' }, created_at: '2026-12-12T04:10:00Z' },
          {
            id: 'r2',
            state: 'changes_requested',
            author: { username: 'bob' },
            created_at: '2026-12-12T04:20:00Z',
            // A count the contract cannot derive otherwise; recorded CNB reviews do not carry one.
            comment_count: 2,
          },
          { id: 'r3', state: 'dismissed', body: '', author: { username: 'bob' }, created_at: '2026-12-12T04:30:00Z' },
          { id: 'r4', state: 'pending', body: 'not published', author: { username: 'alray' }, created_at: '2026-12-12T04:40:00Z' },
        ]),
        pullCommits: () => cnbPage<CnbCommit>([
          {
            sha: 'c'.repeat(40),
            commit: { message: 'fix: thing\n\nlong body', author: { date: '2026-12-12T12:15:00+08:00' } },
            author: { username: 'alray' },
          },
          {
            sha: 'd'.repeat(40),
            commit: { message: 'no linked account', author: { date: '2026-12-12T12:25:00+08:00' } },
          },
        ]),
      },
    })

    const activity = await activityOf(REF, api)

    expect(activity.items.map((item) => item.kind)).toEqual([
      'comment', 'comment', 'review', 'commit', 'review', 'commit', 'review',
    ])
    expect(activity.items).toEqual([
      { kind: 'comment', at: '2026-12-12T04:00:00Z', actor: { login: 'alray', avatarUrl: null, bot: false }, body: 'first', url: null },
      { kind: 'comment', at: '2026-12-12T04:05:00Z', actor: { login: 'cnb-bot', avatarUrl: 'https://cnb.cool/bot.png', bot: true }, body: 'from a bot', url: null },
      { kind: 'review', at: '2026-12-12T04:10:00Z', actor: { login: 'alray', avatarUrl: null, bot: false }, verdict: 'approved', body: 'ship it', comments: 0, url: null },
      // 12:15 +08:00 sorts by its instant, before the 04:20 review.
      { kind: 'commit', at: '2026-12-12T12:15:00+08:00', actor: { login: 'alray', avatarUrl: null, bot: false }, sha: 'c'.repeat(40), title: 'fix: thing' },
      { kind: 'review', at: '2026-12-12T04:20:00Z', actor: { login: 'bob', avatarUrl: null, bot: false }, verdict: 'changes-requested', body: '', comments: 2, url: null },
      // No CNB account is linked to this commit, so the item names none.
      { kind: 'commit', at: '2026-12-12T12:25:00+08:00', actor: null, sha: 'd'.repeat(40), title: 'no linked account' },
      { kind: 'review', at: '2026-12-12T04:30:00Z', actor: { login: 'bob', avatarUrl: null, bot: false }, verdict: 'dismissed', body: '', comments: 0, url: null },
    ])
    expect(activity.items.some((item) => item.kind === 'review' && item.verdict === 'commented' && item.at === '2026-12-12T04:40:00Z')).toBe(false)
  })

  it(`cuts the oldest entries beyond ${MAX_ACTIVITY_ITEMS} and reports truncation`, async () => {
    const all: CnbConversationComment[] = Array.from({ length: MAX_ACTIVITY_ITEMS + 5 }, (_, index) => ({
      id: `comment-${index}`,
      body: `comment ${index}`,
      author: { username: 'alray' },
      created_at: new Date(Date.UTC(2026, 11, 12, 4, 0, index)).toISOString(),
    }))
    const api = new FakeCnbApi({
      handlers: {
        conversationComments: (_signal, _slug, _number, query) => paged(all, query),
        reviews: () => cnbPage([]),
        pullCommits: () => cnbPage([]),
      },
    })

    const activity = await activityOf(REF, api)

    expect(activity.items).toHaveLength(MAX_ACTIVITY_ITEMS)
    expect(activity.items[0]).toMatchObject({ kind: 'comment', body: 'comment 5' })
    expect(activity.items.at(-1)).toMatchObject({ kind: 'comment', body: `comment ${MAX_ACTIVITY_ITEMS + 4}` })
    // The three oldest entries were dropped.
    expect(activity.truncated).toBe(true)
  })
})

describe('reviewerCandidates', () => {
  it('reads repository members, matches login or name without case, and never suggests', async () => {
    const api = new FakeCnbApi({ routes: { listMembers: await fixture<readonly CnbMember[]>('members.json') } })

    const candidates = await candidatesOf(REF, ' ALR ', api)

    expect(candidates).toEqual([
      { login: 'alray', name: 'Alray', avatarUrl: null, suggested: false },
    ])
    // The only recorded member source is the repository member list; CNB has no user search endpoint.
    expect(api.callsTo('listMembers')).toHaveLength(1)
  })

  it('maps an avatar, nullable name, and skips a member without a login', async () => {
    const api = new FakeCnbApi({
      handlers: {
        listMembers: () => cnbPage<CnbMember>([
          { username: 'alray', nickname: 'Alray', avatar: 'https://cnb.cool/avatars/alray.png' },
          { username: 'builder-bob', nickname: 'Bob the Builder' },
          { username: 'carol', nickname: '' },
          { id: 'no-login', nickname: 'Unnamed' },
        ]),
      },
    })

    const byLogin = await candidatesOf(REF, '', api)
    expect(byLogin).toEqual([
      { login: 'alray', name: 'Alray', avatarUrl: 'https://cnb.cool/avatars/alray.png', suggested: false },
      { login: 'builder-bob', name: 'Bob the Builder', avatarUrl: null, suggested: false },
      { login: 'carol', name: null, avatarUrl: null, suggested: false },
    ])

    expect(await candidatesOf(REF, 'BOB', api)).toEqual([
      { login: 'builder-bob', name: 'Bob the Builder', avatarUrl: null, suggested: false },
    ])
    expect(await candidatesOf(REF, 'car', api)).toEqual([
      { login: 'carol', name: null, avatarUrl: null, suggested: false },
    ])
    expect(await candidatesOf(REF, 'zzz', api)).toEqual([])
  })

  it(`cuts the list to ${MAX_REVIEWER_CANDIDATES} candidates`, async () => {
    const api = new FakeCnbApi({
      handlers: {
        listMembers: () => cnbPage<CnbMember>(
          Array.from({ length: MAX_REVIEWER_CANDIDATES + 5 }, (_, index) => ({
            username: `member-${index}`,
            nickname: `Member ${index}`,
          })),
        ),
      },
    })

    const candidates = await candidatesOf(REF, '', api)

    expect(candidates).toHaveLength(MAX_REVIEWER_CANDIDATES)
    expect(candidates[0]?.login).toBe('member-0')
    expect(candidates.at(-1)?.login).toBe(`member-${MAX_REVIEWER_CANDIDATES - 1}`)
  })
})
