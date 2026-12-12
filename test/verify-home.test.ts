import { describe, expect, it } from 'vitest'
import {
  COMPOSE_MARKERS,
  FORGE_BUNDLE,
  LOCAL_PACKAGE,
  checkComposeDump,
  checkIsolation,
  composeProfileManifest,
  diffSnapshots,
  evaluateObservation,
  evaluateSideEffects,
  failure,
  formatFailure,
  realDshHome,
  snapshotProfiles,
} from '../scripts/lib/verify-home.mjs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROBE_ID,
  PROBE_KEYS,
  buildObservation,
  parseProbeOutput,
  probeExitCode,
  serializeObservation,
} from '../probe/contract.mjs'

/** A fresh `headless` template manifest, as `dsh --from-default-profile headless` writes it. */
function templateManifest(): {
  name: string
  private: boolean
  dependencies: Record<string, string>
  dsh: { profile: { bundles: string[] } }
} {
  return {
    name: 'dsh-profile-verify',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }
}

describe('composeProfileManifest', () => {
  it('adds the forge bundle and the local package to the profile bundles, and the package as a file dependency', () => {
    const next = composeProfileManifest(templateManifest(), { repoRoot: '/repo' })
    expect(next.dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-headless',
      FORGE_BUNDLE,
      LOCAL_PACKAGE,
    ])
    expect(next.dependencies).toEqual({ [LOCAL_PACKAGE]: 'file:/repo' })
  })

  it('is idempotent, so re-running the harness does not duplicate layers', () => {
    const once = composeProfileManifest(templateManifest(), { repoRoot: '/repo' })
    const twice = composeProfileManifest(once, { repoRoot: '/repo' })
    expect(twice).toEqual(once)
  })

  it('leaves the manifest it was given untouched', () => {
    const before = templateManifest()
    const snapshot = structuredClone(before)
    composeProfileManifest(before, { repoRoot: '/repo' })
    expect(before).toEqual(snapshot)
  })

  it('rejects a manifest without a bundle list rather than silently inventing one', () => {
    expect(() => composeProfileManifest({ name: 'x' } as never, { repoRoot: '/repo' })).toThrow(/bundles/)
  })
})

describe('checkComposeDump', () => {
  const dump = COMPOSE_MARKERS.join('\nother entries\n')

  it('passes when the composed tree carries the forge bundle and forge-cnb', () => {
    const result = checkComposeDump(dump)
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('compose-check')
  })

  it('names every missing marker in the actual value', () => {
    const result = checkComposeDump('- id: forge\n- id: forge-github\n')
    expect(result.ok).toBe(false)
    expect(result.stage).toBe('compose-check')
    expect(result.actual).toContain(FORGE_BUNDLE)
    expect(result.actual).toContain(LOCAL_PACKAGE)
    expect(result.actual).toContain('id: forge-cnb')
    expect(result.expected).toContain('id: forge-cnb')
  })
})

describe('formatFailure', () => {
  it('prints the stage, expected, and actual values', () => {
    const text = formatFailure(failure('compose-check', 'id: forge-cnb', 'missing'))
    expect(text).toBe('FAIL stage=compose-check\nexpected=id: forge-cnb\nactual=missing')
  })

  it('indents continuation lines so multi-line stderr stays readable', () => {
    const text = formatFailure(failure('boot', 'exit 0', 'line one\nline two'))
    expect(text).toBe('FAIL stage=boot\nexpected=exit 0\nactual=line one\n  line two')
  })
})

describe('realDshHome', () => {
  it('uses the inherited DSH_HOME, which is where the user really runs dsh', () => {
    expect(realDshHome({ DSH_HOME: '/home/someone/.dsh' })).toBe('/home/someone/.dsh')
  })

  it('falls back to ~/.dsh when DSH_HOME is unset', () => {
    expect(realDshHome({})).toBe(join(homedir(), '.dsh'))
  })
})

