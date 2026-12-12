/**
 * Wire format shared by the verify:home probe and the harness that reads its output.
 *
 * The probe runs inside a real dsh boot and can only talk back through stdout, so the contract is one line per key:
 *
 *     PROBE <key>=<JSON value>
 *
 * The harness parses those lines and asserts on them instead of trusting dsh's exit code: a plugin whose import fails
 * makes dsh print `warning: 1 entry did not activate` and still exit 0.
 */

/** Identifies this probe's output, so the harness can reject a stale or foreign boot. */
export const PROBE_ID = 'verify-home'

/** Every probe line starts with this prefix; everything else on stdout is engine noise. */
export const PROBE_PREFIX = 'PROBE '

/** Keys in the order the probe prints them, so two runs of the same build produce byte-identical lines. */
export const PROBE_KEYS = Object.freeze([
  'probe',
  'require-cnb',
  'mounted',
  'cnb',
  'github',
  'cnb-remote',
  'github-remote',
  'exit',
])

/**
 * One remote per forge family. `ForgeDescription` carries no host list, so the host the provider claims is observed by
 * asking the real registry to map a remote URL of that host; the metadata object reports those observed hosts.
 */
export const PROBE_REMOTES = Object.freeze({
  cnb: 'https://cnb.cool/alray-lab/dsh-lab',
  github: 'https://github.com/alray-lab/dsh-lab',
})

/** A provider description plus the hosts its remote mapping proved. */
function describeProvider(description, remote) {
  if (description === null || description === undefined) return null
  return {
    forge: description.forge,
    label: description.label,
    changeRequestNoun: description.changeRequestNoun,
    hosts: remote ? [remote.host] : [],
  }
}

/**
 * Build the observation the probe prints.
 *
 * @param {object} raw
 * @param {boolean} raw.requireCnb whether PROBE_REQUIRE_CNB=1 asks for a registered cnb provider
 * @param {boolean} raw.mounted whether the loader has an active `forge-cnb` entry
 * @param {Record<string, object | null>} raw.descriptions `ctx.forge.describe(forge)` results by family
 * @param {Record<string, object | null>} raw.remotes `ctx.forge.repositoryFromRemote(url)` results by family
 * @param {number} raw.exitCode the code the probe asks the launcher to exit with
 */
export function buildObservation({ requireCnb, mounted, descriptions, remotes, exitCode }) {
  const observed = (forge) => describeProvider(descriptions?.[forge] ?? null, remotes?.[forge] ?? null)
  return {
    probe: PROBE_ID,
    'require-cnb': Boolean(requireCnb),
    mounted: Boolean(mounted),
    cnb: observed('cnb'),
    github: observed('github'),
    'cnb-remote': remotes?.cnb ?? null,
    'github-remote': remotes?.github ?? null,
    exit: exitCode,
  }
}

/** Render an observation as the probe's stdout block, one key per line in `PROBE_KEYS` order. */
export function serializeObservation(observation) {
  return PROBE_KEYS.map((key) => `${PROBE_PREFIX}${key}=${JSON.stringify(observation[key])}`).join('\n') + '\n'
}

/**
 * Parse probe lines out of a boot's stdout.
 *
 * @param {string} stdout
 * @returns {{values: Record<string, unknown>, malformed: {line: string, reason: string}[]}}
 */
export function parseProbeOutput(stdout) {
  const values = {}
  const malformed = []
  for (const raw of String(stdout).split(/\r?\n/)) {
    if (!raw.startsWith(PROBE_PREFIX)) continue
    const body = raw.slice(PROBE_PREFIX.length)
    const separator = body.indexOf('=')
    if (separator <= 0) {
      malformed.push({ line: raw, reason: 'missing key=value separator' })
      continue
    }
    const key = body.slice(0, separator)
    try {
      values[key] = JSON.parse(body.slice(separator + 1))
    } catch {
      malformed.push({ line: raw, reason: 'value is not JSON' })
    }
  }
  return { values, malformed }
}

/**
 * The exit code the probe asks the launcher for. `PROBE_REQUIRE_CNB=1` turns a missing cnb provider into a failure;
 * the default only requires that the local package mounted and that the registry answers for its control provider.
 */
export function probeExitCode({ requireCnb, mounted, cnb, github }) {
  if (!mounted || !github) return 3
  if (requireCnb && !cnb) return 3
  return 0
}
