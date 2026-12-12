import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type {
  ChangeRequestRef,
  ForgeFailure,
  ForgeReviewData,
  ForgeReviewThread,
} from '@deepseek-ai/dsh-experimental-forge'

import type {
  CnbPull,
  CnbPullSummary,
  CnbReview,
  CnbReviewComment,
  CnbUser,
} from '../src/api/types.ts'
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

/** The head commit recorded in `pull-1.json` and in the review comments. */
const HEAD = 'b7fe22b261993a2c02c0529f496f9895c86ec246'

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

/** The four recordings one review read of PR #1 needs, keyed by port method. */
async function recordedPull1Review() {
  return {
    pull: await fixture<CnbPull>('pull-1.json'),
    user: await fixture<CnbUser>('user.json'),
    reviews: await fixture<readonly CnbReview[]>('pull-1-reviews.json'),
    reviewComments: await fixture<readonly CnbReviewComment[]>(
      'pull-1-review-2131615522941120512-comments.json',
    ),
  }
}

/** Read one review and insist it succeeded, so a failure prints its code and message. */
async function readOk(
  provider: ReturnType<typeof providerWith>,
  headSha = HEAD,
): Promise<ForgeReviewData> {
  const result = await provider.readReview!(REF, headSha, signal())
  if ('code' in result) throw new Error(`expected review data, got ${result.code}: ${result.message}`)
  return result
}

/** Threads keyed by their plain id, so a test can address one without a branded cast at every lookup. */
function threadsById(review: ForgeReviewData): Map<string, ForgeReviewThread> {
  return new Map(review.threads.map((thread) => [thread.id as string, thread]))
}

describe('readReview: recorded PR #1', () => {
  it('synthesizes the recorded root and reply into one thread at the head', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1Review() })

    const review = await readOk(providerWith(api))

    expect(review.headSha).toBe(HEAD)
    expect(review.viewer).toBe('alray')
    expect(review.pendingReview).toBeNull()
    expect(review.viewerCanReview).toBe(true)
    // The viewer is the author of PR #1, and CNB refuses self-approval.
    expect(review.reviewEvents).toEqual(['comment'])
    expect(review.truncated).toBe(false)
    expect(review.threads).toHaveLength(1)

    const [thread] = review.threads
    expect(thread).toEqual({
      id: '2131615522941120512',
      path: 'src/a.txt',
      side: 'R',
      subject: 'line',
      current: { commit: HEAD, startLine: 3, endLine: 3 },
      original: { commit: HEAD, startLine: 3, endLine: 3 },
      diffHunk: '+alpha\n+beta\n+gamma',
      resolved: false,
      viewerCanReply: true,
      viewerCanResolve: false,
      comments: [
        {
          id: '2131615522941120512',
          author: { login: 'alray', avatarUrl: null, bot: false },
          body: 'published inline',
          createdAt: '2026-12-12T05:01:58Z',
          pending: false,
          url: null,
          // The comment's author is the viewer.
          viewerCanEdit: true,
          viewerCanDelete: false,
        },
        {
          id: '2131615775522107392',
          author: { login: 'alray', avatarUrl: null, bot: false },
          body: 'thread reply via API',
          createdAt: '2026-12-12T05:02:59Z',
          pending: false,
          url: null,
          viewerCanEdit: true,
          viewerCanDelete: false,
        },
      ],
    })
  })
})

/** A transport that serves the recorded PR #1 with chosen review comments and a few overrides. */
async function syntheticApi(
  comments: readonly CnbReviewComment[],
  overrides: {
    readonly pull?: Partial<CnbPull>
    readonly user?: Partial<CnbUser>
    readonly reviews?: readonly CnbReview[]
  } = {},
): Promise<FakeCnbApi> {
  const pull = await fixture<CnbPull>('pull-1.json')
  return new FakeCnbApi({
    handlers: {
      pull: () => ({ ...pull, ...overrides.pull }),
      user: () => ({ username: 'alray', ...overrides.user }),
      reviews: () => cnbPage(overrides.reviews ?? [{ id: 'r-synthetic', state: 'commented' }]),
      reviewComments: () => cnbPage(comments),
    },
  })
}

/** The synthetic fixture: a root and its reply, an outdated root, a file thread, and an orphan reply. */
async function syntheticComments(): Promise<readonly CnbReviewComment[]> {
  return fixture<readonly CnbReviewComment[]>('review-comments-synthetic.json')
}

