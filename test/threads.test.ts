import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type {
  ChangeRequestRef,
  ForgeReviewWrite,
  ForgeReviewData,
  ForgeReviewThread,
} from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError } from '../src/api/failure.ts'
import type { CnbPull, CnbReview, CnbReviewComment, CnbUser } from '../src/api/types.ts'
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

/** The root comment of PR #1's recorded thread; it is also that review's id. */
const ROOT = '2131615522941120512'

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

/** Write a review and insist the provider declared the member (omission would be a contract change). */
async function writeReview(
  provider: ReturnType<typeof providerWith>,
  write: ForgeReviewWrite,
) {
  if (provider.writeReview === undefined) throw new Error('provider.writeReview is not wired')
  return provider.writeReview(REF, write, signal())
}

/** Read one review and insist it succeeded, so a failure prints its code and message. */
async function readOk(provider: ReturnType<typeof providerWith>, headSha = HEAD): Promise<ForgeReviewData> {
  const result = await provider.readReview!(REF, headSha, signal())
  if ('code' in result) throw new Error(`expected review data, got ${result.code}: ${result.message}`)
  return result
}

/** One thread addressed by its plain id, so a test need not brand its way through every lookup. */
function threadById(review: ForgeReviewData, id: string): ForgeReviewThread | undefined {
  return review.threads.find((thread) => (thread.id as string) === id)
}

/** The four recordings one review read of PR #1 needs, keyed by port method. */
async function recordedPull1() {
  return {
    pull: await fixture<CnbPull>('pull-1.json'),
    user: await fixture<CnbUser>('user.json'),
    reviews: await fixture<readonly CnbReview[]>('pull-1-reviews.json'),
    reviewComments: await fixture<readonly CnbReviewComment[]>(
      'pull-1-review-2131615522941120512-comments.json',
    ),
  }
}

/** A line comment on PR #1's file at the recorded head, for synthetics that do not need cnb's shape. */
function syntheticComment(
  id: string,
  author: string,
  body: string,
  overrides: Partial<CnbReviewComment> = {},
): CnbReviewComment {
  return {
    id,
    review_id: 'r1',
    review_state: 'commented',
    author: { username: author, nickname: author, is_npc: false },
    body,
    commit_hash: HEAD,
    path: 'src/a.txt',
    subject_type: 'line',
    start_side: 'right',
    start_line: 1,
    end_side: 'right',
    end_line: 1,
    reply_to_comment_id: '0',
    created_at: '2026-12-12T05:01:58Z',
    ...overrides,
  }
}

describe('writeReview: capabilities CNB does not have', () => {
  it.each<[string, ForgeReviewWrite]>([
    ['resolve a thread', { kind: 'resolve', headSha: HEAD, thread: ROOT as never, resolved: true }],
    ['unresolve a thread', { kind: 'resolve', headSha: HEAD, thread: ROOT as never, resolved: false }],
    ['delete a comment', { kind: 'delete-comment', headSha: HEAD, comment: ROOT as never }],
    [
      'add to a pending review',
      {
        kind: 'add-pending',
        headSha: HEAD,
        comment: { path: 'src/a.txt', side: 'R', startLine: 1, endLine: 1, body: 'pending' },
      },
    ],
    [
      'submit a pending review',
      { kind: 'submit-pending', headSha: HEAD, review: '1' as never, event: 'comment', body: 'review' },
    ],
    ['discard a pending review', { kind: 'discard-pending', headSha: HEAD, review: '1' as never }],
  ])('reports %s as unsupported without sending a request', async (_name, write) => {
    const api = new FakeCnbApi()

    const result = await writeReview(providerWith(api), write)

    expect(result).toMatchObject({ ok: false, code: 'unsupported' })
    expect(result.ok === false && result.message).toMatch(/no request/i)
    expect(api.calls).toHaveLength(0)
  })

  it('reports a pending reply as unsupported without sending a request', async () => {
    const api = new FakeCnbApi()

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body: 'pending reply',
      pending: true,
    })

    expect(result).toMatchObject({ ok: false, code: 'unsupported' })
    expect(result.ok === false && result.message).toMatch(/pending/i)
    expect(api.calls).toHaveLength(0)
  })
})

