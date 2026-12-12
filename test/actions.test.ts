/**
 * Ticket 07: merge, close/reopen, and review requests through the provider.
 *
 * Everything is asserted at the `ForgeProvider` seam against the fixture-driven `CnbApi` fake, the
 * project's only testable seam. Recordings under `test/fixtures/` are verbatim live CNB responses: `pull-2.json`
 * is the reserved ticket-07 request, and `write-*`/`error-*` are the write-path probes recorded on throwaway
 * requests #3/#4/#5 (see `.scratch/cnb-forge-provider/research/01-cnb-api.md` §8). The shape is what the mapping
 * depends on; the `number` field of a recorded response does not change the behaviour under test.
 */

import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type {
  ChangeRequestRef,
  ForgeActionFailure,
  ForgeReviewersRequest,
  MergeRequest,
} from '@deepseek-ai/dsh-experimental-forge'

import { CnbApiError } from '../src/api/failure.ts'
import type { CnbPull } from '../src/api/types.ts'
import { createProvider, type ProviderDeps } from '../src/provider.ts'
import { FakeCnbApi } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8')) as T
}

const REPOSITORY = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' } as const

/** Reserved for ticket 07: close -> reopen -> merge, and never touched by another ticket. */
const REF: ChangeRequestRef = { repository: REPOSITORY, number: 2 }

/** The head PR #2 reported when `pull-2.json` was recorded. */
const HEAD_SHA = 'af489edb823c4e7005e4134acd0f155545cea682'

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

/** The merge request fixture, optionally changed so a scenario can choose reviewers or a title. */
async function pull2(overrides: Partial<CnbPull> = {}): Promise<CnbPull> {
  return { ...(await fixture<CnbPull>('pull-2.json')), ...overrides }
}

/** The body the provider sent on its one `mergePull` call, or undefined when it sent none. */
function mergeBody(api: FakeCnbApi): unknown {
  const call = api.callsTo('mergePull')[0]
  return call?.args[2]
}

/** One recorded CNB refusal: the `errcode`/`errmsg` pair `http.ts` turns into a thrown error. */
async function refusal(name: string): Promise<{ errcode: number; errmsg: string }> {
  return fixture<{ errcode: number; errmsg: string }>(name)
}

function actionFailureOf(failure: ForgeActionFailure | undefined): ForgeActionFailure {
  if (failure === undefined) throw new Error('expected an action failure, got success')
  return failure
}

