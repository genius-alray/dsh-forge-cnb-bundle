import { createHash } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { PROBE_ID } from '../../probe/contract.mjs'

/**
 * Pure half of `scripts/verify-home.mjs`: everything the harness decides that does not need a child process, a
 * filesystem tree, or a clock. Keeping it here lets `test/verify-home.test.ts` pin the stage contract, the manifest
 * composition, and the probe payload assertions without booting dsh.
 */

/** The stages the harness reports, in execution order. A failure names exactly one of them. */
export const STAGES = Object.freeze(['create-profile', 'install', 'compose-check', 'boot', 'assert'])

/** The forge bundle ships as a dependency of the dsh installation, so a profile needs only a layer entry. */
export const FORGE_BUNDLE = '@deepseek-ai/dsh-experimental-forge-bundle'

/** This package, installed into the throwaway profile through the offline symlink recipe. */
export const LOCAL_PACKAGE = '@local/dsh-forge-cnb-bundle'

/**
 * The lines `--dump-config` must contain. The two `# ==` headers prove both layers composed; the entry ids prove the
 * forge bundle's plugins and this package's plugin are in the tree.
 */
export const COMPOSE_MARKERS = Object.freeze([
  `# == ${FORGE_BUNDLE}`,
  '- id: forge',
  '- id: forge-github',
  `# == ${LOCAL_PACKAGE}`,
  '- id: forge-cnb',
])

function assertStage(stage) {
  if (!STAGES.includes(stage)) throw new TypeError(`unknown verify:home stage ${JSON.stringify(stage)}`)
}

/** A failed stage, carrying the expected and actual values the harness prints. */
export function failure(stage, expected, actual) {
  assertStage(stage)
  return {
    ok: false,
    stage,
    expected: String(expected),
    actual: String(actual),
    message: `${stage}: expected ${expected}; actual ${actual}`,
  }
}

/** A stage that passed; the message says what it established. */
export function success(stage, message = '') {
  assertStage(stage)
  return { ok: true, stage, expected: '', actual: '', message }
}

/**
 * @typedef {object} ProfileManifest
 * @property {string} [name]
 * @property {Record<string, string>} [dependencies]
 * @property {{ profile: { bundles: string[] } }} dsh
 */

/**
 * Add the forge bundle layer and this package to a fresh profile manifest.
 *
 * Both `dsh.profile.bundles` entries are required: the bundle's layer and the package's own patch only compose when the
 * names are listed. The `file:` dependency plus a `node_modules/@local` symlink is the offline install, because the
 * pnpm tarball path keeps a store lock on this host.
 *
 * @param {ProfileManifest} manifest parsed profile `package.json`
 * @param {{ repoRoot: string }} options absolute path this package is linked from
 * @returns {ProfileManifest} a new manifest, leaving the argument untouched
 */
export function composeProfileManifest(manifest, { repoRoot }) {
  if (manifest === null || typeof manifest !== 'object') throw new TypeError('profile manifest must be an object')
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw new TypeError('profile manifest has no dsh.profile.bundles array')

  const next = structuredClone(manifest)
  for (const layer of [FORGE_BUNDLE, LOCAL_PACKAGE]) {
    if (!next.dsh.profile.bundles.includes(layer)) next.dsh.profile.bundles.push(layer)
  }
  next.dependencies ??= {}
  next.dependencies[LOCAL_PACKAGE] = `file:${repoRoot}`
  return next
}

/** Render a failed stage as the three lines the harness writes to stderr. */
export function formatFailure(result) {
  assertStage(result.stage)
  const actual = String(result.actual).replace(/\r?\n(?!$)/g, '\n  ')
  return `FAIL stage=${result.stage}\nexpected=${result.expected}\nactual=${actual}`
}

/**
 * Check the composed tree from `--dump-config`.
 *
 * @param {string} dump stdout of `dsh --profile verify --dump-config`
 * @param {readonly string[]} [markers] lines the composed tree must contain
 * @returns {{ok: boolean, stage: string, expected: string, actual: string, message: string}}
 */
