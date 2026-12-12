import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { ChangeRequestRef, ForgeLineComment } from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError } from '../src/api/failure.ts'
import { createProvider, type ProviderDeps } from '../src/provider.ts'
import { FakeCnbApi } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

/** A fixture is a recorded response; tests never edit one. */
async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8')) as T
}

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' } as const

/** The sandbox merge request every write recording was taken against. */
const REF: ChangeRequestRef = { repository: REPOSITORY, number: 1 }

/** PR #1's head in `pull-1.json`; a write must name exactly this commit. */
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

describe('addComment', () => {
  it('posts the conversation comment once and resolves undefined', async () => {
    const created = await fixture<{ id: string }>('write-comment-201.json')
    const api = new FakeCnbApi({ routes: { createConversationComment: created } })
    const provider = providerWith(api)

    const failure = await provider.addComment!(REF, 'a comment from the panel', signal())

    expect(failure).toBeUndefined()
    expect(api.callsTo('createConversationComment')).toHaveLength(1)
    expect(api.callsTo('createConversationComment')[0]?.args).toStrictEqual([
      'alray-lab/dsh-lab',
      1,
      'a comment from the panel',
    ])
  })

  it('reports a 403 as failed with cnb\'s own text, and never retries', async () => {
    // SPEC:100 — a write 403 is a capability refusal, not a rejected credential; only 401 is unauthenticated.
    const errmsg = 'Forbidden: you cannot comment on this merge request'
    const api = new FakeCnbApi({
      handlers: {
        createConversationComment: () => {
          throw new CnbApiError('failed', errmsg, { status: 403 })
        },
      },
    })
    const provider = providerWith(api)

    const failure = await provider.addComment!(REF, 'rejected', signal())

    expect(failure).toStrictEqual({ code: 'failed', message: errmsg })
    expect(api.callsTo('createConversationComment')).toHaveLength(1)
  })

  it('keeps 401 as unauthenticated, and never retries', async () => {
    const message = 'bad credentials'
    const api = new FakeCnbApi({
      handlers: {
        createConversationComment: () => {
          throw new CnbApiError('unauthenticated', message, { status: 401 })
        },
      },
    })
    const provider = providerWith(api)

    const failure = await provider.addComment!(REF, 'rejected', signal())

    expect(failure).toStrictEqual({ code: 'unauthenticated', message })
    expect(api.callsTo('createConversationComment')).toHaveLength(1)
  })

  it('reports a transport timeout as unknown, never as failed, and never retries', async () => {
    const message = 'CNB request timed out after 1000ms'
    const api = new FakeCnbApi({
      handlers: {
        createConversationComment: () => {
          throw new CnbApiError('unavailable', message)
        },
      },
    })
    const provider = providerWith(api)

    const failure = await provider.addComment!(REF, 'maybe saved', signal())

    // A request that may have reached the host is never called failed: the caller must check before retrying.
    expect(failure).toStrictEqual({ code: 'unknown', message })
    expect(api.callsTo('createConversationComment')).toHaveLength(1)
  })

  it('reports a 5xx as unknown with the host\'s text, and never retries', async () => {
    const errmsg = 'internal server error'
    const api = new FakeCnbApi({
      handlers: {
        createConversationComment: () => {
          throw new CnbApiError('failed', errmsg, { status: 502 })
        },
      },
    })
    const provider = providerWith(api)

    const failure = await provider.addComment!(REF, 'maybe saved', signal())

    expect(failure).toStrictEqual({ code: 'unknown', message: errmsg })
    expect(api.callsTo('createConversationComment')).toHaveLength(1)
  })

  it('reports a definite refusal as failed with cnb\'s errmsg verbatim', async () => {
    const errmsg = 'invalid HTTP body, EOF'
    const api = new FakeCnbApi({
      handlers: {
        createConversationComment: () => {
          throw new CnbApiError('failed', errmsg, { status: 400, errcode: 2000006, errmsg })
        },
      },
    })
    const provider = providerWith(api)

    const failure = await provider.addComment!(REF, 'rejected', signal())

    expect(failure).toStrictEqual({ code: 'failed', message: errmsg })
    expect(api.callsTo('createConversationComment')).toHaveLength(1)
  })

  it('reports a missing token as unauthenticated without touching the transport', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith(api, { resolveToken: async () => undefined })

    const failure = await provider.addComment!(REF, 'not sent', signal())

    expect(failure?.code).toBe('unauthenticated')
    expect(failure?.message).toContain('cnb login')
    expect(api.calls).toHaveLength(0)
  })
})