describe('writeReview: reply', () => {
  it('posts once with the resolved review id and the thread root, then reads back inside the same thread', async () => {
    const recorded = await recordedPull1()
    const comments = [...recorded.reviewComments]
    const replyFixture = await fixture<CnbReviewComment>('write-reply-201.json')
    const body = 'reply from the panel, inside the recorded thread'
    const api = new FakeCnbApi({
      handlers: {
        pull: () => recorded.pull,
        user: () => recorded.user,
        reviews: () => cnbPage(recorded.reviews),
        reviewComments: () => cnbPage(comments),
        replyToReviewComment: (_signal, _slug, _number, reviewId: string, sentBody: string, replyTo: string) => {
          const saved = {
            ...replyFixture,
            review_id: reviewId,
            reply_to_comment_id: replyTo,
            body: sentBody,
            commit_hash: HEAD,
            path: 'src/a.txt',
            created_at: '2026-12-12T05:10:00Z',
          }
          comments.push(saved)
          return saved
        },
      },
    })
    const provider = providerWith(api)

    const result = await writeReview(provider, {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body,
      pending: false,
    })

    expect(result).toStrictEqual({ ok: true })
    expect(api.callsTo('replyToReviewComment')).toHaveLength(1)
    // The route is the owning review's id; `reply_to_comment_id` is the thread id (the root comment's id).
    expect(api.callsTo('replyToReviewComment')[0]?.args).toStrictEqual([
      'alray-lab/dsh-lab',
      1,
      ROOT,
      body,
      ROOT,
    ])
    const review = await readOk(provider)
    const thread = threadById(review, ROOT)
    expect(thread).toBeDefined()
    expect(thread!.comments.map((comment) => comment.body)).toEqual([
      'published inline',
      'thread reply via API',
      body,
    ])
  })

  it('resolves the owning review id from the comments page, not from the comment id', async () => {
    const pull = await fixture<CnbPull>('pull-1.json')
    const api = new FakeCnbApi({
      handlers: {
        pull: () => pull,
        reviews: () => cnbPage([
          { id: 'r1', state: 'commented' },
          { id: 'r2', state: 'commented' },
        ]),
        reviewComments: (_signal, _slug, _number, reviewId: string) =>
          cnbPage(reviewId === 'r1'
            ? [syntheticComment('c1', 'alray', 'root one', { review_id: 'r1' })]
            : [syntheticComment('c2', 'alray', 'root two', { review_id: 'r2' })]),
        replyToReviewComment: () => ({ id: 'saved-reply' }),
      },
    })
    const provider = providerWith(api)

    const result = await writeReview(provider, {
      kind: 'reply',
      headSha: HEAD,
      thread: 'c2' as never,
      body: 'second review reply',
      pending: false,
    })

    expect(result).toStrictEqual({ ok: true })
    expect(api.callsTo('replyToReviewComment')[0]?.args).toStrictEqual([
      'alray-lab/dsh-lab',
      1,
      'r2',
      'second review reply',
      'c2',
    ])
    expect(api.callsTo('reviewComments')).toHaveLength(2)
  })
})