export function checkComposeDump(dump, markers = COMPOSE_MARKERS) {
  const text = String(dump)
  const missing = markers.filter((marker) => !text.includes(marker))
  if (missing.length === 0) {
    return success('compose-check', `--dump-config composed ${markers.length} expected markers`)
  }
  return failure(
    'compose-check',
    `--dump-config contains ${markers.map((marker) => JSON.stringify(marker)).join(', ')}`,
    `missing ${missing.map((marker) => JSON.stringify(marker)).join(', ')}`,
  )
}

/**
 * The user's real dsh home. `DSH_HOME` from the inherited environment wins, because that is where a running dsh reads
 * and writes; otherwise dsh defaults to `~/.dsh`.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string} absolute path
 */
export function realDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim()
  return configured ? resolve(configured) : join(homedir(), '.dsh')
}

function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/**
 * Refuse any layout where deleting or writing the throwaway home could reach the real one. The harness removes its
 * throwaway root before and after every run, so this check is what keeps a misconfigured `DSH_VERIFY_HOME` from
 * deleting `~/.dsh`.
 *
 * @param {{throwawayHome: string, realHome: string}} paths absolute paths
 */
export function checkIsolation({ throwawayHome, realHome }) {
  const throwaway = resolve(throwawayHome)
  const real = resolve(realHome)
  if (isInside(throwaway, real) || isInside(real, throwaway)) {
    return failure(
      'create-profile',
      `throwaway DSH_HOME that is neither inside nor around the real one (${real})`,
      `DSH_VERIFY_HOME=${throwaway} overlaps the real dsh home ${real}`,
    )
  }
  return success('create-profile', `throwaway home ${throwaway} is isolated from the real home ${real}`)
}

function hasMetadata(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.forge === 'string'
    && typeof value.label === 'string'
    && typeof value.changeRequestNoun === 'string'
    && Array.isArray(value.hosts)
}

function show(value) {
  return value === undefined ? 'undefined' : JSON.stringify(value)
}

/**
 * Assert the probe's observation. This is the stage that replaces `dsh`'s exit code: a plugin import failure still
 * exits 0, so the contract is the printed metadata itself.
 *
 * `PROBE_REQUIRE_CNB=1` asks for a registered cnb provider and its `repositoryFromRemote` mapping. The default allows
 * the provider to be absent, which is the state of ticket 00 before ticket 01 registers it.
 *
 * @param {Record<string, unknown>} values parsed `PROBE` lines
 * @param {{processExitCode: number, requireCnb: boolean}} options
 */
export function evaluateObservation(values, { processExitCode, requireCnb }) {
  if (values.probe !== PROBE_ID) {
    return failure('assert', `PROBE probe=${JSON.stringify(PROBE_ID)}`, `probe=${show(values.probe)}`)
  }
  if (values['require-cnb'] !== requireCnb) {
    return failure('assert', `PROBE require-cnb=${requireCnb} (PROBE_REQUIRE_CNB)`, `require-cnb=${show(values['require-cnb'])}`)
  }
  if (values.mounted !== true) {
    return failure('assert', 'forge-cnb loader entry mounted (mounted=true)', `mounted=${show(values.mounted)}`)
  }
  if (!hasMetadata(values.github) || values.github.forge !== 'github') {
    return failure('assert', 'control provider github registered (github={forge:"github",label,changeRequestNoun,hosts})', `github=${show(values.github)}`)
  }
  if (requireCnb) {
    if (!hasMetadata(values.cnb) || values.cnb.forge !== 'cnb') {
      return failure('assert', 'provider cnb registered (PROBE_REQUIRE_CNB=1)', `cnb=${show(values.cnb)}`)
    }
    if (!values.cnb.hosts.includes('cnb.cool')) {
      return failure('assert', 'cnb metadata hosts includes "cnb.cool"', `hosts=${show(values.cnb.hosts)}`)
    }
    if (values['cnb-remote'] === null || values['cnb-remote'] === undefined || values['cnb-remote'].forge !== 'cnb') {
      return failure(
        'assert',
        'repositoryFromRemote("https://cnb.cool/alray-lab/dsh-lab") maps to the cnb provider',
        `cnb-remote=${show(values['cnb-remote'])}`,
      )
    }
  }
  if (values.exit !== 0) {
    return failure('assert', 'PROBE exit=0', `exit=${show(values.exit)}`)
  }
  if (processExitCode !== 0) {
    return failure('assert', 'process exit code 0', `process exit code ${processExitCode}`)
  }
  return success(
    'assert',
    requireCnb
      ? 'cnb provider registered with its metadata and contract output'
      : 'registry live and forge-cnb mounted; cnb absent as expected before ticket 01',
  )
}

