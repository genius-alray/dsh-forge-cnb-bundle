import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import {
  changeRequestKey,
  type ChangeRequestBrief,
  type ChangeRequestKey,
  type ChangeRequestRef,
  type ChangeRequestSnapshot,
  type ForgeFailure,
} from '@deepseek-ai/dsh-experimental-forge'

import type {
  CnbAccessLevel,
  CnbPull,
  CnbPullCommitStatuses,
  CnbPullFile,
  CnbPullSettings,
  CnbPullSummary,
  CnbReview,
  CnbReviewComment,
} from '../src/api/types.ts'
import { CnbApiError } from '../src/api/failure.ts'
import { createProvider, type ProviderDeps } from '../src/provider.ts'
import { FakeCnbApi, cnbPage, raiseForgeFailure } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

/** A fixture is a recorded response; tests never edit one. */
async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8')) as T
}

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' } as const

/** The sandbox merge request every recording was taken against. */
const REF: ChangeRequestRef = { repository: REPOSITORY, number: 1 }

function refOf(number: number): ChangeRequestRef {
  return { repository: REPOSITORY, number }
}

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

/** The eight recordings one snapshot of PR #1 needs, keyed by port method. */
async function recordedPull1() {
  return {
    pullsInBatch: await fixture<readonly CnbPullSummary[]>('pull-in-batch-n-1-n-99.json'),
    pull: await fixture('pull-1.json'),
    pullFiles: await fixture<readonly CnbPullFile[]>('pull-1-files.json'),
    pullCommitStatuses: await fixture<CnbPullCommitStatuses>('pull-1-commit-statuses.json'),
    reviews: await fixture('pull-1-reviews.json'),
    reviewComments: await fixture('pull-1-review-2131615522941120512-comments.json'),
    accessLevel: await fixture<CnbAccessLevel>('members-access-level.json'),
    pullSettings: await fixture<CnbPullSettings>('settings-pull-request.json'),
  }
}

function snapshotOf(
  results: ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>,
  ref: ChangeRequestRef,
): ChangeRequestSnapshot {
  const value = results.get(changeRequestKey(ref))
  if (value === undefined) throw new Error(`no result for ${ref.number}`)
  if ('code' in value) throw new Error(`expected a snapshot for ${ref.number}, got ${value.code}: ${value.message}`)
  return value
}

function failureOf(
  results: ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>,
  ref: ChangeRequestRef,
): ForgeFailure {
  const value = results.get(changeRequestKey(ref))
  if (value === undefined) throw new Error(`no result for ${ref.number}`)
  if (!('code' in value)) throw new Error(`expected a failure for ${ref.number}, got a snapshot`)
  return value
}

function briefOf(
  results: ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>,
  ref: ChangeRequestRef,
): ChangeRequestBrief {
  const value = results.get(changeRequestKey(ref))
  if (value === undefined) throw new Error(`no brief for ${ref.number}`)
  if ('code' in value) throw new Error(`expected a brief for ${ref.number}, got ${value.code}: ${value.message}`)
  return value
}

function briefFailureOf(
  results: ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>,
  ref: ChangeRequestRef,
): ForgeFailure {
  const value = results.get(changeRequestKey(ref))
  if (value === undefined) throw new Error(`no brief for ${ref.number}`)
  if (!('code' in value)) throw new Error(`expected a failure for ${ref.number}, got a brief`)
  return value
}

/**
 * A synthetic batch item. The recordings are all of one merge request, so a scenario that needs a chosen
 * `blocked_on`, state, or reviewer list has to build the object; the shape is copied from
 * `pull-in-batch-n-1-n-99.json`.
 */
function batchItem(number: number, overrides: Partial<CnbPullSummary> = {}): CnbPullSummary {
  return {
    number: String(number),
    state: 'open',
    mergeable_state: 'mergeable',
    title: `merge request ${number}`,
    author: { username: 'alray' },
    reviewers: [],
    created_at: '2026-12-12T05:00:00Z',
    updated_at: '2026-12-12T05:01:00Z',
    closed_at: '',
    blocked_on: '',
    base: { ref: 'refs/heads/main', sha: 'b'.repeat(40) },
    head: { ref: `refs/heads/feat/${number}`, sha: 'a'.repeat(40) },
    is_wip: false,
    ...overrides,
  }
}