describe('checkIsolation', () => {
  it('accepts a throwaway home outside the real one', () => {
    const result = checkIsolation({ throwawayHome: '/repo/.home/verify-home', realHome: '/home/someone/.dsh' })
    expect(result.ok).toBe(true)
  })

  it('refuses to treat the real home itself as throwaway, because it deletes it first', () => {
    const result = checkIsolation({ throwawayHome: '/home/someone/.dsh', realHome: '/home/someone/.dsh' })
    expect(result.ok).toBe(false)
    expect(result.stage).toBe('create-profile')
    expect(result.actual).toContain('/home/someone/.dsh')
  })

  it('refuses a throwaway home nested inside the real one', () => {
    const result = checkIsolation({ throwawayHome: '/home/someone/.dsh/verify', realHome: '/home/someone/.dsh' })
    expect(result.ok).toBe(false)
  })

  it('refuses a real home nested inside the throwaway one, which cleanup would delete', () => {
    const result = checkIsolation({ throwawayHome: '/tmp/x', realHome: '/tmp/x/.dsh' })
    expect(result.ok).toBe(false)
  })
})

const GITHUB_DESCRIPTION = { forge: 'github', label: 'GitHub', changeRequestNoun: 'pull-request' }
const CNB_DESCRIPTION = { forge: 'cnb', label: 'CNB', changeRequestNoun: 'merge-request' }
const GITHUB_REMOTE = { forge: 'github', host: 'github.com', owner: 'alray-lab', name: 'dsh-lab' }
const CNB_REMOTE = { forge: 'cnb', host: 'cnb.cool', owner: 'alray-lab', name: 'dsh-lab' }

function observationInput(overrides = {}) {
  return {
    requireCnb: false,
    mounted: true,
    descriptions: { cnb: null, github: GITHUB_DESCRIPTION },
    remotes: { cnb: null, github: GITHUB_REMOTE },
    exitCode: 0,
    ...overrides,
  }
}

describe('buildObservation', () => {
  it('joins a provider description with the host its remote mapping proves, and records cnb as absent', () => {
    const observation = buildObservation(observationInput())
    expect(observation.probe).toBe(PROBE_ID)
    expect(observation['require-cnb']).toBe(false)
    expect(observation.mounted).toBe(true)
    expect(observation.cnb).toBeNull()
    expect(observation.github).toEqual({ ...GITHUB_DESCRIPTION, hosts: ['github.com'] })
    expect(observation['cnb-remote']).toBeNull()
    expect(observation['github-remote']).toEqual(GITHUB_REMOTE)
    expect(observation.exit).toBe(0)
  })

  it('reports the cnb metadata and contract output once ticket 01 registers the provider', () => {
    const observation = buildObservation(observationInput({
      requireCnb: true,
      descriptions: { cnb: CNB_DESCRIPTION, github: GITHUB_DESCRIPTION },
      remotes: { cnb: CNB_REMOTE, github: GITHUB_REMOTE },
    }))
    expect(observation.cnb).toEqual({ ...CNB_DESCRIPTION, hosts: ['cnb.cool'] })
    expect(observation['cnb-remote']).toEqual(CNB_REMOTE)
    expect(observation['require-cnb']).toBe(true)
  })

  it('leaves the raw provider description untouched', () => {
    const description = { ...GITHUB_DESCRIPTION }
    buildObservation(observationInput({ descriptions: { cnb: null, github: description } }))
    expect(description).toEqual(GITHUB_DESCRIPTION)
  })
})

describe('serializeObservation', () => {
  it('prints every probe key in a fixed order as one JSON-marked line each', () => {
    const text = serializeObservation(buildObservation(observationInput()))
    const lines = text.trimEnd().split('\n')
    expect(lines).toHaveLength(PROBE_KEYS.length)
    expect(lines.map((line) => line.slice('PROBE '.length, line.indexOf('=')))).toEqual([...PROBE_KEYS])
    expect(lines.every((line) => line.startsWith('PROBE '))).toBe(true)
  })

  it('round-trips through parseProbeOutput, ignoring engine noise', () => {
    const observation = buildObservation(observationInput())
    const stdout = `booting\n${serializeObservation(observation)}done\n`
    const parsed = parseProbeOutput(stdout)
    expect(parsed.values).toEqual(observation)
    expect(parsed.malformed).toEqual([])
  })
})

