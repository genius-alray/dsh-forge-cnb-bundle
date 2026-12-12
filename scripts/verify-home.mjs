#!/usr/bin/env node
/**
 * npm run verify:home — boot a throwaway DSH home end to end, then prove it stayed throwaway.
 *
 * What one run does, in the stages it reports on failure:
 *
 *   1. create-profile  `dsh --profile verify --from-default-profile headless --dump-config` creates a profile offline
 *                      under a throwaway `DSH_HOME`. The real `~/.dsh` is only read for the side-effect snapshot.
 *   2. install         Build this package and add two layers to the profile: the forge bundle (resolved from the dsh
 *                      installation, so no network) and this package. The package is installed with the offline
 *                      symlink recipe — a `file:` dependency plus `node_modules/@local/...` — because `dsh plugin add`
 *                      through pnpm hits a store-directory lock on this host.
 *   3. compose-check   `--dump-config` must contain the forge bundle's entries and `forge-cnb`.
 *   4. boot            `dsh --profile verify --patch <overlay>` boots the real loader and registry with the
 *                      `headless-runner` row disabled, so no model call can happen. `probe/index.mjs` is inserted by
 *                      the overlay, reads `ctx.forge`, prints `PROBE` lines, and exits with a probe-chosen code.
 *   5. assert          The `PROBE` lines (not dsh's exit code, which stays 0 even when a plugin import fails) must show
 *                      that `forge-cnb` mounted and that the registry answers; and the real `~/.dsh/profiles` must
 *                      still have the same profiles with the same `package.json`/`cordis.patch.yml` as before stage 1.
 *                      Session and cache files a live DSH writes there are not the harness's side effect.
 *
 * The probe reports the registered provider metadata (`forge`, `label`, `changeRequestNoun`, and the hosts its
 * `repositoryFromRemote` mapping proves) plus one contract output. Ticket 00 has no cnb provider yet, so a normal run
 * prints `PROBE cnb=null` and exits 0. `PROBE_REQUIRE_CNB=1 npm run verify:home` flips that: a missing `cnb` provider
 * becomes a failed `assert` stage. Ticket 01 flips the switch on for the default command.
 *
 * Environment:
 *   DSH_BIN                 dsh executable (default: `dsh` on PATH)
 *   DSH_VERIFY_HOME         throwaway root (default: `<repo>/.home/verify-home`, gitignored)
 *   DSH_VERIFY_KEEP=1       keep the throwaway root after the run, for inspection
 *   DSH_VERIFY_TIMEOUT_MS   boot deadline (default: 90000)
 *   PROBE_REQUIRE_CNB=1     require a registered `cnb` provider and its contract output
 *
 * The harness never binds a port, never calls a model, and writes only inside the throwaway root (plus the ignored
 * `lib/` build output). Exits 0 on success, 1 on a failed stage with `stage` / `expected` / `actual` on stderr.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseProbeOutput } from '../probe/contract.mjs'
import {
  LOCAL_PACKAGE,
  checkComposeDump,
  checkIsolation,
  composeProfileManifest,
  evaluateObservation,
  evaluateSideEffects,
  failure,
  formatFailure,
  realDshHome,
  snapshotProfiles,
  success,
} from './lib/verify-home.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROFILE = 'verify'
const DSH_BIN = process.env.DSH_BIN?.trim() || 'dsh'
const PROBE_REQUIRE_CNB = process.env.PROBE_REQUIRE_CNB === '1'
const KEEP = process.env.DSH_VERIFY_KEEP === '1'
const BOOT_TIMEOUT_MS = Number(process.env.DSH_VERIFY_TIMEOUT_MS ?? 90_000)
const COMMAND_TIMEOUT_MS = 120_000

function tail(text, lines = 20) {
  const kept = String(text ?? '').trimEnd().split(/\r?\n/)
  return kept.slice(-lines).join('\n')
}

/** Engine noise (the proxy warning and its trace hint) is not a failure and is filtered from diagnostics. */
function withoutNoise(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !/UNDICI|trace-warnings/.test(line))
    .join('\n')
    .trim()
}

function run(command, args, env, timeout = COMMAND_TIMEOUT_MS) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