/** The two files per profile the harness promises not to change. Session/cache files are written by a live dsh. */
export const PROFILE_MANIFESTS = Object.freeze(['package.json', 'cordis.patch.yml'])

/**
 * Fingerprint the part of `~/.dsh/profiles` the harness promises to leave alone.
 *
 * A running DSH Web GUI writes session and cache files inside a profile directory, and that is not a harness
 * side effect. What the harness must never do is add or remove a profile, or change a profile's
 * `package.json`/`cordis.patch.yml`. Only those facts are fingerprinted; a directory's own mtime is not
 * recorded, because writing a session file changes it without changing any of the promises.
 *
 * A missing directory is an empty tree, because a host that never ran dsh has no `profiles/` and that must
 * not turn into a harness failure.
 *
 * @param {string} dir absolute `profiles/` directory
 * @returns {Promise<{hash: string, entries: string[]}>}
 */
export async function snapshotProfiles(dir) {
  const entries = []
  let dirents
  try {
    dirents = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { hash: createHash('sha256').update('').digest('hex'), entries }
    throw error
  }
  for (const dirent of dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!dirent.isDirectory()) {
      // A stray file directly under `profiles/` is still something the harness must not add or remove.
      const stat = await lstat(join(dir, dirent.name))
      entries.push(`${dirent.name}\tfile\t${Math.trunc(stat.mtimeMs)}\t${stat.size}`)
      continue
    }
    // The profile's own existence is the promise; its directory mtime is not.
    entries.push(`${dirent.name}\tdir`)
    for (const name of PROFILE_MANIFESTS) {
      const path = join(dir, dirent.name, name)
      let stat
      try {
        stat = await lstat(path)
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      entries.push(`${dirent.name}/${name}\tfile\t${Math.trunc(stat.mtimeMs)}\t${stat.size}`)
    }
  }
  entries.sort()
  return { hash: createHash('sha256').update(entries.join('\n')).digest('hex'), entries }
}

/** Paths that differ between two snapshots, as `added: path`, `removed: path`, or `changed: path`. */
export function diffSnapshots(before, after) {
  const index = (snapshot) => new Map(
    snapshot.entries.map((line) => [line.slice(0, line.indexOf('\t')), line]),
  )
  const beforeIndex = index(before)
  const afterIndex = index(after)
  const diff = []
  for (const [path, line] of afterIndex) {
    if (!beforeIndex.has(path)) diff.push(`added: ${path}`)
    else if (beforeIndex.get(path) !== line) diff.push(`changed: ${path}`)
  }
  for (const path of beforeIndex.keys()) {
    if (!afterIndex.has(path)) diff.push(`removed: ${path}`)
  }
  return diff.sort()
}

/**
 * Assert that a tree the harness promised not to touch did not change.
 *
 * @param {{hash: string, entries: string[]}} before
 * @param {{hash: string, entries: string[]}} after
 * @param {{label: string}} options how the tree is named in the result
 */
export function evaluateSideEffects(before, after, { label }) {
  if (before.hash === after.hash) {
    return success('assert', `${label} unchanged (sha256 ${after.hash})`)
  }
  return failure(
    'assert',
    `${label} unchanged (sha256 ${before.hash})`,
    `${label} changed: ${diffSnapshots(before, after).join(', ')} (sha256 ${after.hash})`,
  )
}