describe('parseProbeOutput', () => {
  it('collects malformed probe lines instead of throwing', () => {
    const parsed = parseProbeOutput('PROBE novalue\nPROBE broken=not-json\nPROBE mounted=true\n')
    expect(parsed.values.mounted).toBe(true)
    expect(parsed.malformed.map((entry) => entry.line)).toEqual(['PROBE novalue', 'PROBE broken=not-json'])
  })
})

describe('probeExitCode', () => {
  it('exits 0 when the registry is live and cnb is optional, even while cnb is absent', () => {
    expect(probeExitCode({ requireCnb: false, mounted: true, cnb: null, github: GITHUB_DESCRIPTION })).toBe(0)
  })

  it('exits non-zero when the local package did not mount', () => {
    expect(probeExitCode({ requireCnb: false, mounted: false, cnb: null, github: GITHUB_DESCRIPTION })).toBe(3)
  })

  it('exits non-zero when PROBE_REQUIRE_CNB=1 has no cnb provider to find', () => {
    expect(probeExitCode({ requireCnb: true, mounted: true, cnb: null, github: GITHUB_DESCRIPTION })).toBe(3)
  })

  it('exits 0 when PROBE_REQUIRE_CNB=1 finds the cnb provider', () => {
    expect(probeExitCode({ requireCnb: true, mounted: true, cnb: CNB_DESCRIPTION, github: GITHUB_DESCRIPTION })).toBe(0)
  })
})

describe('evaluateObservation', () => {
  const evaluate = (overrides = {}, options = {}) => evaluateObservation(
    buildObservation(observationInput(overrides)),
    { processExitCode: 0, requireCnb: false, ...options },
  )

  it('passes by default while ticket 00 has no cnb provider to register', () => {
    const result = evaluate()
    expect(result.ok).toBe(true)
    expect(result.stage).toBe('assert')
    expect(result.message).toContain('cnb absent')
  })

  it('fails when the local package did not mount, even though dsh exited 0', () => {
    const result = evaluate({ mounted: false })
    expect(result.ok).toBe(false)
    expect(result.actual).toBe('mounted=false')
  })

  it('fails when the registry answers no control provider, proving the registry was not really live', () => {
    const result = evaluate({ descriptions: { cnb: null, github: null } })
    expect(result.ok).toBe(false)
    expect(result.expected).toContain('github')
    expect(result.actual).toContain('github=null')
  })

  it('fails under PROBE_REQUIRE_CNB=1 while no cnb provider is registered, naming the switch', () => {
    const result = evaluate({ requireCnb: true }, { requireCnb: true })
    expect(result.ok).toBe(false)
    expect(result.expected).toContain('PROBE_REQUIRE_CNB=1')
    expect(result.actual).toBe('cnb=null')
  })

  it('fails when the probe did not see PROBE_REQUIRE_CNB=1, so the switch was not plumbed through', () => {
    const result = evaluate({ requireCnb: false }, { requireCnb: true })
    expect(result.ok).toBe(false)
    expect(result.expected).toBe('PROBE require-cnb=true (PROBE_REQUIRE_CNB)')
    expect(result.actual).toBe('require-cnb=false')
  })

  it('fails when cnb registers but its hosts evidence is missing', () => {
    const result = evaluate({
      requireCnb: true,
      descriptions: { cnb: CNB_DESCRIPTION, github: GITHUB_DESCRIPTION },
      remotes: { cnb: null, github: GITHUB_REMOTE },
    }, { requireCnb: true })
    expect(result.ok).toBe(false)
    expect(result.actual).toContain('hosts=[]')
  })

  it('passes under PROBE_REQUIRE_CNB=1 once ticket 01 registers cnb with its contract output', () => {
    const result = evaluate({
      requireCnb: true,
      descriptions: { cnb: CNB_DESCRIPTION, github: GITHUB_DESCRIPTION },
      remotes: { cnb: CNB_REMOTE, github: GITHUB_REMOTE },
    }, { requireCnb: true })
    expect(result.ok).toBe(true)
    expect(result.message).toContain('cnb provider registered')
  })

  it('fails when the probe asked for a non-zero exit even if every marker looks right', () => {
    const result = evaluate({ exitCode: 3 })
    expect(result.ok).toBe(false)
    expect(result.actual).toBe('exit=3')
  })

  it('fails when the process exit code disagrees with an apparently clean probe', () => {
    const result = evaluate({}, { processExitCode: 2 })
    expect(result.ok).toBe(false)
    expect(result.actual).toBe('process exit code 2')
  })

  it('fails when the stdout came from another probe', () => {
    const observation = buildObservation(observationInput())
    const result = evaluateObservation({ ...observation, probe: 'other' }, { processExitCode: 0, requireCnb: false })
    expect(result.ok).toBe(false)
    expect(result.actual).toBe('probe="other"')
  })
})

