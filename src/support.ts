/**
 * The small helpers every provider module shares.
 *
 * These exist once so a behaviour cannot drift between the read paths, the write paths, and the transport
 * resolution they all spend. Everything here is pure except `resolveTransport`, which resolves a token and
 * builds the one transport for a host.
 */

/** An empty CNB string means "absent"; the contract wants null or undefined there, not `""`. */
export function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}