/** The single-PR object CNB would return for a synthetic batch item. */
function pullOf(item: CnbPullSummary, overrides: Partial<CnbPull> = {}): CnbPull {
  return { ...item, ...overrides }
}

/**
 * A transport that serves synthetic merge requests and empty-but-valid sub-reads. `handlers` replaces a
 * default handler, which is how a test exercises one branch without replaying every endpoint.
 */
function syntheticApi(
  items: readonly CnbPullSummary[],
  handlers: Partial<Record<string, (signal: AbortSignal, ...args: any[]) => unknown>> = {},
): FakeCnbApi {
  const byNumber = new Map(items.map((item) => [Number(item.number), item]))
  return new FakeCnbApi({
    handlers: {
      pullsInBatch: (_signal, _slug, numbers: readonly number[]) =>
        numbers.flatMap((number) => {
          const item = byNumber.get(number)
          return item === undefined ? [] : [item]
        }),
      pull: (_signal, _slug, number: number) => pullOf(byNumber.get(number)!),
      pullFiles: () => [],
      pullCommitStatuses: () => ({ state: '', statuses: [] }),
      reviews: () => cnbPage([]),
      accessLevel: () => ({ access_level: 'Owner', read_privilege: true, write_privilege: true }),
      pullSettings: () => ({
        allow_merge_commit_merge: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      }),
      ...handlers,
    },
  })
}

describe('fetch: recorded PR #1', () => {
  it('maps every snapshot field from the recordings', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })
    const provider = providerWith(api)

    const snapshot = snapshotOf(await provider.fetch([REF], signal()), REF)

    expect(snapshot).toEqual({
      ref: REF,
      url: 'https://cnb.cool/alray-lab/dsh-lab/-/pulls/1',
      title: 'feat: probe pending review',
      state: 'open',
      draft: false,
      // CNB can close an open merge request and reopen a closed one; a merged one has no state change.
      stateChanges: ['close'],
      author: 'alray',
      headBranch: 'feat/probe',
      headSha: 'b7fe22b261993a2c02c0529f496f9895c86ec246',
      baseBranch: 'main',
      baseSha: '0da1ecd21f27cda93a53c725ae4133d1d2300745',
      // /pulls/{n}/files carries 4 + 2 added lines and no deletions.
      additions: 6,
      deletions: 0,
      mergeability: 'mergeable',
      mergeReady: true,
      mergeMethods: ['merge', 'squash', 'rebase'],
      branchUpdates: [],
      reviewDecision: 'none',
      reviewers: [],
      reviewersTruncated: false,
      canRequestReviews: true,
      checks: [],
      // The object reports `state: "success"` but carries no statuses: there is nothing to roll up.
      checksRollup: 'none',
      checksTruncated: false,
      canRerunChecks: false,
      // One root review comment plus its reply is one thread, and CNB never resolves a thread.
      unresolvedThreads: 1,
      threadsTruncated: false,
      closingIssues: [],
      closingIssuesTruncated: false,
      // The single-PR object has no updated_at; the batch item does.
      updatedAt: '2026-12-12T05:02:47Z',
      closedAt: null,
    })
    // autoMerge is omitted: CNB has no automatic merge.
    expect(snapshot).not.toHaveProperty('autoMerge')
  })

  it('keeps one result per requested key and marks a silently dropped number not-found', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })
    const provider = providerWith(api)

    const results = await provider.fetch([REF, refOf(99)], signal())

    expect(results.size).toBe(2)
    expect(snapshotOf(results, REF).title).toBe('feat: probe pending review')
    expect(failureOf(results, refOf(99))).toMatchObject({ code: 'not-found' })
    // The not-found is keyed to the number that is absent, never shifted onto the present one.
    expect(snapshotOf(results, REF).ref.number).toBe(1)
    expect(failureOf(results, refOf(99)).message).toContain('99')
  })
})

