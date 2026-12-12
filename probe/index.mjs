/**
 * Probe plugin for `npm run verify:home`. The harness mounts this file through a `--patch` overlay into a real dsh boot
 * with the `headless-runner` row disabled, so nothing here can call a model or bind a port.
 *
 * Inside a real boot it reads the real loader and the real forge registry, prints one `PROBE` line per observation, and
 * asks the launcher to exit with a probe-chosen code. The harness asserts on those lines, never on dsh's exit code
 * alone: a plugin whose import fails only makes dsh print `warning: 1 entry did not activate` and still exit 0.
 *
 * `PROBE_REQUIRE_CNB=1` makes a missing `cnb` provider a failure (exit 3). Ticket 01 turns that on once the provider
 * registers; ticket 00 runs with the switch off and reports `PROBE cnb=null`.
 *
 * The probe directory is deliberately outside the package's `files` list, so the probe never ships to users.
 */

import { PROBE_REMOTES, buildObservation, probeExitCode, serializeObservation } from './contract.mjs'

export const name = 'verify-home-probe'

/** Without the forge service there is nothing to observe, and `apply` would run before the registry exists. */
export const inject = ['forge']

/** Sibling entries mount concurrently, so the registry is polled instead of read once. */
const WAIT_MS = 5_000
const POLL_MS = 25

function readRegistry(ctx) {
  const descriptions = {}
  const remotes = {}
  for (const [forge, url] of Object.entries(PROBE_REMOTES)) {
    descriptions[forge] = ctx.forge.describe(forge) ?? null
    remotes[forge] = ctx.forge.repositoryFromRemote(url) ?? null
  }
  const mounted = ctx.loader.entries().some(
    (entry) => entry.options?.id === 'forge-cnb' && Boolean(entry.fiber),
  )
  return { descriptions, remotes, mounted }
}

export async function apply(ctx) {
  const requireCnb = process.env.PROBE_REQUIRE_CNB === '1'
  const deadline = Date.now() + WAIT_MS
  let state = readRegistry(ctx)
  while (Date.now() < deadline && (!state.descriptions.github || (requireCnb && !state.descriptions.cnb))) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    state = readRegistry(ctx)
  }

  const exitCode = probeExitCode({
    requireCnb,
    mounted: state.mounted,
    cnb: state.descriptions.cnb,
    github: state.descriptions.github,
  })
  const observation = buildObservation({ requireCnb, ...state, exitCode })

  // Write first and exit from the write callback, so a piped stdout is fully flushed before the launcher exits.
  process.stdout.write(serializeObservation(observation), () => {
    const appExit = ctx.get('appExit')
    if (typeof appExit === 'function') {
      appExit(exitCode)
      return
    }
    process.exit(exitCode)
  })
}
