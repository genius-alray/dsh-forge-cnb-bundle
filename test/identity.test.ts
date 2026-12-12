import { describe, expect, it } from 'vitest'
import type { ForgeProvider } from '@deepseek-ai/dsh-experimental-forge'

import { createProvider } from '../src/provider.ts'
import { FakeCnbApi } from './support/fake-cnb-api.ts'

/** A provider with no token and no working transport: identity must never need either. */
function identityProvider(hosts: readonly string[] = ['cnb.cool']): ForgeProvider {
  const api = new FakeCnbApi()
  return createProvider({
    hosts,
    tokenEnv: 'CNB_TOKEN',
    apiEndpoint: 'https://api.cnb.cool',
    fetchTimeoutMs: 1_000,
    resolveToken: async () => undefined,
    createApi: () => api,
  })
}

describe('repositoryFromRemote', () => {
  const provider = identityProvider()

  const accepted: ReadonlyArray<readonly [string, string, string, string]> = [
    ['https://cnb.cool/alray-lab/dsh-lab', 'cnb.cool', 'alray-lab', 'dsh-lab'],
    ['https://cnb.cool/alray-lab/dsh-lab.git', 'cnb.cool', 'alray-lab', 'dsh-lab'],
    ['https://cnb.cool/alray-lab/dsh-lab/', 'cnb.cool', 'alray-lab', 'dsh-lab'],
    ['https://cnb.cool/alray-lab/dsh-lab.git/', 'cnb.cool', 'alray-lab', 'dsh-lab'],
    ['http://cnb.cool/alray-lab/dsh-lab', 'cnb.cool', 'alray-lab', 'dsh-lab'],
    ['HTTPS://CNB.COOL/alray-lab/dsh-lab', 'cnb.cool', 'alray-lab', 'dsh-lab'],
    ['https://cnb.cool/group/sub/repo', 'cnb.cool', 'group/sub', 'repo'],
    ['https://cnb.cool/group/sub/repo.git', 'cnb.cool', 'group/sub', 'repo'],
  ]

  it.each(accepted)('maps %s to owner %s and name %s', (url, host, owner, name) => {
    expect(provider.repositoryFromRemote(url)).toEqual({ forge: 'cnb', host, owner, name })
  })

  const rejected = [
    '',
    'not a url',
    'git@cnb.cool:alray-lab/dsh-lab.git',
    'ssh://git@cnb.cool/alray-lab/dsh-lab.git',
    'ftp://cnb.cool/alray-lab/dsh-lab',
    'https://github.com/alray-lab/dsh-lab',
    'https://cnb.cool.evil.example/alray-lab/dsh-lab',
    'https://cnb.cool/dsh-lab',
    'https://cnb.cool/',
    'https://cnb.cool',
  ]

  it.each(rejected)('does not claim %s', (url) => {
    expect(provider.repositoryFromRemote(url)).toBeUndefined()
  })

  it('claims only the hosts in its configuration, without case sensitivity', () => {
    const custom = identityProvider(['CNB.Example.com'])
    expect(custom.repositoryFromRemote('https://cnb.example.com/owner/repo')).toMatchObject({
      forge: 'cnb',
      host: 'cnb.example.com',
    })
    expect(custom.repositoryFromRemote('https://cnb.cool/owner/repo')).toBeUndefined()
  })
})

describe('change request URLs', () => {
  const provider = identityProvider()

  const roundTrips: ReadonlyArray<readonly [string, string, number]> = [
    ['https://cnb.cool/alray-lab/dsh-lab/-/pulls/12', 'alray-lab/dsh-lab', 12],
    ['https://cnb.cool/group/sub/repo/-/pulls/7', 'group/sub/repo', 7],
    ['https://cnb.cool/alray-lab/dsh-lab/-/pulls/1/', 'alray-lab/dsh-lab', 1],
    ['HTTPS://CNB.COOL/alray-lab/dsh-lab/-/pulls/3', 'alray-lab/dsh-lab', 3],
  ]

  it.each(roundTrips)('parses %s and round-trips through changeRequestUrl', (url, slug, number) => {
    const ref = provider.changeRequestFromUrl(url)
    expect(ref).toBeDefined()
    expect(ref?.number).toBe(number)
    expect(`${ref?.repository.owner}/${ref?.repository.name}`).toBe(slug)
    expect(ref?.repository.forge).toBe('cnb')
    expect(ref?.repository.host).toBe('cnb.cool')
    expect(provider.changeRequestUrl(ref!)).toBe(`https://cnb.cool/${slug}/-/pulls/${number}`)
  })

  it('builds the canonical URL for a nested namespace with a lowercase host', () => {
    expect(provider.changeRequestUrl({
      repository: { forge: 'cnb', host: 'CNB.COOL', owner: 'group/sub', name: 'repo' },
      number: 42,
    })).toBe('https://cnb.cool/group/sub/repo/-/pulls/42')
  })

  const rejected = [
    'https://github.com/alray-lab/dsh-lab/-/pulls/1',
    'https://cnb.cool.evil.example/alray-lab/dsh-lab/-/pulls/1',
    'https://cnb.cool/alray-lab/dsh-lab/-/issues/1',
    'https://cnb.cool/alray-lab/dsh-lab/-/pulls/zero',
    'https://cnb.cool/alray-lab/dsh-lab/-/pulls/0',
    'https://cnb.cool/alray-lab/dsh-lab/-/pulls/1/files',
    'https://cnb.cool/dsh-lab/-/pulls/1',
  ]

  it.each(rejected)('does not claim %s', (url) => {
    expect(provider.changeRequestFromUrl(url)).toBeUndefined()
  })

  it('uses the configured hosts, not cnb.cool unconditionally', () => {
    const custom = identityProvider(['cnb.example.com'])
    expect(custom.changeRequestFromUrl('https://cnb.example.com/owner/repo/-/pulls/5')).toMatchObject({
      number: 5,
      repository: { host: 'cnb.example.com' },
    })
    expect(custom.changeRequestFromUrl('https://cnb.cool/owner/repo/-/pulls/5')).toBeUndefined()
  })
})

describe('fileUrl', () => {
  const provider = identityProvider()

  it('builds the blob page CNB serves', () => {
    expect(provider.fileUrl({
      repository: { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' },
      number: 1,
    }, 'b7fe22b261993a2c02c0529f496f9895c86ec246', 'src/a.txt')).toBe(
      'https://cnb.cool/alray-lab/dsh-lab/-/blob/b7fe22b261993a2c02c0529f496f9895c86ec246/src/a.txt',
    )
  })
})