function childEnvironment(throwaway) {
  const env = { ...process.env }
  // DSH_PROFILE / DSH_PROFILE_DIR are injected into tool shells by dsh-shell-env and point at the real profile; the
  // dsh CLI itself does not read them, but the booted plugins can see process.env, so the throwaway run must not.
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  env.DSH_HOME = join(throwaway, 'home')
  env.XDG_DATA_HOME = join(throwaway, 'xdg', 'data')
  env.XDG_CACHE_HOME = join(throwaway, 'xdg', 'cache')
  env.XDG_STATE_HOME = join(throwaway, 'xdg', 'state')
  env.XDG_CONFIG_HOME = join(throwaway, 'xdg', 'config')
  env.npm_config_cache = join(throwaway, 'npm-cache')
  env.NO_COLOR = '1'
  return env
}

function probeLines(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .filter((line) => line.startsWith('PROBE '))
}

async function createProfile(env) {
  const profileDir = join(env.DSH_HOME, 'profiles', PROFILE)
  const result = run(DSH_BIN, ['--profile', PROFILE, '--from-default-profile', 'headless', '--dump-config'], env)
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      return failure('create-profile', `${DSH_BIN} on PATH (or set DSH_BIN)`, result.error.message)
    }
    return failure('create-profile', `${DSH_BIN} ran to completion`, `${result.error.code ?? 'error'}: ${result.error.message}`)
  }
  if (result.status !== 0) {
    return failure(
      'create-profile',
      `${DSH_BIN} --from-default-profile headless exit 0`,
      `exit ${result.status}${result.signal ? ` (${result.signal})` : ''}: ${tail(withoutNoise(result.stderr))}`,
    )
  }
  if (!existsSync(join(profileDir, 'package.json'))) {
    return failure('create-profile', `profile manifest at ${profileDir}/package.json`, 'missing after --dump-config')
  }
  return success('create-profile', `profile ${PROFILE} created from the headless template`)
}

async function installProfile(env) {
  const profileDir = join(env.DSH_HOME, 'profiles', PROFILE)
  const manifestPath = join(profileDir, 'package.json')

  // Build first: the profile links to this checkout, whose exports point at `lib/`, which is gitignored.
  const build = run('npm', ['run', 'build', '--silent'], env)
  if (build.error) {
    return failure('install', 'npm run build runs', `${build.error.code ?? 'error'}: ${build.error.message}`)
  }
  if (build.status !== 0) {
    return failure('install', 'npm run build exit 0', `exit ${build.status}: ${tail(withoutNoise(build.stderr || build.stdout))}`)
  }
  if (!existsSync(join(REPO_ROOT, 'lib', 'index.js'))) {
    return failure('install', 'built package entry lib/index.js', 'missing after npm run build')
  }

  let manifest
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    return failure('install', `readable profile manifest at ${manifestPath}`, error.message)
  }
  let composed
  try {
    composed = composeProfileManifest(manifest, { repoRoot: REPO_ROOT })
  } catch (error) {
    return failure('install', 'profile manifest with dsh.profile.bundles', error.message)
  }
  try {
    await writeFile(manifestPath, JSON.stringify(composed, null, 2) + '\n')
    const linkPath = join(profileDir, 'node_modules', LOCAL_PACKAGE)
    await mkdir(dirname(linkPath), { recursive: true })
    await rm(linkPath, { recursive: true, force: true })
    await symlink(REPO_ROOT, linkPath, 'dir')
  } catch (error) {
    return failure('install', `linked ${LOCAL_PACKAGE} into ${profileDir}/node_modules`, error.message)
  }
  return success('install', `built this package and linked it as ${LOCAL_PACKAGE}`)
}

function composeCheck(env) {
  const result = run(DSH_BIN, ['--profile', PROFILE, '--dump-config'], env)
  if (result.error) {
    return failure('compose-check', `${DSH_BIN} --dump-config ran`, `${result.error.code ?? 'error'}: ${result.error.message}`)
  }
  if (result.status !== 0) {
    return failure(
      'compose-check',
      `${DSH_BIN} --dump-config exit 0`,
      `exit ${result.status}: ${tail(withoutNoise(result.stderr))}`,
    )
  }
  return checkComposeDump(result.stdout)
}

