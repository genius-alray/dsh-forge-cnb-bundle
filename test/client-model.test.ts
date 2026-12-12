import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import {
  CREDENTIAL_REF_NAME,
  decodeStatus,
  formatWatchRepos,
  isCredentialRefName,
  parseWatchRepos,
  readinessPresentation,
  repoPresentation,
  tokenRefOf,
} from '../src/client/model.ts'
import { MAX_PROBE_REPOS, REPOSITORY_SLUG, ROW_CONFIG_KEY } from '../src/protocol.ts'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string }

describe('watchRepos textarea', () => {
  it('splits on newlines and trims, dropping blank lines and keeping input order', () => {
    expect(parseWatchRepos('  alray-lab/dsh-lab  \n\n\tgroup/sub/repo\n')).toEqual({
      values: ['alray-lab/dsh-lab', 'group/sub/repo'],
      errors: [],
    })
  })

  it('keeps the first occurrence of a duplicate, not the last', () => {
    expect(parseWatchRepos('a/b\nc/d\na/b')).toEqual({ values: ['a/b', 'c/d'], errors: [] })
  })

  it('reports each rejected line with its 1-based line number and submits none of it', () => {
    const draft = parseWatchRepos('alray-lab/dsh-lab\nnot a slug\ngroup/sub/repo\ntrailing/')
    expect(draft.values).toEqual(['alray-lab/dsh-lab', 'group/sub/repo'])
    expect(draft.errors).toEqual([
      { line: 2, text: 'not a slug' },
      { line: 4, text: 'trailing/' },
    ])
  })

  it('accepts an empty textarea as an empty watch list', () => {
    expect(parseWatchRepos('')).toEqual({ values: [], errors: [] })
    expect(parseWatchRepos('\n \n')).toEqual({ values: [], errors: [] })
  })

  it('round-trips through formatWatchRepos', () => {
    expect(formatWatchRepos(['a/b', 'c/d/e'])).toBe('a/b\nc/d/e')
    expect(parseWatchRepos(formatWatchRepos(['a/b', 'c/d/e'])).values).toEqual(['a/b', 'c/d/e'])
  })

  it('uses the exact slug shape the Host schema validates', () => {
    // The client regex IS the Host regex, imported from the shared protocol module.
    expect(REPOSITORY_SLUG.source).toBe('^[^/\\s]+\\/[^/\\s]+(?:\\/[^/\\s]+)*$')
    for (const valid of ['owner/repo', 'group/sub/repo', 'a/b-c_d.e']) {
      expect(REPOSITORY_SLUG.test(valid)).toBe(true)
    }
    for (const invalid of ['bare', '/leading', 'trailing/', 'a//b', 'a /b', 'a/b c']) {
      expect(REPOSITORY_SLUG.test(invalid)).toBe(false)
    }
  })
})

describe('token reference', () => {
  it('defaults to CNB_TOKEN when the setting is absent, blank, or not a string', () => {
    expect(tokenRefOf(undefined)).toBe('CNB_TOKEN')
    expect(tokenRefOf('   ')).toBe('CNB_TOKEN')
  })

  it('uses the configured tokenEnv verbatim after trimming', () => {
    expect(tokenRefOf(' CNB_LAB_TOKEN ')).toBe('CNB_LAB_TOKEN')
  })

  it('recognizes the credential-reference grammar the remote rejects outsiders for', () => {
    for (const valid of ['CNB_TOKEN', '_private', 'A1']) expect(isCredentialRefName(valid)).toBe(true)
    for (const invalid of ['', '9LEADING', 'has-dash', 'has space']) expect(isCredentialRefName(invalid)).toBe(false)
    expect(CREDENTIAL_REF_NAME.source).toBe('^[A-Za-z_][A-Za-z0-9_]*$')
  })
})