describe('fetch: required and degraded reads', () => {
  it('fails the snapshot with the files failure code instead of filling additions and deletions with zero', async () => {
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        pullFiles: async () => raiseForgeFailure('too-large', 'the file list is above the response guard', 413),
      },
    })

    const results = await providerWith(api).fetch([REF], signal())

    expect(failureOf(results, REF)).toEqual({
      code: 'too-large',
      message: 'the file list is above the response guard',
    })
  })

  it('fails the snapshot instead of inventing a missing per-file addition or deletion count', async () => {
    const recordedFiles = await fixture<readonly CnbPullFile[]>('pull-1-files.json')
    const first = recordedFiles[0]
    if (first === undefined) throw new Error('the recorded file list is empty')
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        // CNB omitted the deletion count for one file; summing it as zero would understate the change.
        pullFiles: async () => [
          { ...first, additions: 2, deletions: undefined as unknown as number },
        ],
      },
    })

    const failure = failureOf(await providerWith(api).fetch([REF], signal()), REF)

    expect(failure.code).toBe('unavailable')
    expect(failure.message).toContain('deletions')
    expect(failure.message).toContain(first.filename)
  })

  it('degrades an access-level failure to no state changes and no review requests, keeping the snapshot', async () => {
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        accessLevel: async () => raiseForgeFailure('unauthenticated', 'access level denied', 403),
      },
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([REF], signal()), REF)

    expect(snapshot.stateChanges).toEqual([])
    expect(snapshot.canRequestReviews).toBe(false)
    // The fields the access read does not feed are untouched.
    expect(snapshot.additions).toBe(6)
    expect(snapshot.mergeMethods).toEqual(['merge', 'squash', 'rebase'])
  })

  it('degrades a merge-settings failure to no merge methods, keeping the snapshot', async () => {
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        pullSettings: async () => raiseForgeFailure('not-found', 'the repository has no pull settings', 404),
      },
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([REF], signal()), REF)

    expect(snapshot.mergeMethods).toEqual([])
    expect(snapshot.stateChanges).toEqual(['close'])
    expect(snapshot.canRequestReviews).toBe(true)
  })
})

describe('fetch: the two commit-status shapes', () => {
  it('maps the object route when the host answers it', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })

    const snapshot = snapshotOf(await providerWith(api).fetch([REF], signal()), REF)

    // The recorded object carries no statuses and `state: "success"`; nothing is rolled up.
    expect(snapshot.checks).toEqual([])
    expect(snapshot.checksRollup).toBe('none')
    expect(api.callsTo('pullCommitStatuses')).toHaveLength(1)
    expect(api.callsTo('commitStatuses')).toHaveLength(0)
  })

  it('falls back to the array route for the head commit when the object route is unavailable', async () => {
    const api = syntheticApi([batchItem(1)], {
      pullCommitStatuses: async () => {
        throw new CnbApiError('not-found', 'no such route', { status: 404 })
      },
      commitStatuses: (_signal, _slug, commitish: string) => [
        { context: 'ci/build', state: 'success', target_url: 'https://ci.example.invalid/build', commitish },
        { context: 'ci/test', state: 'pending' },
      ],
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.checks).toEqual([
      {
        name: 'ci/build',
        state: 'success',
        url: 'https://ci.example.invalid/build',
        workflow: null,
        startedAt: null,
        completedAt: null,
        rerun: null,
      },
      {
        name: 'ci/test',
        state: 'pending',
        url: null,
        workflow: null,
        startedAt: null,
        completedAt: null,
        rerun: null,
      },
    ])
    expect(snapshot.checksRollup).toBe('pending')
    expect(api.callsTo('commitStatuses')[0]?.args[1]).toBe('a'.repeat(40))
  })

  it('does not spend a second status read on a rate-limited object route', async () => {
    const api = syntheticApi([batchItem(1)], {
      pullCommitStatuses: async () => raiseForgeFailure('rate-limited', 'slow down', 429),
      commitStatuses: async () => {
        throw new Error('a rate-limited object read must not fall back to the array route')
      },
    })

    const result = await providerWith(api).fetch([refOf(1)], signal())

    expect(failureOf(result, refOf(1))).toEqual({ code: 'rate-limited', message: 'slow down' })
    expect(api.callsTo('commitStatuses')).toHaveLength(0)
  })
})