describe('merge: the head guard', () => {
  it('merges with the requested style and the merge request title when the head still matches', async () => {
    const api = new FakeCnbApi({
      routes: {
        pull: await pull2(),
        mergePull: await fixture('write-merge-squash-200.json'),
      },
    })
    const provider = providerWith(api)

    const failure = await provider.merge(REF, { method: 'squash', headSha: HEAD_SHA }, signal())

    expect(failure).toBeUndefined()
    // cnb requires both `merge_style` and `commit_title`; the title is the only honest one we hold.
    expect(mergeBody(api)).toEqual({
      merge_style: 'squash',
      commit_title: 'chore: ticket 07 fixture anchor',
    })
    expect(api.callsTo('mergePull')).toHaveLength(1)
  })

  it('sends no merge at all when the head is no longer the commit the user saw', async () => {
    const api = new FakeCnbApi({
      routes: {
        pull: await pull2(),
        mergePull: await fixture('write-merge-squash-200.json'),
      },
    })
    const provider = providerWith(api)

    const failure = actionFailureOf(await provider.merge(
      REF,
      { method: 'squash', headSha: 'b'.repeat(40) },
      signal(),
    ))

    expect(failure.code).toBe('stale')
    // The stale answer names both commits so the panel can explain the refresh.
    expect(failure.message).toContain('b'.repeat(40))
    expect(failure.message).toContain(HEAD_SHA)
    // The decisive assertion: the guard refuses before the write, it does not merge and apologise.
    expect(api.callsTo('mergePull')).toHaveLength(0)
    expect(api.callsTo('pull')).toHaveLength(1)
  })

  it('honours merge, squash, and rebase as CNB merge styles', async () => {
    const fixtures: readonly [MergeRequest['method'], string][] = [
      ['merge', 'write-merge-style-merge-200.json'],
      ['squash', 'write-merge-squash-200.json'],
      ['rebase', 'write-merge-style-rebase-200.json'],
    ]
    for (const [method, recorded] of fixtures) {
      const api = new FakeCnbApi({
        routes: { pull: await pull2(), mergePull: await fixture(recorded) },
      })

      const failure = await providerWith(api).merge(REF, { method, headSha: HEAD_SHA }, signal())

      expect(failure).toBeUndefined()
      expect(mergeBody(api)).toEqual({
        merge_style: method,
        commit_title: 'chore: ticket 07 fixture anchor',
      })
    }
  })

  it('reports a read failure before the write as failed, keeping CNB\'s own text', async () => {
    const body = await refusal('error-pull-not-found-404.json')
    const api = new FakeCnbApi({
      handlers: {
        pull: async () => {
          throw new CnbApiError('failed', body.errmsg, { status: 404 })
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure).toEqual({ code: 'failed', message: 'pull not found' })
    expect(api.callsTo('mergePull')).toHaveLength(0)
  })

  it('refuses to merge a merge request that reports no head, instead of crashing', async () => {
    const pull = await pull2()
    const { head: _head, ...headless } = pull
    const api = new FakeCnbApi({
      routes: { pull: headless as CnbPull, mergePull: await fixture('write-merge-squash-200.json') },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('head')
    // No head can be confirmed, so the only honest answer is a refusal before the write.
    expect(api.callsTo('mergePull')).toHaveLength(0)
  })
})

describe('merge: server refusals', () => {
  /** A guard that passes, so the refusal under test is the merge's own answer. */
  async function guardRoutes() {
    return { pull: await pull2() }
  }

  it('preserves the 409 "the pull has been closed" text and does not retry', async () => {
    const body = await refusal('error-merge-on-closed-409.json')
    const api = new FakeCnbApi({
      routes: await guardRoutes(),
      handlers: {
        mergePull: async () => {
          throw new CnbApiError('failed', body.errmsg, { status: 409, errcode: body.errcode, errmsg: body.errmsg })
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure).toEqual({ code: 'failed', message: 'the pull has been closed' })
    // One attempt, never a retry loop: a retried merge would be a second merge request.
    expect(api.callsTo('mergePull')).toHaveLength(1)
  })

  it('preserves the 409 "the pull can not merge yet" text', async () => {
    const body = await refusal('error-merge-conflicting-409.json')
    const api = new FakeCnbApi({
      routes: await guardRoutes(),
      handlers: {
        mergePull: async () => {
          throw new CnbApiError('failed', body.errmsg, { status: 409, errcode: body.errcode, errmsg: body.errmsg })
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure).toEqual({ code: 'failed', message: 'the pull can not merge yet' })
    expect(api.callsTo('mergePull')).toHaveLength(1)
  })

  it('lets a 400 body through verbatim: an empty title makes CNB say "commit_title is required"', async () => {
    const body = await refusal('error-merge-missing-commit_title-400.json')
    const api = new FakeCnbApi({
      routes: { pull: await pull2({ title: '' }) },
      handlers: {
        mergePull: async (_signal, _slug, _number, request: { commit_title: string }) => {
          if (request.commit_title.length === 0) {
            throw new CnbApiError('failed', body.errmsg, { status: 400, errcode: body.errcode, errmsg: body.errmsg })
          }
          return { merged: true }
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    // The honest title default can be empty; the server names the missing field, and we do not invent one.
    expect(mergeBody(api)).toEqual({ merge_style: 'squash', commit_title: '' })
    expect(failure).toEqual({ code: 'failed', message: 'commit_title is required' })
  })

  it('reports a 403 as failed with CNB\'s wording, not as unauthenticated', async () => {
    const body = await refusal('error-review-approve-self-403.json')
    const api = new FakeCnbApi({
      routes: await guardRoutes(),
      handlers: {
        mergePull: async () => {
          throw new CnbApiError('failed', body.errmsg, { status: 403, errcode: body.errcode, errmsg: body.errmsg })
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure).toEqual({
      code: 'failed',
      message: 'forbidden to approve pull request created by your own NPC',
    })
  })

  it('reports a rejected credential as unauthenticated', async () => {
    const api = new FakeCnbApi({
      routes: await guardRoutes(),
      handlers: {
        mergePull: async () => {
          throw new CnbApiError('unauthenticated', 'bad credentials', { status: 401 })
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure.code).toBe('unauthenticated')
  })

  it('says unauthenticated and sends nothing when no token is configured', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith(api, { resolveToken: async () => undefined })

    const failure = actionFailureOf(await provider.merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure.code).toBe('unauthenticated')
    expect(failure.message).toContain('cnb login')
    expect(api.calls).toHaveLength(0)
  })

  it('reports an ambiguous outcome as unknown and never retries', async () => {
    const api = new FakeCnbApi({
      routes: await guardRoutes(),
      handlers: {
        // The transport timed out after the request was written: CNB may or may not have merged it.
        mergePull: async () => {
          throw new CnbApiError('unavailable', 'CNB request timed out after 1000ms')
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure.code).toBe('unknown')
    expect(failure.message).toContain('may have been merged')
    expect(api.callsTo('mergePull')).toHaveLength(1)
  })

  it('reports a 200 that says merged:false as failed with the host message', async () => {
    const api = new FakeCnbApi({
      routes: await guardRoutes(),
      handlers: {
        mergePull: async () => ({ merged: false, message: 'the source branch has no new commits' }),
      },
    })

    const failure = actionFailureOf(await providerWith(api).merge(
      REF,
      { method: 'squash', headSha: HEAD_SHA },
      signal(),
    ))

    expect(failure).toEqual({ code: 'failed', message: 'the source branch has no new commits' })
  })
})

describe('changeState: close and reopen', () => {
  it('closes with {"state":"closed"} and confirms the state by reading the merge request back', async () => {
    const api = new FakeCnbApi({
      routes: {
        patchPull: await fixture('write-patch-close-200.json'),
        pull: await fixture('write-patch-close-200.json'),
      },
    })

    const failure = await providerWith(api).changeState!(REF, 'close', signal())

    expect(failure).toBeUndefined()
    expect(api.callsTo('patchPull')[0]?.args[2]).toEqual({ state: 'closed' })
    // Read the state back instead of trusting the PATCH echo alone: one write, one read.
    expect(api.callsTo('patchPull')).toHaveLength(1)
    expect(api.callsTo('pull')).toHaveLength(1)
  })

  it('reopens with {"state":"open"} and confirms the state by reading the merge request back', async () => {
    const api = new FakeCnbApi({
      routes: {
        patchPull: await fixture('write-patch-reopen-200.json'),
        pull: await fixture('write-patch-reopen-200.json'),
      },
    })

    const failure = await providerWith(api).changeState!(REF, 'reopen', signal())

    expect(failure).toBeUndefined()
    expect(api.callsTo('patchPull')[0]?.args[2]).toEqual({ state: 'open' })
    expect(api.callsTo('pull')).toHaveLength(1)
  })

  it('fails with the observed state when CNB did not apply the close', async () => {
    const api = new FakeCnbApi({
      routes: {
        // The write echoed a close, but the authoritative read still reports the request open.
        patchPull: await fixture('write-patch-close-200.json'),
        pull: await pull2({ state: 'open' }),
      },
    })

    const failure = actionFailureOf(await providerWith(api).changeState!(REF, 'close', signal()))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('open')
    expect(failure.message).toContain('refresh')
  })

  it('reports a state change CNB refuses, keeping its text', async () => {
    const body = await refusal('error-patch-state-invalid-400.json')
    const api = new FakeCnbApi({
      handlers: {
        patchPull: async () => {
          throw new CnbApiError('failed', body.errmsg, { status: 400 })
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).changeState!(REF, 'close', signal()))

    expect(failure).toEqual({ code: 'failed', message: 'bad request' })
    expect(api.callsTo('pull')).toHaveLength(0)
  })

  it('refuses ready and draft without sending a request, because is_wip is read-only', async () => {
    const api = new FakeCnbApi()
    const provider = providerWith(api)

    const ready = actionFailureOf(await provider.changeState!(REF, 'ready', signal()))
    const draft = actionFailureOf(await provider.changeState!(REF, 'draft', signal()))

    for (const failure of [ready, draft]) {
      expect(failure.code).toBe('failed')
      expect(failure.message).toContain('is_wip')
      expect(failure.message).toContain('read-only')
    }
    expect(ready.message).toContain('ready')
    expect(draft.message).toContain('draft')
    // No PATCH and no read: CNB has no writable draft flag, so there is nothing honest to send.
    expect(api.calls).toHaveLength(0)
  })

  it('keeps markReady as an honest failure', async () => {
    const api = new FakeCnbApi()

    const failure = actionFailureOf(await providerWith(api).markReady(REF, signal()))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('is_wip')
    expect(api.calls).toHaveLength(0)
  })
})

describe('requestReviews', () => {
  const request = (reviewers: ForgeReviewersRequest['reviewers']): ForgeReviewersRequest => ({ reviewers })

  it('posts the user logins and succeeds only once the re-read lists them', async () => {
    const api = new FakeCnbApi({
      routes: {
        addReviewers: await fixture('write-reviewers-201.json'),
        pull: await pull2({ reviewers: [{ username: 'bob', review_state: 'pending' }] }),
      },
    })

    const failure = await providerWith(api).requestReviews!(REF, request([
      { kind: 'user', login: 'bob' },
    ]), signal())

    expect(failure).toBeUndefined()
    expect(api.callsTo('addReviewers')[0]?.args[2]).toEqual(['bob'])
    // CNB answers 2xx for a well-formed request even when it adds nobody; the re-read is the check.
    expect(api.callsTo('pull')).toHaveLength(1)
  })

  it('fails when CNB silently ignores an unknown login, naming the missing reviewer', async () => {
    const api = new FakeCnbApi({
      routes: {
        addReviewers: await fixture('write-reviewers-201.json'),
        pull: await pull2(),
      },
    })

    const failure = actionFailureOf(await providerWith(api).requestReviews!(REF, request([
      { kind: 'user', login: 'no-such-user-xyz' },
    ]), signal()))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('no-such-user-xyz')
    expect(failure.message).toContain('silently ignores')
    // Exactly one POST and one re-read: never a hopeful second request.
    expect(api.callsTo('addReviewers')).toHaveLength(1)
    expect(api.callsTo('pull')).toHaveLength(1)
  })

  it('fails when the requested login is the author, whom CNB never adds as a reviewer', async () => {
    const api = new FakeCnbApi({
      routes: {
        addReviewers: await fixture('write-reviewers-201.json'),
        pull: await pull2(),
      },
    })

    const failure = actionFailureOf(await providerWith(api).requestReviews!(REF, request([
      { kind: 'user', login: 'alray' },
    ]), signal()))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('author')
  })

  it('refuses a team reviewer without dropping it and sending the user logins anyway', async () => {
    const api = new FakeCnbApi()

    const failure = actionFailureOf(await providerWith(api).requestReviews!(REF, request([
      { kind: 'user', login: 'bob' },
      { kind: 'team', login: 'alray-lab/reviewers' },
    ]), signal()))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('team')
    expect(failure.message).toContain('alray-lab/reviewers')
    expect(failure.message).toContain('user accounts')
    // The whole request is refused: a partial, silent drop would misreport who was asked.
    expect(api.calls).toHaveLength(0)
  })

  it('asks nobody when the request names no login', async () => {
    const api = new FakeCnbApi()

    const failure = actionFailureOf(await providerWith(api).requestReviews!(REF, request([]), signal()))

    expect(failure.code).toBe('failed')
    expect(failure.message).toContain('no reviewer')
    expect(api.calls).toHaveLength(0)
  })

  it('reports an unreadable re-read as unknown, because the request may have been applied', async () => {
    const api = new FakeCnbApi({
      routes: { addReviewers: await fixture('write-reviewers-201.json') },
      handlers: {
        pull: async () => {
          throw new CnbApiError('unavailable', 'CNB request timed out after 1000ms')
        },
      },
    })

    const failure = actionFailureOf(await providerWith(api).requestReviews!(REF, request([
      { kind: 'user', login: 'bob' },
    ]), signal()))

    expect(failure.code).toBe('unknown')
    expect(failure.message).toContain('check the merge request')
  })
})