describe('readiness presentation', () => {
  it('turns ready into a plain success light with no sign-in command', () => {
    expect(readinessPresentation({ state: 'ready', message: null, signIn: null })).toEqual({
      tone: 'ready',
      labelKey: 'readiness.ready',
      message: null,
      command: null,
    })
  })

  it('carries the sign-in command verbatim for unauthenticated', () => {
    expect(readinessPresentation({
      state: 'unauthenticated',
      message: 'No CNB token is configured',
      signIn: { command: 'cnb login' },
    })).toEqual({
      tone: 'warning',
      labelKey: 'readiness.unauthenticated',
      message: 'No CNB token is configured',
      command: 'cnb login',
    })
  })

  it('shows no command when the host offered none', () => {
    expect(readinessPresentation({ state: 'unauthenticated', message: null, signIn: null }).command).toBeNull()
  })

  it('maps tool-missing and unavailable to a failure light with no command', () => {
    expect(readinessPresentation({ state: 'tool-missing', message: 'cnb missing', signIn: null })).toMatchObject({
      tone: 'error',
      labelKey: 'readiness.toolMissing',
      command: null,
    })
    expect(readinessPresentation({ state: 'unavailable', message: 'ECONNREFUSED', signIn: null })).toMatchObject({
      tone: 'error',
      labelKey: 'readiness.unavailable',
      command: null,
    })
  })

  it('treats an unknown state as unreachable instead of assuming ready', () => {
    expect(readinessPresentation({ state: 'future-state' as never, message: null, signIn: null })).toMatchObject({
      tone: 'error',
      labelKey: 'readiness.unavailable',
    })
  })
})

describe('per-repository presentation', () => {
  it('maps every connectivity state to a light and a label', () => {
    expect(repoPresentation('ready')).toEqual({ tone: 'ready', labelKey: 'repo.ready' })
    expect(repoPresentation('unauthenticated')).toEqual({ tone: 'warning', labelKey: 'repo.unauthenticated' })
    expect(repoPresentation('unavailable')).toEqual({ tone: 'error', labelKey: 'repo.unavailable' })
  })
})

describe('decodeStatus', () => {
  const valid = {
    host: 'cnb.cool',
    readiness: { state: 'ready', message: null, signIn: null },
    repos: [{ slug: 'alray-lab/dsh-lab', ok: true, state: 'ready', message: null }],
    partial: null,
  }

  it('accepts the Host result shape unchanged', () => {
    expect(decodeStatus(valid)).toEqual(valid)
  })

  it('normalizes absent optional message/signIn fields to null', () => {
    expect(decodeStatus({
      host: 'cnb.cool',
      readiness: { state: 'unauthenticated' },
      repos: [{ slug: 'a/b', ok: false, state: 'unauthenticated' }],
    })).toEqual({
      host: 'cnb.cool',
      readiness: { state: 'unauthenticated', message: null, signIn: null },
      repos: [{ slug: 'a/b', ok: false, state: 'unauthenticated', message: null }],
      partial: null,
    })
  })

  it('accepts a partial viewer read and rejects a malformed one', () => {
    const partial = {
      host: 'cnb.cool',
      at: '2026-12-12T08:00:00.000Z',
      failed: [{ repository: 'a/b', filter: 'authored', code: 'unavailable', message: 'boom' }],
    }
    expect(decodeStatus({ ...valid, partial })).toEqual({ ...valid, partial })
    expect(decodeStatus({ ...valid, partial: { host: 'cnb.cool', at: 'not a time', failed: [] } }))
      .toBeUndefined()
    expect(decodeStatus({ ...valid, partial: { ...partial, failed: [{ repository: 'a/b' }] } }))
      .toBeUndefined()
  })

  it('rejects a result whose readiness state is outside the contract', () => {
    expect(decodeStatus({ ...valid, readiness: { state: 'signed-in', message: null, signIn: null } })).toBeUndefined()
  })

  it('rejects a repo entry that is not a bounded connectivity record', () => {
    expect(decodeStatus({ ...valid, repos: [{ slug: 'a/b', ok: 'yes', state: 'ready', message: null }] }))
      .toBeUndefined()
    expect(decodeStatus({ ...valid, repos: [{ slug: 'a/b', ok: true, state: 'weird', message: null }] }))
      .toBeUndefined()
    expect(decodeStatus({ ...valid, repos: undefined })).toBeUndefined()
  })

  it('rejects non-object values and a missing host', () => {
    expect(decodeStatus(null)).toBeUndefined()
    expect(decodeStatus('cnb')).toBeUndefined()
    expect(decodeStatus({ ...valid, host: '' })).toBeUndefined()
  })

  it('bounds a hostile result to the probe maximum', () => {
    const repos = Array.from({ length: MAX_PROBE_REPOS + 5 }, (_, index) => ({
      slug: `owner/repo-${index}`,
      ok: true,
      state: 'ready',
      message: null,
    }))
    expect(decodeStatus({ ...valid, repos })?.repos).toHaveLength(MAX_PROBE_REPOS)
  })
})

describe('row configuration key', () => {
  it('is the package name and Loader row id joined by "#", as rowConfigKey builds it', () => {
    expect(ROW_CONFIG_KEY).toBe(`${packageJson.name}#forge-cnb`)
  })
})