describe('readReview: thread synthesis', () => {
  it('groups replies under their root and orders a thread oldest comment first', async () => {
    const api = await syntheticApi(await syntheticComments())

    const review = await readOk(providerWith(api))

    // Root host order: c-root, c-outdated, c-file, then c-orphan as its own root.
    expect(review.threads.map((thread) => thread.id)).toEqual([
      'c-root',
      'c-outdated',
      'c-file',
      'c-orphan',
    ])
    const root = review.threads[0]!
    expect(root.comments.map((comment) => comment.id)).toEqual(['c-root', 'c-reply'])
    expect(root.comments.map((comment) => comment.body)).toEqual([
      'root on the old side',
      'reply listed before its root',
    ])
  })

  it('keeps a reply whose root is absent as its own thread root instead of dropping it', async () => {
    const api = await syntheticApi(await syntheticComments())

    const review = await readOk(providerWith(api))

    const orphan = review.threads.find((thread) => thread.id === 'c-orphan')
    expect(orphan).toBeDefined()
    expect(orphan!.comments.map((comment) => comment.id)).toEqual(['c-orphan'])
    expect(orphan!.comments[0]!.body).toBe('reply whose root the read does not contain')
    // A reply records no line range of its own; a fabricated 0:0 anchor would be worse than none.
    expect(orphan!.original).toBeNull()
    expect(orphan!.current).toBeNull()
    expect(orphan!.diffHunk).toBeNull()
  })

  it('maps side from the recorded sides and subject from subject_type', async () => {
    const api = await syntheticApi(await syntheticComments())

    const review = await readOk(providerWith(api))
    const byId = threadsById(review)

    expect(byId.get('c-root')).toMatchObject({ side: 'L', subject: 'line' })
    expect(byId.get('c-outdated')).toMatchObject({ side: 'R', subject: 'line' })
    expect(byId.get('c-file')).toMatchObject({ side: 'R', subject: 'file' })
    // The reply is not its own subject: it inherits its root's `line` subject and side.
    expect(byId.get('c-root')!.comments).toHaveLength(2)
  })

  it('gives current only when the comment commit is the head, and keeps the original commit otherwise', async () => {
    const api = await syntheticApi(await syntheticComments())

    const review = await readOk(providerWith(api))
    const byId = threadsById(review)

    // c-root was written on the head commit: it has both positions.
    expect(byId.get('c-root')).toMatchObject({
      original: { commit: HEAD, startLine: 2, endLine: 2 },
      current: { commit: HEAD, startLine: 2, endLine: 2 },
    })
    // c-outdated was written on an older commit: its original position is known, its current one is not.
    expect(byId.get('c-outdated')).toMatchObject({
      original: { commit: '0123456789abcdef0123456789abcdef01234567', startLine: 5, endLine: 5 },
      current: null,
    })
    // A file thread has no line position in the contract, even though CNB recorded the head commit.
    expect(byId.get('c-file')).toMatchObject({ original: null, current: null })
  })

  it('rebuilds diffHunk from the recorded line array, filling an empty prefix from the line type', async () => {
    const api = await syntheticApi(await syntheticComments())

    const review = await readOk(providerWith(api))

    expect(review.threads[0]!.diffHunk).toBe('  unchanged\n-old\n+new')
  })

  it('reads the comments of every published review, not only the first', async () => {
    const root = (id: string, reviewId: string): CnbReviewComment => ({
      id,
      review_id: reviewId,
      body: id,
      reply_to_comment_id: '0',
      commit_hash: HEAD,
      path: 'src/a.txt',
      subject_type: 'line',
      start_side: 'right',
      start_line: 1,
      end_side: 'right',
      end_line: 1,
    })
    const pull = await fixture<CnbPull>('pull-1.json')
    const api = new FakeCnbApi({
      handlers: {
        pull: () => pull,
        user: () => ({ username: 'alray' }),
        reviews: () => cnbPage([{ id: 'r1', state: 'commented' }, { id: 'r2', state: 'commented' }]),
        reviewComments: (_signal, _slug, _number, reviewId: string) =>
          cnbPage(reviewId === 'r1' ? [root('c1', 'r1')] : [root('c2', 'r2')]),
      },
    })

    const review = await readOk(providerWith(api))

    expect(review.threads.map((thread) => thread.id)).toEqual(['c1', 'c2'])
    expect(api.callsTo('reviewComments')).toHaveLength(2)
  })

  it('marks truncation when the review page itself exceeds the thread budget', async () => {
    const pull = await fixture<CnbPull>('pull-1.json')
    const api = new FakeCnbApi({
      handlers: {
        pull: () => pull,
        user: () => ({ username: 'alray' }),
        reviews: () => cnbPage([{ id: 'r1', state: 'commented' }, { id: 'r2', state: 'commented' }]),
        reviewComments: () => cnbPage([{
          id: 'c1',
          body: 'c1',
          reply_to_comment_id: '0',
          commit_hash: HEAD,
          path: 'src/a.txt',
          subject_type: 'line',
          start_side: 'right',
          start_line: 1,
          end_side: 'right',
          end_line: 1,
        }]),
      },
    })

    const review = await readOk(providerWith(api, { maxReviewThreads: 1 }))

    expect(review.truncated).toBe(true)
    expect(review.threads).toHaveLength(1)
    // The second review was never read: the budget bounded the review page too.
    expect(api.callsTo('reviewComments')).toHaveLength(1)
  })
})

