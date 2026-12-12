import { describe, expect, it } from 'vitest'

import { CnbApiError } from '../src/api/failure.ts'
import type { CnbRepository } from '../src/api/types.ts'
import { probeRepositories, probeRepository } from '../src/repo-probe.ts'
import type { ReadinessView } from '../src/protocol.ts'
import { FakeCnbApi, raiseForgeFailure } from './support/fake-cnb-api.ts'

const ready: ReadinessView = { state: 'ready', message: null, signIn: null }
const repository = { name: 'dsh-lab' } as CnbRepository

function options(api: FakeCnbApi, overrides: Partial<Parameters<typeof probeRepositories>[1]> = {}) {
  return {
    host: 'cnb.cool',
    readiness: ready,
    resolveToken: async () => 'token',
    createApi: () => api,
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('probeRepository', () => {
  it('reports a reachable repository as ok', async () => {
    const api = new FakeCnbApi({ routes: { 'GET /alray-lab/dsh-lab': repository } })
    await expect(probeRepository('alray-lab/dsh-lab', options(api))).resolves.toEqual({
      slug: 'alray-lab/dsh-lab',
      ok: true,
      state: 'ready',
      message: null,
    })
    expect(api.callsTo('repository')).toHaveLength(1)
  })

  it('keeps a rejected credential as unauthenticated and carries the host message', async () => {
    const api = new FakeCnbApi({
      handlers: { repository: () => raiseForgeFailure('unauthenticated', 'HTTP 401', 401) },
    })
    await expect(probeRepository('alray-lab/dsh-lab', options(api))).resolves.toEqual({
      slug: 'alray-lab/dsh-lab',
      ok: false,
      state: 'unauthenticated',
      message: 'HTTP 401',
    })
  })

  it('reports every other transport outcome as unreachable', async () => {
    const api = new FakeCnbApi({
      handlers: { repository: () => raiseForgeFailure('not-found', 'repository not found', 404) },
    })
    await expect(probeRepository('alray-lab/dsh-lab', options(api))).resolves.toMatchObject({
      state: 'unavailable',
      message: 'repository not found',
    })
  })

  it('reports a missing token without calling the host', async () => {
    const api = new FakeCnbApi()
    await expect(probeRepository('alray-lab/dsh-lab', options(api, { resolveToken: async () => undefined })))
      .resolves.toEqual({
        slug: 'alray-lab/dsh-lab',
        ok: false,
        state: 'unauthenticated',
        message: null,
      })
    api.assertNotCalled('repository')
  })

  it('rethrows an abort instead of turning it into a repository state', async () => {
    const controller = new AbortController()
    controller.abort()
    const api = new FakeCnbApi({ routes: { 'GET /alray-lab/dsh-lab': repository } })
    await expect(probeRepository('alray-lab/dsh-lab', options(api, { signal: controller.signal })))
      .rejects.toMatchObject({ name: 'AbortError' })
    api.assertNotCalled('repository')
  })

  it('rethrows a transport rejection that was caused by an abort', async () => {
    const controller = new AbortController()
    const api = new FakeCnbApi({
      handlers: {
        repository: () => {
          controller.abort()
          throw new CnbApiError('unavailable', 'aborted')
        },
      },
    })
    await expect(probeRepository('alray-lab/dsh-lab', options(api, { signal: controller.signal })))
      .rejects.toMatchObject({ message: 'aborted' })
  })
})

describe('probeRepositories', () => {
  it('answers in input order and isolates one failing repository from the rest', async () => {
    const api = new FakeCnbApi({
      routes: {
        'GET a/b': repository,
        'GET c/d': repository,
      },
      handlers: {
        repository: (signal, slug) => {
          if (slug === 'c/d') {
            throw new CnbApiError('unauthenticated', 'HTTP 401', { status: 401 })
          }
          return repository
        },
      },
    })
    await expect(probeRepositories(['a/b', 'c/d'], options(api))).resolves.toEqual([
      { slug: 'a/b', ok: true, state: 'ready', message: null },
      { slug: 'c/d', ok: false, state: 'unauthenticated', message: 'HTTP 401' },
    ])
  })

  it('does not probe when readiness is already unauthenticated', async () => {
    const api = new FakeCnbApi()
    const readiness: ReadinessView = { state: 'unauthenticated', message: 'no token', signIn: { command: 'cnb login' } }
    await expect(probeRepositories(['a/b', 'c/d'], options(api, { readiness }))).resolves.toEqual([
      { slug: 'a/b', ok: false, state: 'unauthenticated', message: null },
      { slug: 'c/d', ok: false, state: 'unauthenticated', message: null },
    ])
    api.assertNotCalled('repository')
  })

  it('does not probe when the host is unreachable', async () => {
    const api = new FakeCnbApi()
    const readiness: ReadinessView = { state: 'unavailable', message: 'ECONNREFUSED', signIn: null }
    await expect(probeRepositories(['a/b'], options(api, { readiness }))).resolves.toEqual([
      { slug: 'a/b', ok: false, state: 'unavailable', message: null },
    ])
    api.assertNotCalled('repository')
  })

  it('answers an empty list for an empty watch list', async () => {
    const api = new FakeCnbApi()
    await expect(probeRepositories([], options(api))).resolves.toEqual([])
    api.assertNotCalled('repository')
  })
})
