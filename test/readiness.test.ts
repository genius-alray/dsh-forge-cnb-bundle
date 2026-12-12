import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { CnbUser } from '../src/api/types.ts'
import { createProvider, viewerLoginOf } from '../src/provider.ts'
import { FakeCnbApi, raiseForgeFailure } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

async function fixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8')) as T
}

function providerWith(options: {
  readonly token?: string | undefined
  readonly api?: FakeCnbApi
  readonly hosts?: readonly string[]
  readonly resolveToken?: (host: string) => Promise<string | undefined>
}) {
  const api = options.api ?? new FakeCnbApi()
  const provider = createProvider({
    hosts: options.hosts ?? ['cnb.cool'],
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: 'https://api.cnb.cool',
    fetchTimeoutMs: 1_000,
    resolveToken: options.resolveToken ?? (async () => options.token),
    createApi: () => api,
  })
  return { provider, api }
}

const signal = () => new AbortController().signal

describe('provider.readiness', () => {
  it('reports unauthenticated with the copyable sign-in command when no token exists, without calling the host', async () => {
    const { provider, api } = providerWith({ token: undefined })
    const readiness = await provider.readiness('cnb.cool', signal())

    expect(readiness.state).toBe('unauthenticated')
    expect(readiness.signIn).toEqual({ command: 'cnb login' })
    expect(readiness.message).toContain('cnb login')
    expect(readiness.message).toContain('CNB_TOKEN')
    expect(api.calls).toHaveLength(0)
    expect(viewerLoginOf(provider)).toBeNull()
  })

  it('reports unauthenticated when the host rejects the token with 401, keeping the host text', async () => {
    const api = new FakeCnbApi({
      handlers: {
        user: async () => raiseForgeFailure('unauthenticated', 'HTTP 401: bad credentials', 401),
      },
    })
    const { provider } = providerWith({ token: 'stale-token', api })
    const readiness = await provider.readiness('cnb.cool', signal())

    expect(readiness.state).toBe('unauthenticated')
    expect(readiness.signIn).toEqual({ command: 'cnb login' })
    expect(readiness.message).toContain('bad credentials')
    expect(api.assertCalled('user'))
    expect(viewerLoginOf(provider)).toBeNull()
  })

  it('reports unavailable, without a sign-in command, when the network or DNS fails', async () => {
    const api = new FakeCnbApi({
      handlers: { user: async () => { throw new Error('getaddrinfo ENOTFOUND api.cnb.cool') } },
    })
    const { provider } = providerWith({ token: 'token', api })
    const readiness = await provider.readiness('cnb.cool', signal())

    expect(readiness.state).toBe('unavailable')
    expect(readiness.signIn).toBeNull()
    expect(readiness.message).toContain('ENOTFOUND')
  })

  it('reports unavailable when the transport deadline is exceeded', async () => {
    const api = new FakeCnbApi({
      handlers: {
        user: async () => raiseForgeFailure('unavailable', 'CNB request timed out after 1000ms'),
      },
    })
    const { provider } = providerWith({ token: 'token', api })
    const readiness = await provider.readiness('cnb.cool', signal())

    expect(readiness.state).toBe('unavailable')
    expect(readiness.message).toContain('timed out')
  })

  it('reports ready and remembers the viewer login from the real /user shape', async () => {
    const user = await fixture<CnbUser>('user.json')
    const api = new FakeCnbApi({ routes: { user } })
    const { provider } = providerWith({ token: 'token', api })
    const readiness = await provider.readiness('cnb.cool', signal())

    expect(readiness).toEqual({ state: 'ready', message: null, signIn: null })
    expect(viewerLoginOf(provider)).toBe('alray')
    expect(api.assertCalled('GET /user'))
  })

  it('never throws, even when the host answers with something unexpected', async () => {
    const api = new FakeCnbApi({
      handlers: { user: async () => { throw { not: 'an error' } } },
    })
    const { provider } = providerWith({ token: 'token', api })

    await expect(provider.readiness('cnb.cool', signal())).resolves.toMatchObject({ state: 'unavailable' })
  })

  it('never throws when token resolution itself fails', async () => {
    const { provider } = providerWith({
      resolveToken: async () => { throw new Error('credential store unavailable') },
    })
    const readiness = await provider.readiness('cnb.cool', signal())

    expect(readiness.state).toBe('unavailable')
    expect(readiness.message).toContain('credential store unavailable')
  })

  it('refuses a host it does not serve without touching the host', async () => {
    const { provider, api } = providerWith({ token: 'token' })
    const readiness = await provider.readiness('github.com', signal())

    expect(readiness.state).toBe('unavailable')
    expect(readiness.message).toContain('does not serve')
    expect(api.calls).toHaveLength(0)
  })
})
