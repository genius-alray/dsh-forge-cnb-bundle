import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ForgeService, {
  type ChangeRequestRef,
  type ForgeProvider,
} from '@deepseek-ai/dsh-experimental-forge'

import type { CnbPullSummary } from '../src/api/types.ts'
import { apply, Config } from '../src/index.ts'
import { createProvider } from '../src/provider.ts'
import { FakeCnbApi, cnbPage } from './support/fake-cnb-api.ts'

const signal = () => new AbortController().signal

const DSH_TIMING = {
  activeIntervalMs: 15_000,
  idleIntervalMs: 60_000,
  maxBackoffMs: 600_000,
  fetchTimeoutMs: 30_000,
} as const

function providerOn(hosts: readonly string[] = ['cnb.cool']): ForgeProvider {
  const api = new FakeCnbApi()
  return createProvider({
    hosts,
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: 'https://api.cnb.cool',
    fetchTimeoutMs: 1_000,
    snapshotBatchSize: 4,
    briefBatchSize: 8,
    resolveToken: async () => 'token',
    createApi: () => api,
  })
}

const ref: ChangeRequestRef = {
  repository: { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' },
  number: 1,
}

describe('provider metadata', () => {
  it('declares the cnb family, CNB label, merge-request noun, and lowercased hosts', () => {
    const provider = providerOn(['CNB.COOL'])
    expect(provider.forge).toBe('cnb')
    expect(provider.label).toBe('CNB')
    expect(provider.changeRequestNoun).toBe('merge-request')
    expect(provider.hosts).toEqual(['cnb.cool'])
    expect(provider.snapshotBatchSize).toBe(4)
    expect(provider.briefBatchSize).toBe(8)
  })

  it('declares the default batch sizes and the ticket 02 reads even when a caller omits the sizes', () => {
    const provider = createProvider({
      hosts: ['cnb.cool'],
      tokenEnv: 'CNB_TOKEN',
      apiEndpoint: 'https://api.cnb.cool',
      fetchTimeoutMs: 1_000,
      resolveToken: async () => 'token',
      createApi: () => new FakeCnbApi(),
    })

    // An omitted size is not the same as "no batching": the registry would put the whole due set in one call.
    expect(provider.snapshotBatchSize).toBe(4)
    expect(provider.briefBatchSize).toBe(8)
    expect(provider.fetchBriefs).toBeTypeOf('function')
    expect(provider.fetchChecks).toBeTypeOf('function')
  })
})

describe('honest stubs', () => {
  it('returns failed (not unsupported) from markReady, because is_wip is read-only', async () => {
    const provider = providerOn()
    const failure = await provider.markReady(ref, signal())

    expect(failure).toMatchObject({ code: 'failed' })
    expect(failure?.message).toContain('is_wip')
    expect(failure?.message).toContain('read-only')
  })

  it('wires the ticket 07 actions instead of leaving stubs', () => {
    const provider = providerOn()

    expect(provider.merge).toBeTypeOf('function')
    expect(provider.changeState).toBeTypeOf('function')
    expect(provider.requestReviews).toBeTypeOf('function')
  })

  it('declares the whole diff, file, and commit read set ticket 03 built', () => {
    const provider = providerOn()

    expect(typeof provider.diff).toBe('function')
    expect(typeof provider.fileText).toBe('function')
    expect(typeof provider.fileUrl).toBe('function')
    // The registry's contract gates the commit list and the comparison together: both or neither.
    expect(typeof provider.commits).toBe('function')
    expect(typeof provider.compare).toBe('function')
    expect(typeof provider.mergeBase).toBe('function')
  })
})

describe('findByHead', () => {
  const repository = ref.repository

  function pull(number: string, branch: string, headPath = 'alray-lab/dsh-lab'): CnbPullSummary {
    return {
      number,
      state: 'open',
      mergeable_state: 'mergeable',
      title: `pull ${number}`,
      base: { ref: 'refs/heads/main', sha: 'b'.repeat(40) },
      head: {
        ref: `refs/heads/${branch}`,
        sha: 'a'.repeat(40),
        repo: { path: headPath },
      },
    }
  }

  function providerWithPulls(pulls: readonly CnbPullSummary[]) {
    const api = new FakeCnbApi({
      routes: {
        gitHead: { name: 'main' },
        listPulls: cnbPage(pulls),
      },
    })
    return createProvider({
      hosts: ['cnb.cool'],
      tokenEnv: 'CNB_TOKEN',
      apiEndpoint: 'https://api.cnb.cool',
      fetchTimeoutMs: 1_000,
      resolveToken: async () => 'token',
      createApi: () => api,
    })
  }

  it('finds the open merge request whose head branch matches', async () => {
    const provider = providerWithPulls([pull('1', 'feat/probe'), pull('2', 'feat/other')])
    await expect(provider.findByHead(repository, 'feat/probe', signal())).resolves.toEqual([
      { repository, number: 1 },
    ])
  })

  it('does not return a merge request for the default branch', async () => {
    const provider = providerWithPulls([pull('1', 'main')])
    await expect(provider.findByHead(repository, 'main', signal())).resolves.toEqual([])
  })

  it('skips a fork head that happens to use the same branch name', async () => {
    const provider = providerWithPulls([pull('1', 'feat/probe', 'someone/fork')])
    await expect(provider.findByHead(repository, 'feat/probe', signal())).resolves.toEqual([])
  })
})

describe('real forge registry', () => {
  function registerGithub(service: ForgeService): ForgeProvider {
    const github: ForgeProvider = {
      forge: 'github',
      hosts: ['github.com'],
      label: 'GitHub',
      changeRequestNoun: 'pull-request',
      repositoryFromRemote: (url) => (url.includes('github.com')
        ? { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' }
        : undefined),
      changeRequestFromUrl: () => undefined,
      changeRequestUrl: () => '',
      fetch: async () => new Map(),
      findByHead: async () => [],
      readiness: async () => ({ state: 'ready', message: null, signIn: null }),
      markReady: async () => undefined,
      merge: async () => undefined,
      diff: async () => '',
      fileText: async () => '',
      fileUrl: () => '',
    }
    service.register(github)
    return github
  }

  it('serves cnb metadata, maps remotes, replaces without a gap, and unregisters cleanly', async () => {
    const ctx = new Context()
    const service = new ForgeService(ctx, DSH_TIMING)
    const handle = service.register(providerOn())

    expect(service.describe('cnb')).toEqual({ forge: 'cnb', label: 'CNB', changeRequestNoun: 'merge-request' })
    expect(service.repositoryFromRemote('https://cnb.cool/alray-lab/dsh-lab')).toEqual({
      forge: 'cnb',
      host: 'cnb.cool',
      owner: 'alray-lab',
      name: 'dsh-lab',
    })

    // Replacing is synchronous: the successor is visible on the very next read, never absent.
    handle.replace(providerOn(['cnb.cool', 'cnb.example.com']))
    expect(service.repositoryFromRemote('https://cnb.example.com/owner/repo')).toMatchObject({ forge: 'cnb' })
    expect(service.describe('cnb')).toEqual({ forge: 'cnb', label: 'CNB', changeRequestNoun: 'merge-request' })

    await handle()
    expect(service.describe('cnb')).toBeUndefined()
  })

  it('does not collide with a github provider serving github.com', async () => {
    const ctx = new Context()
    const service = new ForgeService(ctx, DSH_TIMING)
    registerGithub(service)
    const cnbHandle = service.register(providerOn())

    expect(service.describe('github')).toMatchObject({ forge: 'github' })
    expect(service.describe('cnb')).toMatchObject({ forge: 'cnb' })
    expect(service.repositoryFromRemote('https://github.com/owner/repo')).toMatchObject({ forge: 'github' })
    expect(service.repositoryFromRemote('https://cnb.cool/owner/repo')).toMatchObject({ forge: 'cnb' })

    await cnbHandle()
  })
})

describe('plugin apply wiring', () => {
  function fakeContext() {
    const registered: ForgeProvider[] = []
    let volatileListener: (() => void) | undefined
    const channels = new Map<string, (endpoint: string, payload: unknown, signal: AbortSignal, peer: unknown) => Promise<unknown>>()
    const handle = Object.assign(async () => {}, {
      replace: (next: ForgeProvider) => { registered.push(next) },
    })
    const ctx = {
      forge: {
        register: (provider: ForgeProvider) => {
          registered.push(provider)
          return handle
        },
      },
      // No credentials service is mounted in this fake composition.
      get: () => undefined,
      on: (event: string, listener: () => void) => {
        if (event === 'loader/volatile-update') volatileListener = listener
        return () => {}
      },
      // Cordis runs an `inject` callback once its services exist; here they always do.
      inject: (_names: readonly string[], callback: (scope: unknown) => void) => {
        callback({
          connection: {
            rpc: {
              handle: (channel: string, handler: never) => {
                channels.set(channel, handler)
                return async () => {}
              },
            },
          },
        })
      },
    }
    return { ctx, registered, channels, volatileListener: () => volatileListener }
  }

  it('registers once and replaces the provider on loader/volatile-update, without a gap', () => {
    const { ctx, registered, volatileListener } = fakeContext()

    apply(ctx as never, Config({ hosts: ['cnb.cool'] }))
    expect(registered).toHaveLength(1)
    expect(registered[0]?.hosts).toEqual(['cnb.cool'])

    expect(volatileListener()).toBeTypeOf('function')
    volatileListener()!()
    expect(registered).toHaveLength(2)
    // The successor is a fresh provider object, not the one the registry currently serves.
    expect(registered[1]).not.toBe(registered[0])
    expect(registered[1]?.forge).toBe('cnb')
  })

  it('registers the /forge-cnb probe channel behind the owner guard', async () => {
    const { ctx, channels } = fakeContext()
    apply(ctx as never, Config({ hosts: ['cnb.cool'], watchRepos: ['alray-lab/dsh-lab'] }))

    const handler = channels.get('/forge-cnb')
    expect(handler).toBeTypeOf('function')
    await expect(handler!('status', {}, new AbortController().signal, { principal: { kind: 'anonymous' } }))
      .resolves.toMatchObject({ ok: false, error: { code: 'forge-cnb/forbidden' } })
  })
})