describe('writeReview: edit-comment', () => {
  /** A fake whose comment page can be edited in place, so `readReview` observes the new body. */
  async function editableApi() {
    const recorded = await recordedPull1()
    let comments = [
      ...recorded.reviewComments,
      syntheticComment('other-comment', 'bob', 'a comment the viewer did not write'),
    ]
    const editFixture = await fixture<CnbReviewComment>('write-edit-review-comment-200.json')
    const refused = 'forbidden to edit a review comment written by another account'
    const api = new FakeCnbApi({
      handlers: {
        pull: () => recorded.pull,
        user: () => recorded.user,
        reviews: () => cnbPage(recorded.reviews),
        reviewComments: () => cnbPage(comments),
        editReviewComment: (
          _signal,
          _slug,
          _number,
          reviewId: string,
          commentId: string,
          body: string,
        ) => {
          const target = comments.find((comment) => comment.id === commentId)
          if (target === undefined) throw new Error(`unknown comment ${commentId}`)
          if (target.author?.username !== 'alray') {
            throw new CnbApiError('failed', refused, { status: 403, errcode: 2003024, errmsg: refused })
          }
          comments = comments.map((comment) => comment.id === commentId ? { ...comment, body } : comment)
          // CNB's PATCH answer is degraded; thread synthesis must never be fed from it.
          return { ...editFixture, id: commentId, review_id: reviewId, body, review_state: '', diff_hunk: null }
        },
      },
    })
    return { api }
  }

  it('edits the viewer’s own comment once and reads the new body back in the same thread', async () => {
    const { api } = await editableApi()
    const provider = providerWith(api)
    const body = 'edited body from the panel'

    const result = await writeReview(provider, {
      kind: 'edit-comment',
      headSha: HEAD,
      comment: ROOT as never,
      body,
    })

    expect(result).toStrictEqual({ ok: true })
    expect(api.callsTo('editReviewComment')).toHaveLength(1)
    expect(api.callsTo('editReviewComment')[0]?.args).toStrictEqual([
      'alray-lab/dsh-lab',
      1,
      ROOT,
      ROOT,
      body,
    ])
    const review = await readOk(provider)
    const thread = threadById(review, ROOT)
    expect(thread!.comments[0]!.body).toBe(body)
    expect(thread!.comments[0]!.viewerCanEdit).toBe(true)
    // The other account's comment is readable but not editable by the viewer.
    const other = threadById(review, 'other-comment')
    expect(other!.comments[0]).toMatchObject({
      author: { login: 'bob' },
      viewerCanEdit: false,
    })
  })

  it('preserves the server’s refusal verbatim when the comment belongs to another account', async () => {
    const { api } = await editableApi()
    const provider = providerWith(api)

    const result = await writeReview(provider, {
      kind: 'edit-comment',
      headSha: HEAD,
      comment: 'other-comment' as never,
      body: 'not mine to edit',
    })

    expect(result).toStrictEqual({
      ok: false,
      code: 'failed',
      message: 'forbidden to edit a review comment written by another account',
    })
    expect(api.callsTo('editReviewComment')).toHaveLength(1)
  })
})

describe('writeReview: head guard, unknown ids, and read bounds', () => {
  it('returns stale without resolving or writing once the head moved', async () => {
    const api = new FakeCnbApi({ routes: { pull: await fixture<CnbPull>('pull-1.json') } })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: 'd'.repeat(40),
      thread: ROOT as never,
      body: 'stale reply',
      pending: false,
    })

    expect(result).toMatchObject({ ok: false, code: 'stale' })
    expect(result.ok === false && result.message).toContain('d'.repeat(40))
    // Exactly one read (the head probe); no review walk and no write.
    expect(api.calls).toHaveLength(1)
    expect(api.assertNotCalled('reviews').assertNotCalled('replyToReviewComment').calls).toHaveLength(1)
  })

  it('fails with a precise message and sends no write when the thread id is unknown', async () => {
    const recorded = await recordedPull1()
    const api = new FakeCnbApi({
      routes: recorded,
      handlers: {
        replyToReviewComment: () => {
          throw new Error('an unknown thread must send no reply')
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: 'unknown-thread' as never,
      body: 'nowhere',
      pending: false,
    })

    expect(result).toMatchObject({ ok: false, code: 'failed' })
    const message = result.ok === false ? result.message : ''
    expect(message).toContain('"unknown-thread"')
    expect(message).toMatch(/has no thread/)
    expect(message).toMatch(/refusing to write/)
    expect(api.callsTo('replyToReviewComment')).toHaveLength(0)
    // The bounded walk read the one published review and its comment page, then stopped.
    expect(api.callsTo('reviews')).toHaveLength(1)
    expect(api.callsTo('reviewComments')).toHaveLength(1)
  })

  it('reports a comment beyond the read budget as failed, not as an invented write target', async () => {
    const pull = await fixture<CnbPull>('pull-1.json')
    const comments = [
      syntheticComment('c1', 'alray', 'first'),
      syntheticComment('c2', 'alray', 'second'),
    ]
    const api = new FakeCnbApi({
      handlers: {
        pull: () => pull,
        reviews: () => cnbPage([{ id: 'r1', state: 'commented' }]),
        reviewComments: () => cnbPage(comments),
        replyToReviewComment: () => {
          throw new Error('a bounded-out comment must send no reply')
        },
      },
    })

    const result = await writeReview(providerWith(api, { maxReviewThreads: 1 }), {
      kind: 'reply',
      headSha: HEAD,
      thread: 'c2' as never,
      body: 'out of budget',
      pending: false,
    })

    expect(result).toMatchObject({ ok: false, code: 'failed' })
    expect(result.ok === false && result.message).toMatch(/first 1 review comments/)
    expect(api.callsTo('replyToReviewComment')).toHaveLength(0)
  })
})