/** A review request whose comments exercise both diff sides and a line range. */
function requestOf(overrides: { readonly event?: 'approve' | 'request-changes'; readonly comments?: readonly ForgeLineComment[] } = {}) {
  return {
    kind: 'review' as const,
    headSha: HEAD,
    event: overrides.event ?? 'approve',
    body: 'ship it after these two',
    comments: overrides.comments ?? [
      {
        path: 'src/a.txt',
        side: 'R' as const,
        startLine: 1,
        endLine: 2,
        body: 'new side',
      },
      {
        path: 'src/b.txt',
        side: 'L' as const,
        startLine: 1,
        endLine: 1,
        body: 'old side',
      },
    ],
  }
}

describe('submitReview: head guard', () => {
  it('returns stale and sends no write once the head moved', async () => {
    const pull = await fixture('pull-1.json')
    const api = new FakeCnbApi({
      routes: { pull },
      handlers: {
        submitReview: () => {
          throw new Error('a stale review must send no write request')
        },
      },
    })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, {
      kind: 'comment',
      headSha: 'd'.repeat(40),
      comment: { path: 'src/a.txt', side: 'R', startLine: 1, endLine: 1, body: 'stale' },
    }, signal())

    expect(result).toMatchObject({ ok: false, code: 'stale' })
    expect(result.ok === false && result.message).toContain('d'.repeat(40))
    expect(api.assertNotCalled('submitReview').callsTo('submitReview')).toHaveLength(0)
    // Exactly one read: the head probe. No write was attempted after it.
    expect(api.calls).toHaveLength(1)
  })
})

describe('submitReview: kind comment', () => {
  it('publishes one inline comment as event comment with an empty body', async () => {
    const pull = await fixture('pull-1.json')
    const created = await fixture<{ id: string }>('write-review-inline-line-201.json')
    const api = new FakeCnbApi({ routes: { pull, submitReview: created } })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, {
      kind: 'comment',
      headSha: HEAD,
      comment: { path: 'src/a.txt', side: 'R', startLine: 1, endLine: 2, body: 'published inline' },
    }, signal())

    expect(result).toStrictEqual({
      ok: true,
      url: `https://cnb.cool/alray-lab/dsh-lab/-/pulls/1#review-${created.id}`,
    })
    expect(api.callsTo('submitReview')).toHaveLength(1)
    expect(api.callsTo('submitReview')[0]?.args).toStrictEqual([
      'alray-lab/dsh-lab',
      1,
      {
        event: 'comment',
        // CNB rejects an empty or whitespace-only review body; a zero-width space renders as empty (verified live).
        body: '\u200b',
        comments: [
          {
            path: 'src/a.txt',
            start_line: 1,
            end_line: 2,
            start_side: 'right',
            end_side: 'right',
            body: 'published inline',
            subject_type: 'line',
          },
        ],
      },
    ])
  })
})