describe('fetch: mergeability and blockers', () => {
  it('treats "" and "unblocked" as not blocked, and a real blocked_on as blocked', async () => {
    const api = syntheticApi([
      batchItem(1, { blocked_on: '' }),
      batchItem(2, { blocked_on: 'unblocked' }),
      batchItem(3, { blocked_on: 'code_conflict' }),
    ])

    const results = await providerWith(api).fetch([refOf(1), refOf(2), refOf(3)], signal())

    expect(snapshotOf(results, refOf(1)).mergeability).toBe('mergeable')
    expect(snapshotOf(results, refOf(1)).mergeReady).toBe(true)
    expect(snapshotOf(results, refOf(2)).mergeReady).toBe(true)
    expect(snapshotOf(results, refOf(3)).mergeability).toBe('mergeable')
    expect(snapshotOf(results, refOf(3)).mergeReady).toBe(false)
  })
})

describe('fetch: state, draft, and closedAt', () => {
  it('reports a merged request as merged even though CNB says closed', async () => {
    const item = batchItem(1, {
      state: 'closed',
      closed_at: '2026-12-12T06:00:00Z',
      mergeable_state: 'merged',
    })
    const api = syntheticApi([item], {
      pull: (_signal, _slug, number: number) => pullOf(item, {
        number: String(number),
        state: 'closed',
        is_merged: true,
        closed_at: '2026-12-12T06:00:00Z',
      }),
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.state).toBe('merged')
    expect(snapshot.stateChanges).toEqual([])
    expect(snapshot.mergeReady).toBe(false)
    expect(snapshot.mergeability).toBe('unknown')
    expect(snapshot.closedAt).toBe('2026-12-12T06:00:00Z')
  })

  it('offers reopen, not close, for a closed request, and keeps its closed time', async () => {
    const item = batchItem(1, { state: 'closed', closed_at: '2026-12-12T06:00:00Z' })
    const api = syntheticApi([item])

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.state).toBe('closed')
    expect(snapshot.stateChanges).toEqual(['reopen'])
    expect(snapshot.closedAt).toBe('2026-12-12T06:00:00Z')
  })

  it('maps is_wip to draft and refuses mergeReady for a draft', async () => {
    const api = syntheticApi([batchItem(1, { is_wip: true })])

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.draft).toBe(true)
    expect(snapshot.mergeReady).toBe(false)
    expect(snapshot.stateChanges).toEqual(['close'])
  })
})

describe('fetch: access gate', () => {
  it('gives a Reporter no state changes and no review requests', async () => {
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        accessLevel: async () => ({
          access_level: 'Reporter',
          read_privilege: true,
          write_privilege: false,
          inherit: false,
        }),
      },
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([REF], signal()), REF)

    expect(snapshot.stateChanges).toEqual([])
    expect(snapshot.canRequestReviews).toBe(false)
    expect(snapshot.additions).toBe(6)
  })
})