describe('writeReview: failure classification', () => {
  it('reports an ambiguous answer as unknown and never retries the write', async () => {
    const recorded = await recordedPull1()
    const message = 'CNB request failed with HTTP 503'
    const api = new FakeCnbApi({
      routes: recorded,
      handlers: {
        replyToReviewComment: () => {
          throw new CnbApiError('failed', message, { status: 503 })
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body: 'maybe saved',
      pending: false,
    })

    expect(result).toStrictEqual({ ok: false, code: 'unknown', message })
    expect(api.callsTo('replyToReviewComment')).toHaveLength(1)
  })

  it('reports a transport failure with no status as unknown and never retries', async () => {
    const recorded = await recordedPull1()
    const message = 'CNB request timed out after 1000ms'
    const api = new FakeCnbApi({
      routes: recorded,
      handlers: {
        editReviewComment: () => {
          throw new CnbApiError('unavailable', message)
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'edit-comment',
      headSha: HEAD,
      comment: ROOT as never,
      body: 'maybe saved',
    })

    expect(result).toStrictEqual({ ok: false, code: 'unknown', message })
    expect(api.callsTo('editReviewComment')).toHaveLength(1)
  })

  it('preserves a definite refusal from the write route verbatim as failed', async () => {
    const recorded = await recordedPull1()
    const errmsg = 'pull review comment body is mandatory'
    const api = new FakeCnbApi({
      routes: recorded,
      handlers: {
        replyToReviewComment: () => {
          throw new CnbApiError('failed', errmsg, { status: 400, errcode: 2000088, errmsg })
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body: '',
      pending: false,
    })

    expect(result).toStrictEqual({ ok: false, code: 'failed', message: errmsg })
    expect(api.callsTo('replyToReviewComment')).toHaveLength(1)
  })

  it('preserves the recorded 404 from the head read verbatim as failed, without writing', async () => {
    const error = await fixture<{ errcode: number; errmsg: string }>('error-pull-not-found-404.json')
    const api = new FakeCnbApi({
      handlers: {
        pull: () => {
          throw new CnbApiError('not-found', error.errmsg, {
            status: 404,
            errcode: error.errcode,
            errmsg: error.errmsg,
          })
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body: 'nowhere',
      pending: false,
    })

    expect(result).toStrictEqual({ ok: false, code: 'failed', message: 'pull not found' })
    expect(api.callsTo('replyToReviewComment')).toHaveLength(0)
  })

  it('reports a failed comment walk as failed, not unknown, because no write was sent', async () => {
    const pull = await fixture<CnbPull>('pull-1.json')
    const api = new FakeCnbApi({
      routes: { pull },
      handlers: {
        reviews: async () => raiseForgeFailure('rate-limited', 'too many requests', 429),
        replyToReviewComment: () => {
          throw new Error('a failed comment walk must send no reply')
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body: 'not sent',
      pending: false,
    })

    expect(result).toStrictEqual({ ok: false, code: 'failed', message: 'too many requests' })
    expect(api.callsTo('replyToReviewComment')).toHaveLength(0)
  })

  it('reports a missing token as failed with the sign-in hint and touches no transport', async () => {
    const api = new FakeCnbApi()

    const result = await writeReview(
      providerWith(api, { resolveToken: async () => undefined }),
      { kind: 'reply', headSha: HEAD, thread: ROOT as never, body: 'not sent', pending: false },
    )

    expect(result).toMatchObject({ ok: false, code: 'failed' })
    expect(result.ok === false && result.message).toContain('cnb login')
    expect(api.calls).toHaveLength(0)
  })

  it('reports a rejected token on the head read as failed, because the result has no unauthenticated', async () => {
    const api = new FakeCnbApi({
      handlers: {
        pull: () => {
          throw new CnbApiError('unauthenticated', 'bad credentials', { status: 401 })
        },
      },
    })

    const result = await writeReview(providerWith(api), {
      kind: 'reply',
      headSha: HEAD,
      thread: ROOT as never,
      body: 'not sent',
      pending: false,
    })

    expect(result).toStrictEqual({ ok: false, code: 'failed', message: 'bad credentials' })
    expect(api.callsTo('replyToReviewComment')).toHaveLength(0)
  })
})