describe('snapshotProfiles and evaluateSideEffects', () => {
  /** A throwaway `profiles/` root with one complete profile. */
  async function profileHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'verify-home-profiles-'))
    await mkdir(join(dir, 'verify'), { recursive: true })
    await writeFile(join(dir, 'verify', 'package.json'), '{"name":"dsh-profile-verify"}\n')
    await writeFile(join(dir, 'verify', 'cordis.patch.yml'), '- id: forge\n')
    return dir
  }

  it('detects an added profile, so the side-effect assertion cannot pass vacuously', async () => {
    const dir = await profileHome()
    try {
      const before = await snapshotProfiles(dir)
      await mkdir(join(dir, 'extra'))
      const after = await snapshotProfiles(dir)

      expect(after.hash).not.toBe(before.hash)
      expect(diffSnapshots(before, after)).toEqual(['added: extra'])
      const result = evaluateSideEffects(before, after, { label: '~/.dsh/profiles' })
      expect(result.ok).toBe(false)
      expect(result.stage).toBe('assert')
      expect(result.actual).toContain('added: extra')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('detects a changed profile manifest and a removed profile', async () => {
    const dir = await profileHome()
    try {
      await mkdir(join(dir, 'gone'))
      await writeFile(join(dir, 'gone', 'package.json'), '{}\n')
      const before = await snapshotProfiles(dir)

      await writeFile(join(dir, 'verify', 'package.json'), '{"name":"changed"}\n')
      await rm(join(dir, 'gone'), { recursive: true })
      const after = await snapshotProfiles(dir)

      expect(diffSnapshots(before, after).sort()).toEqual([
        'changed: verify/package.json',
        'removed: gone',
        'removed: gone/package.json',
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ignores session and cache files a live dsh writes inside a profile', async () => {
    const dir = await profileHome()
    try {
      const before = await snapshotProfiles(dir)
      await writeFile(join(dir, 'verify', 'session.json'), '{"messages":[]}\n')
      await mkdir(join(dir, 'verify', 'node_modules'), { recursive: true })
      await writeFile(join(dir, 'verify', 'node_modules', 'cache.json'), 'x')
      const after = await snapshotProfiles(dir)

      expect(after.hash).toBe(before.hash)
      expect(evaluateSideEffects(before, after, { label: '~/.dsh/profiles' }).ok).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('passes when the profiles and their manifests are unchanged', async () => {
    const dir = await profileHome()
    try {
      const before = await snapshotProfiles(dir)
      const after = await snapshotProfiles(dir)
      const result = evaluateSideEffects(before, after, { label: '~/.dsh/profiles' })
      expect(result.ok).toBe(true)
      expect(result.message).toContain('~/.dsh/profiles unchanged')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('treats a missing directory as an empty tree rather than an error', async () => {
    const snapshot = await snapshotProfiles(join(tmpdir(), `verify-home-does-not-exist-${process.pid}`))
    expect(snapshot.entries).toEqual([])
  })
})
