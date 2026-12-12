import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CnbUser } from '../src/api/types.ts'
import type { CredentialsServiceLike } from '../src/credentials.ts'
import { createProvider } from '../src/provider.ts'
import { FakeCnbApi } from './support/fake-cnb-api.ts'

const FIXTURES = new URL('./fixtures/', import.meta.url)

async function userFixture(): Promise<CnbUser> {
  return JSON.parse(await readFile(new URL('user.json', FIXTURES), 'utf8')) as CnbUser
}

/** The real shape of the `cnb` CLI token file: auths keyed by host, each with an access_token. */
function tokenFile(host: string, token: string): string {
  return JSON.stringify({ auths: { [host]: { access_token: token, source: 'cnb-cli' } } }, null, 2)
}

function credentialsWith(token: string | undefined): CredentialsServiceLike {
  return {
    resolve: async (ref: string) => (ref === 'CNB_TOKEN' && token !== undefined ? { value: token } : undefined),
  }
}

describe('token precedence', () => {
  let home: string
  let user: CnbUser

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-forge-cnb-token-'))
    user = await userFixture()
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  async function writeTokenFile(token: string): Promise<void> {
    await mkdir(join(home, '.cnb'), { recursive: true })
    await writeFile(join(home, '.cnb', 'token'), tokenFile('cnb.cool', token), 'utf8')
  }

  /** Probes readiness and returns the token the transport was built with, or undefined when it never was. */
  async function tokenUsed(options: {
    readonly credentials?: CredentialsServiceLike
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly tokenEnv?: string
    readonly host?: string
  }): Promise<string | undefined> {
    let used: string | undefined
    const api = new FakeCnbApi({ routes: { user } })
    const provider = createProvider({
      hosts: ['cnb.cool'],
      tokenEnv: options.tokenEnv ?? 'CNB_TOKEN',
      apiEndpoint: 'https://api.cnb.cool',
      fetchTimeoutMs: 1_000,
      homeDir: home,
      env: options.env ?? {},
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      createApi: (token: string) => {
        used = token
        return api
      },
    })
    const readiness = await provider.readiness(options.host ?? 'cnb.cool', new AbortController().signal)
    expect(readiness.state).toBe(used === undefined ? 'unauthenticated' : 'ready')
    return used
  }

  it('prefers the GUI credentials value over the environment and the token file', async () => {
    await writeTokenFile('file-token')
    await expect(tokenUsed({
      credentials: credentialsWith('credentials-token'),
      env: { CNB_TOKEN: 'env-token' },
    })).resolves.toBe('credentials-token')
  })

  it('falls back to the configured environment variable when credentials holds nothing', async () => {
    await writeTokenFile('file-token')
    await expect(tokenUsed({
      credentials: credentialsWith(undefined),
      env: { CNB_TOKEN: 'env-token' },
    })).resolves.toBe('env-token')
  })

  it('reads the environment variable named by tokenEnv, not a hardcoded one', async () => {
    await expect(tokenUsed({
      tokenEnv: 'MY_CNB_TOKEN',
      env: { CNB_TOKEN: 'wrong-name', MY_CNB_TOKEN: 'right-name' },
    })).resolves.toBe('right-name')
  })

  it('falls back to ~/.cnb/token, reading the auths[host].access_token shape', async () => {
    await writeTokenFile('file-token')
    await expect(tokenUsed({ env: {} })).resolves.toBe('file-token')
  })

  it('treats an empty environment value as absent and reads the file', async () => {
    await writeTokenFile('file-token')
    await expect(tokenUsed({ env: { CNB_TOKEN: '   ' } })).resolves.toBe('file-token')
  })

  it('reports unauthenticated, without throwing, when none of the three layers has a token', async () => {
    await expect(tokenUsed({ env: {} })).resolves.toBeUndefined()
  })

  it('reports unauthenticated, without throwing, when the token file is malformed', async () => {
    await mkdir(join(home, '.cnb'), { recursive: true })
    await writeFile(join(home, '.cnb', 'token'), '{ not json', 'utf8')
    await expect(tokenUsed({ env: {} })).resolves.toBeUndefined()
  })

  it('reads the token for the probed host when the file carries several auths', async () => {
    await mkdir(join(home, '.cnb'), { recursive: true })
    await writeFile(join(home, '.cnb', 'token'), JSON.stringify({
      auths: {
        'cnb.cool': { access_token: 'cool-token' },
        'cnb.example.com': { access_token: 'example-token' },
      },
    }), 'utf8')

    let used: string | undefined
    const api = new FakeCnbApi({ routes: { user } })
    const provider = createProvider({
      hosts: ['cnb.cool', 'cnb.example.com'],
      tokenEnv: 'CNB_TOKEN',
      apiEndpoint: 'https://api.cnb.cool',
      fetchTimeoutMs: 1_000,
      homeDir: home,
      env: {},
      createApi: (token: string) => {
        used = token
        return api
      },
    })
    const readiness = await provider.readiness('CNB.Example.com', new AbortController().signal)
    expect(readiness.state).toBe('ready')
    expect(used).toBe('example-token')
  })
})