describe('fetch: reviewers and reviewDecision', () => {
  /** One merge request per reviewer mix; every other sub-read stays empty and valid. */
  function reviewerApi() {
    return syntheticApi([
      batchItem(1, { reviewers: [{ username: 'bob', review_state: 'pending' }] }),
      batchItem(2, { reviewers: [{ username: 'bob', review_state: 'approved' }] }),
      batchItem(3, {
        reviewers: [
          { username: 'bob', review_state: 'changes_requested' },
          { username: 'carol', review_state: 'approved' },
        ],
      }),
      batchItem(4, { reviewers: [{ username: 'bob', review_state: 'commented' }] }),
      // The author is never listed as a reviewer, and their own review does not set the decision.
      batchItem(5, { reviewers: [{ username: 'alray', review_state: 'approved' }] }),
      // The bot account keeps its kind.
      batchItem(6, { reviewers: [{ username: 'cnb-bot', is_npc: true, review_state: 'dismissed' }] }),
    ])
  }

  it('aggregates changes-requested over approved over pending, and none otherwise', async () => {
    const results = await providerWith(reviewerApi()).fetch(
      [refOf(1), refOf(2), refOf(3), refOf(4), refOf(5), refOf(6)],
      signal(),
    )

    expect(snapshotOf(results, refOf(1)).reviewDecision).toBe('review-required')
    expect(snapshotOf(results, refOf(2)).reviewDecision).toBe('approved')
    expect(snapshotOf(results, refOf(3)).reviewDecision).toBe('changes-requested')
    expect(snapshotOf(results, refOf(4)).reviewDecision).toBe('none')
    expect(snapshotOf(results, refOf(5)).reviewDecision).toBe('none')
    expect(snapshotOf(results, refOf(6)).reviewDecision).toBe('none')
  })

  it('maps requested, verdict, kind, and the author exclusion', async () => {
    const results = await providerWith(reviewerApi()).fetch(
      [refOf(1), refOf(3), refOf(5), refOf(6)],
      signal(),
    )

    expect(snapshotOf(results, refOf(1)).reviewers).toEqual([
      {
        kind: 'user',
        login: 'bob',
        avatarUrl: null,
        requested: true,
        codeOwner: false,
        verdict: null,
        reviewedSha: null,
      },
    ])
    expect(snapshotOf(results, refOf(3)).reviewers).toEqual([
      {
        kind: 'user',
        login: 'bob',
        avatarUrl: null,
        requested: false,
        codeOwner: false,
        verdict: 'changes-requested',
        reviewedSha: null,
      },
      {
        kind: 'user',
        login: 'carol',
        avatarUrl: null,
        requested: false,
        codeOwner: false,
        verdict: 'approved',
        reviewedSha: null,
      },
    ])
    expect(snapshotOf(results, refOf(5)).reviewers).toEqual([])
    expect(snapshotOf(results, refOf(6)).reviewers).toMatchObject([{ kind: 'bot', verdict: 'dismissed' }])
  })
})

