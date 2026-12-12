import { describe, expect, it, vi } from 'vitest'

import {
  BAD_REQUEST,
  createStatusHandler,
  FORBIDDEN,
  PROBE_FAILED,
  UNKNOWN_ENDPOINT,
} from '../src/rpc.ts'
import type { ReadinessView, RepoConnectivity } from '../src/protocol.ts'
import { MAX_PROBE_REPOS, RPC_STATUS } from '../src/protocol.ts'

const ready: ReadinessView = { state: 'ready', message: null, signIn: null }
const owner = { principal: { kind: 'owner' } }

function connectivity(slug: string): RepoConnectivity {
  return { slug, ok: true, state: 'ready', message: null }
}

function setup(overrides: Partial<Parameters<typeof createStatusHandler>[0]> = {}) {
  const probeRepos = vi.fn(async (slugs: readonly string[]) => slugs.map(connectivity))
  const readiness = vi.fn(async () => ready)
  const handler = createStatusHandler({
    host: () => 'cnb.cool',
    watchRepos: () => ['saved/one', 'saved/two'],
    readiness,
    probeRepos,
    ...overrides,
  })
  return { handler, probeRepos, readiness }
}

describe('createStatusHandler access rules', () => {
  it('refuses every principal that is not the page owner', async () => {
    const { handler, probeRepos } = setup()
    await expect(handler(RPC_STATUS, {}, new AbortController().signal, { principal: { kind: 'anonymous' } }))
      .resolves.toEqual({
        ok: false,
        error: { code: FORBIDDEN, message: expect.any(String), details: {} },
      })
    expect(probeRepos).not.toHaveBeenCalled()
  })

  it('refuses a missing peer too', async () => {
    const { handler } = setup()
    await expect(handler(RPC_STATUS, {}, new AbortController().signal, undefined))
      .resolves.toMatchObject({ ok: false, error: { code: FORBIDDEN } })
  })

  it('rejects an endpoint outside the channel protocol', async () => {
    const { handler, readiness } = setup()
    await expect(handler('token', {}, new AbortController().signal, owner))
      .resolves.toMatchObject({ ok: false, error: { code: UNKNOWN_ENDPOINT } })
    expect(readiness).not.toHaveBeenCalled()
  })

  it('rethrows an already-aborted request instead of answering', async () => {
    const { handler } = setup()
    const controller = new AbortController()
    controller.abort()
    await expect(handler(RPC_STATUS, {}, controller.signal, owner))
      .rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('createStatusHandler payload mapping', () => {
  it('probes the slugs the browser sent', async () => {
    const { handler, probeRepos } = setup()
    await expect(handler(RPC_STATUS, { repos: ['a/b', 'group/sub/repo'] }, new AbortController().signal, owner))
      .resolves.toEqual({
        ok: true,
        value: {
          host: 'cnb.cool',
          readiness: ready,
          repos: [connectivity('a/b'), connectivity('group/sub/repo')],
          partial: null,
        },
      })
    expect(probeRepos).toHaveBeenCalledWith(['a/b', 'group/sub/repo'], ready, expect.any(AbortSignal))
  })

  it('reports the provider\'s last partial viewer read beside the connectivity list', async () => {
    const at = 1_765_500_000_000
    const { handler } = setup({
      viewerFailure: () => ({
        host: 'cnb.cool',
        at,
        failed: [{ repository: 'a/b', filter: 'involved', failure: { code: 'unavailable', message: 'boom' } }],
      }),
    })

    const result = await handler(RPC_STATUS, { repos: ['a/b'] }, new AbortController().signal, owner)

    expect(result).toEqual({
      ok: true,
      value: {
        host: 'cnb.cool',
        readiness: ready,
        repos: [connectivity('a/b')],
        partial: {
          host: 'cnb.cool',
          at: new Date(at).toISOString(),
          failed: [{ repository: 'a/b', filter: 'involved', code: 'unavailable', message: 'boom' }],
        },
      },
    })
  })

  it('reports a null partial when the provider never left one', async () => {
    const { handler } = setup()

    const result = await handler(RPC_STATUS, {}, new AbortController().signal, owner)

    expect(result).toMatchObject({ ok: true, value: { partial: null } })
  })

  it('falls back to the saved watch list when the payload omits it', async () => {
    const { handler, probeRepos } = setup()
    await handler(RPC_STATUS, undefined, new AbortController().signal, owner)
    expect(probeRepos).toHaveBeenCalledWith(['saved/one', 'saved/two'], ready, expect.any(AbortSignal))
  })

  it('honours an explicitly empty list instead of falling back to the saved one', async () => {
    const { handler, probeRepos } = setup()
    await handler(RPC_STATUS, { repos: [] }, new AbortController().signal, owner)
    expect(probeRepos).toHaveBeenCalledWith([], ready, expect.any(AbortSignal))
  })

  it('trims and de-duplicates the requested slugs', async () => {
    const { handler, probeRepos } = setup()
    await handler(RPC_STATUS, { repos: [' a/b ', 'a/b', 'c/d'] }, new AbortController().signal, owner)
    expect(probeRepos).toHaveBeenCalledWith(['a/b', 'c/d'], ready, expect.any(AbortSignal))
  })

  it('refuses a payload that is not a bounded list of repository slugs', async () => {
    const { handler, probeRepos } = setup()
    const invalid = [
      { repos: 'a/b' },
      { repos: [1] },
      { repos: ['bare-name'] },
      { repos: ['a//b'] },
      { repos: Array.from({ length: MAX_PROBE_REPOS + 1 }, (_, index) => `owner/repo-${index}`) },
      'not-an-object',
    ]
    for (const payload of invalid) {
      await expect(handler(RPC_STATUS, payload, new AbortController().signal, owner))
        .resolves.toMatchObject({ ok: false, error: { code: BAD_REQUEST } })
    }
    expect(probeRepos).not.toHaveBeenCalled()
  })
})

describe('createStatusHandler failures', () => {
  it('reports a readiness failure as a probe failure', async () => {
    const { handler } = setup({
      readiness: async () => {
        throw new Error('forge registry is empty')
      },
    })
    await expect(handler(RPC_STATUS, {}, new AbortController().signal, owner))
      .resolves.toEqual({
        ok: false,
        error: { code: PROBE_FAILED, message: 'forge registry is empty', details: {} },
      })
  })

  it('reports a repository probe failure as a probe failure', async () => {
    const { handler } = setup({
      probeRepos: async () => {
        throw new Error('token resolution failed')
      },
    })
    await expect(handler(RPC_STATUS, {}, new AbortController().signal, owner))
      .resolves.toMatchObject({ ok: false, error: { code: PROBE_FAILED, message: 'token resolution failed' } })
  })

  it('rethrows when the probe was aborted mid-flight', async () => {
    const controller = new AbortController()
    const { handler } = setup({
      readiness: async () => {
        controller.abort()
        throw new Error('cancelled')
      },
    })
    await expect(handler(RPC_STATUS, {}, controller.signal, owner)).rejects.toMatchObject({ message: 'cancelled' })
  })
})