describe('readReview: comments and permissions', () => {
  it('marks viewerCanEdit only on the viewer’s own comments, and never viewerCanDelete', async () => {
    const api = await syntheticApi(await syntheticComments())

    const review = await readOk(providerWith(api))
    const byId = threadsById(review)

    expect(byId.get('c-root')!.comments[0]).toMatchObject({
      author: { login: 'alray', avatarUrl: null, bot: false },
      viewerCanEdit: true,
      viewerCanDelete: false,
      pending: false,
      url: null,
    })
    expect(byId.get('c-root')!.comments[1]).toMatchObject({
      author: { login: 'bob', avatarUrl: 'https://example.invalid/bob.png', bot: false },
      viewerCanEdit: false,
    })
    // `is_npc` is the bot flag.
    expect(byId.get('c-orphan')!.comments[0]!.author).toMatchObject({ login: 'carol', bot: true })
  })

  it('offers every decision to a viewer who is not the merge request author', async () => {
    const api = await syntheticApi(await syntheticComments(), { pull: { author: { username: 'bob' } } })

    const review = await readOk(providerWith(api))

    expect(review.reviewEvents).toEqual(['comment', 'approve', 'request-changes'])
    expect(review.viewerCanReview).toBe(true)
  })

  it('never reports a pending review, even when the reviews list holds none', async () => {
    const api = await syntheticApi(await syntheticComments(), { reviews: [] })

    const review = await readOk(providerWith(api))

    expect(review.pendingReview).toBeNull()
    expect(review.threads).toEqual([])
    // A pending review is invisible to the published list; do not invent comments for one.
    expect(api.callsTo('reviewComments')).toHaveLength(0)
  })
})

describe('readReview: staleness, bounds, and failures', () => {
  it('returns stale without reading reviews when the head moved', async () => {
    const api = new FakeCnbApi({ routes: await recordedPull1Review() })

    const result = await providerWith(api).readReview!(REF, 'f'.repeat(40), signal())

    expect(result).toEqual({
      code: 'stale',
      message: `the merge request head moved from ${'f'.repeat(40)} to ${HEAD}`,
    })
    api.assertNotCalled('reviews')
    api.assertNotCalled('reviewComments')
    api.assertNotCalled('user')
  })

  it('marks truncation and keeps the comments read when the budget cuts the read short', async () => {
    const comments: CnbReviewComment[] = ['c1', 'c2', 'c3'].map((id) => ({
      id,
      body: id,
      reply_to_comment_id: '0',
      commit_hash: HEAD,
      path: 'src/a.txt',
      subject_type: 'line',
      start_side: 'right',
      start_line: 1,
      end_side: 'right',
      end_line: 1,
    }))
    const api = await syntheticApi(comments)

    const review = await readOk(providerWith(api, { maxReviewThreads: 2 }))

    expect(review.truncated).toBe(true)
    expect(review.threads.map((thread) => thread.id)).toEqual(['c1', 'c2'])
  })

  it('reports an exact read as not truncated', async () => {
    const comments: CnbReviewComment[] = ['c1', 'c2', 'c3'].map((id) => ({
      id,
      body: id,
      reply_to_comment_id: '0',
      commit_hash: HEAD,
      path: 'src/a.txt',
      subject_type: 'line',
      start_side: 'right',
      start_line: 1,
      end_side: 'right',
      end_line: 1,
    }))
    const api = await syntheticApi(comments)

    const review = await readOk(providerWith(api, { maxReviewThreads: 3 }))

    expect(review.truncated).toBe(false)
    expect(review.threads).toHaveLength(3)
  })

  it('returns the transport failure code when a review comment page fails', async () => {
    const api = new FakeCnbApi({
      routes: await recordedPull1Review(),
      handlers: {
        reviewComments: async () => raiseForgeFailure('rate-limited', 'slow down', 429),
      },
    })

    const result = await providerWith(api).readReview!(REF, HEAD, signal())

    expect(result).toEqual({ code: 'rate-limited', message: 'slow down' })
  })

  it('declares writeReview once ticket 06 wires it', () => {
    const provider = providerWith(new FakeCnbApi({ routes: {} }))

    expect(provider.writeReview).toBeTypeOf('function')
  })
})