describe('fetch: review threads', () => {
  function review(id: string): CnbReview {
    return { id, state: 'commented' }
  }

  function comment(id: string, replyTo = '0'): CnbReviewComment {
    return { id, body: id, reply_to_comment_id: replyTo }
  }

  it('counts root comments, not replies, and reports an exact count when it read everything', async () => {
    const api = syntheticApi([batchItem(1)], {
      reviews: () => cnbPage([review('r1')]),
      reviewComments: () => cnbPage([comment('c1'), comment('c2'), comment('c3', 'c1')]),
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.unresolvedThreads).toBe(2)
    expect(snapshot.threadsTruncated).toBe(false)
  })

  it('counts an orphan reply as its own thread, exactly as readReview synthesizes it', async () => {
    // readReview re-roots a reply whose root the bounded read did not contain; the count must agree.
    const api = syntheticApi([batchItem(1)], {
      reviews: () => cnbPage([review('r1')]),
      reviewComments: () => cnbPage([comment('c1', 'missing-root')]),
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.unresolvedThreads).toBe(1)
    expect(snapshot.threadsTruncated).toBe(false)
  })

  it('reports a lower bound and truncation when the comment budget cuts the read short', async () => {
    const api = syntheticApi([batchItem(1)], {
      reviews: () => cnbPage([review('r1')]),
      reviewComments: () => cnbPage([comment('c1'), comment('c2'), comment('c3')]),
    })

    const snapshot = snapshotOf(
      await providerWith(api, { maxReviewThreads: 2 }).fetch([refOf(1)], signal()),
      refOf(1),
    )

    expect(snapshot.unresolvedThreads).toBe(2)
    expect(snapshot.threadsTruncated).toBe(true)
  })

  it('reports truncation when more reviews exist than the ten it inspects', async () => {
    const reviews = Array.from({ length: 11 }, (_, index) => review(`r${index}`))
    const api = syntheticApi([batchItem(1)], {
      reviews: () => cnbPage(reviews),
      reviewComments: (_signal, _slug, _number, reviewId: string) => cnbPage([comment(`${reviewId}-root`)]),
    })

    const snapshot = snapshotOf(await providerWith(api).fetch([refOf(1)], signal()), refOf(1))

    expect(snapshot.unresolvedThreads).toBe(10)
    expect(snapshot.threadsTruncated).toBe(true)
  })

  it('fails the snapshot with the reviews failure code', async () => {
    const api = syntheticApi([batchItem(1)], {
      reviews: async () => raiseForgeFailure('rate-limited', 'slow down', 429),
    })

    const result = await providerWith(api).fetch([refOf(1)], signal())

    expect(failureOf(result, refOf(1))).toEqual({ code: 'rate-limited', message: 'slow down' })
  })
})

describe('fetchBriefs', () => {
  it('maps the recorded batch item into a brief', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })

    const brief = briefOf(await providerWith(api).fetchBriefs!([REF], signal()), REF)

    expect(brief).toEqual({
      ref: REF,
      url: 'https://cnb.cool/alray-lab/dsh-lab/-/pulls/1',
      title: 'feat: probe pending review',
      state: 'open',
      draft: false,
      mergeability: 'mergeable',
      reviewDecision: 'none',
      checksRollup: 'none',
    })
  })

  it('keeps one brief per requested key and marks the dropped number not-found', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })

    const results = await providerWith(api).fetchBriefs!([REF, refOf(99)], signal())

    expect(results.size).toBe(2)
    expect(briefOf(results, REF).title).toBe('feat: probe pending review')
    expect(briefFailureOf(results, refOf(99))).toMatchObject({ code: 'not-found' })
  })

  it('fills checksRollup from the statuses object and reviewDecision from the batch reviewers', async () => {
    const item = batchItem(1, { reviewers: [{ username: 'bob', review_state: 'approved' }] })
    const api = syntheticApi([item], {
      pullCommitStatuses: () => ({
        state: 'success',
        statuses: [{ context: 'ci', state: 'success', target_url: 'https://ci.example.invalid/1' }],
      }),
    })

    const brief = briefOf(await providerWith(api).fetchBriefs!([refOf(1)], signal()), refOf(1))

    expect(brief.reviewDecision).toBe('approved')
    expect(brief.checksRollup).toBe('success')
  })

  it('leaves state closed when the batch item carries no is_merged (the snapshot is authoritative)', async () => {
    const api = syntheticApi([batchItem(1, { state: 'closed' })])

    const brief = briefOf(await providerWith(api).fetchBriefs!([refOf(1)], signal()), refOf(1))

    expect(brief.state).toBe('closed')
  })

  it('fails the brief with the statuses failure code', async () => {
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        pullCommitStatuses: async () => raiseForgeFailure('unavailable', 'statuses are down'),
      },
    })

    const results = await providerWith(api).fetchBriefs!([REF], signal())

    expect(briefFailureOf(results, REF)).toEqual({ code: 'unavailable', message: 'statuses are down' })
  })
})

describe('fetchChecks', () => {
  it('returns the same snapshot fetch returns for the same change request', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })
    const provider = providerWith(api)

    const fromFetch = snapshotOf(await provider.fetch([REF], signal()), REF)
    const fromFetchChecks = await provider.fetchChecks!(REF, signal())

    expect(fromFetchChecks).toEqual(fromFetch)
  })

  it('reports not-found when the batch does not return the number', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1() })

    await expect(providerWith(api).fetchChecks!(refOf(99), signal())).resolves.toMatchObject({ code: 'not-found' })
  })
})

describe('fetch: cancellation and credentials', () => {
  it('rejects a cancelled fetch instead of resolving with partial results', async () => {
    const controller = new AbortController()
    const api = new FakeCnbApi({
      routes: await recordedPull1(),
      handlers: {
        pullFiles: async () => {
          controller.abort(new Error('the panel closed'))
          throw new Error('cancelled')
        },
      },
    })

    await expect(providerWith(api).fetch([REF], controller.signal)).rejects.toThrow('the panel closed')
  })

  it('reports unauthenticated for every key when no token exists, without calling the host', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith(api, { resolveToken: async () => undefined })

    const results = await provider.fetch([REF, refOf(2)], signal())

    expect(failureOf(results, REF)).toMatchObject({ code: 'unauthenticated' })
    expect(failureOf(results, refOf(2))).toMatchObject({ code: 'unauthenticated' })
    expect(api.calls).toHaveLength(0)
  })
})