describe('submitReview: kind review', () => {
  it.each([
    ['approve', 'approve'],
    ['request-changes', 'request_changes'],
  ] as const)('maps %s to event %s and sends every line comment', async (event, cnbEvent) => {
    const pull = await fixture('pull-1.json')
    const created = await fixture<{ id: string }>('write-review-body-only-201.json')
    const api = new FakeCnbApi({ routes: { pull, submitReview: created } })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, requestOf({ event }), signal())

    expect(result).toStrictEqual({
      ok: true,
      url: `https://cnb.cool/alray-lab/dsh-lab/-/pulls/1#review-${created.id}`,
    })
    expect(api.callsTo('submitReview')).toHaveLength(1)
    expect(api.callsTo('submitReview')[0]?.args).toStrictEqual([
      'alray-lab/dsh-lab',
      1,
      {
        event: cnbEvent,
        body: 'ship it after these two',
        comments: [
          {
            path: 'src/a.txt',
            start_line: 1,
            end_line: 2,
            start_side: 'right',
            end_side: 'right',
            body: 'new side',
            subject_type: 'line',
          },
          {
            path: 'src/b.txt',
            start_line: 1,
            end_line: 1,
            start_side: 'left',
            end_side: 'left',
            body: 'old side',
            subject_type: 'line',
          },
        ],
      },
    ])
  })

  it('substitutes the smallest body cnb accepts when the review summary is empty', async () => {
    const pull = await fixture('pull-1.json')
    const created = await fixture<{ id: string }>('write-review-body-only-201.json')
    const api = new FakeCnbApi({ routes: { pull, submitReview: created } })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, { ...requestOf(), body: '' }, signal())

    expect(result.ok).toBe(true)
    const submission = api.callsTo('submitReview')[0]?.args[2] as Record<string, unknown>
    // CNB rejects an empty or whitespace-only review body; U+200B renders blank (verified live).
    expect(submission.body).toBe('\u200b')
  })

  it('omits comments when the review carries none, so cnb needs no subject_type', async () => {
    const pull = await fixture('pull-1.json')
    const created = await fixture<{ id: string }>('write-review-body-only-201.json')
    const api = new FakeCnbApi({ routes: { pull, submitReview: created } })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, requestOf({ comments: [] }), signal())

    expect(result.ok).toBe(true)
    const submission = api.callsTo('submitReview')[0]?.args[2] as Record<string, unknown>
    expect(submission).toStrictEqual({ event: 'approve', body: 'ship it after these two' })
  })
})

describe('submitReview: failures', () => {
  it.each([
    'error-review-approve-self-403.json',
    'error-review-request-changes-self-403.json',
  ])('preserves the self-approval 403 from %s verbatim as failed', async (name) => {
    const pull = await fixture('pull-1.json')
    const error = await fixture<{ errcode: number; errmsg: string }>(name)
    const api = new FakeCnbApi({
      routes: { pull },
      handlers: {
        submitReview: () => {
          throw new CnbApiError('failed', error.errmsg, {
            status: 403,
            errcode: error.errcode,
            errmsg: error.errmsg,
          })
        },
      },
    })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, requestOf(), signal())

    // The server's own wording is the message: never softened, never reworded, never retried.
    expect(result).toStrictEqual({
      ok: false,
      code: 'failed',
      message: 'forbidden to approve pull request created by your own NPC',
    })
    expect(api.callsTo('submitReview')).toHaveLength(1)
  })

  it('preserves the live empty-body refusal verbatim as failed', async () => {
    const pull = await fixture('pull-1.json')
    const error = await fixture<{ errcode: number; errmsg: string }>('error-review-body-mandatory-400.json')
    const api = new FakeCnbApi({
      routes: { pull },
      handlers: {
        submitReview: () => {
          throw new CnbApiError('failed', error.errmsg, {
            status: 400,
            errcode: error.errcode,
            errmsg: error.errmsg,
          })
        },
      },
    })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, requestOf(), signal())

    expect(result).toStrictEqual({
      ok: false,
      code: 'failed',
      message: 'pull review body is mandatory',
    })
    expect(api.callsTo('submitReview')).toHaveLength(1)
  })

  it('reports an ambiguous 5xx as unknown and never retries', async () => {
    const pull = await fixture('pull-1.json')
    const message = 'CNB request failed with HTTP 503'
    const api = new FakeCnbApi({
      routes: { pull },
      handlers: {
        submitReview: () => {
          throw new CnbApiError('failed', message, { status: 503 })
        },
      },
    })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, requestOf(), signal())

    expect(result).toStrictEqual({ ok: false, code: 'unknown', message })
    expect(api.callsTo('submitReview')).toHaveLength(1)
  })

  it('reports a rejected token on the head read as failed, because ForgeReviewResult has no unauthenticated', async () => {
    const message = 'bad credentials'
    const api = new FakeCnbApi({
      handlers: {
        pull: () => {
          throw new CnbApiError('unauthenticated', message, { status: 401 })
        },
      },
    })
    const provider = providerWith(api)

    const result = await provider.submitReview!(REF, requestOf(), signal())

    expect(result).toStrictEqual({ ok: false, code: 'failed', message })
    expect(api.assertNotCalled('submitReview').callsTo('submitReview')).toHaveLength(0)
  })
})