async function bootProbe(env) {
  const probePath = join(REPO_ROOT, 'probe', 'index.mjs')
  const overlayPath = join(env.DSH_HOME, 'probe-overlay.yml')
  await mkdir(dirname(overlayPath), { recursive: true })
  await writeFile(
    overlayPath,
    `# verify:home: disable the one-shot runner (no model call is possible) and insert the probe.\n`
      + `- id: headless-runner\n  disabled: true\n- insert:\n    - id: verify-home-probe\n      name: '${probePath}'\n`,
  )

  const result = run(DSH_BIN, ['--profile', PROFILE, '--patch', overlayPath], env, BOOT_TIMEOUT_MS)
  if (result.error) {
    return {
      ok: false,
      result: failure(
        'boot',
        `dsh booted with the probe and exited within ${BOOT_TIMEOUT_MS}ms`,
        `${result.error.code ?? 'error'}: ${result.error.message}`,
      ),
    }
  }
  if (result.signal) {
    return {
      ok: false,
      result: failure('boot', `probe exits itself within ${BOOT_TIMEOUT_MS}ms`, `killed by ${result.signal}`),
    }
  }

  const parsed = parseProbeOutput(result.stdout)
  if (parsed.malformed.length > 0) {
    return {
      ok: false,
      result: failure(
        'boot',
        'well-formed PROBE key=value lines on stdout',
        parsed.malformed.map((entry) => `${entry.line} (${entry.reason})`).join('; '),
      ),
    }
  }
  if (probeLines(result.stdout).length === 0) {
    return {
      ok: false,
      result: failure(
        'boot',
        'PROBE lines on stdout',
        `exit ${result.status}; stdout: ${tail(result.stdout) || '(empty)'}; stderr: ${tail(withoutNoise(result.stderr)) || '(empty)'}`,
      ),
    }
  }
  const activationFailures = withoutNoise(result.stderr)
    .split(/\r?\n/)
    .filter((line) => /did not activate|failed to import/.test(line))
  if (activationFailures.length > 0) {
    return {
      ok: false,
      result: failure('boot', 'every plugin entry activates', activationFailures.join('; ')),
    }
  }
  return {
    ok: true,
    result: success('boot', 'dsh booted the probe against the real loader and registry'),
    stdout: result.stdout,
    exitCode: result.status ?? -1,
  }
}

async function main() {
  const throwaway = resolve(process.env.DSH_VERIFY_HOME?.trim() || join(REPO_ROOT, '.home', 'verify-home'))
  const realHome = realDshHome(process.env)
  const profilesDir = join(realHome, 'profiles')

  const isolation = checkIsolation({ throwawayHome: throwaway, realHome })
  if (!isolation.ok) return report(isolation)

  const before = await snapshotProfiles(profilesDir)
  await rm(throwaway, { recursive: true, force: true })
  await mkdir(throwaway, { recursive: true })
  const env = childEnvironment(throwaway)

  try {
    const create = await createProfile(env)
    if (!create.ok) return report(create)
    progress(create)

    const install = await installProfile(env)
    if (!install.ok) return report(install)
    progress(install)

    const compose = composeCheck(env)
    if (!compose.ok) return report(compose)
    progress(compose)

    const boot = await bootProbe(env)
    if (!boot.ok) return report(boot.result)
    progress(boot.result)

    const parsed = parseProbeOutput(boot.stdout)
    const probes = evaluateObservation(parsed.values, { processExitCode: boot.exitCode, requireCnb: PROBE_REQUIRE_CNB })
    if (!probes.ok) {
      return report(probes, ['probe output:', ...probeLines(boot.stdout)])
    }
    progress(probes)

    const after = await snapshotProfiles(profilesDir)
    const sideEffects = evaluateSideEffects(before, after, { label: profilesDir })
    if (!sideEffects.ok) return report(sideEffects)
    progress(sideEffects)

    for (const line of probeLines(boot.stdout)) process.stdout.write(`${line}\n`)
    process.stdout.write('verify:home OK\n')
    return 0
  } finally {
    if (!KEEP) await rm(throwaway, { recursive: true, force: true })
  }
}

/** Stage progress goes to stderr, so stdout stays the probe payload and the final verdict. */
function progress(result) {
  process.stderr.write(`verify:home ${result.stage}: ok${result.message ? ` - ${result.message}` : ''}\n`)
}

function report(result, context = []) {
  for (const line of context) process.stderr.write(`${line}\n`)
  process.stderr.write(`${formatFailure(result)}\n`)
  if (KEEP) process.stderr.write('verify:home kept the throwaway home because DSH_VERIFY_KEEP=1\n')
  return 1
}

let code = 1
try {
  code = await main()
} catch (error) {
  process.stderr.write(`${formatFailure(failure('assert', 'verify:home completes without an internal error', error?.stack ?? String(error)))}\n`)
}
process.exitCode = code
