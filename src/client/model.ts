/**
 * Browser-side logic for the CNB settings page, kept free of React so it can be unit-tested in Node.
 *
 * Three genuinely logic-bearing pieces live here:
 *
 *   1. the `watchRepos` textarea's normalization and inline validation, which must agree with the Host schema
 *      (`REPOSITORY_SLUG` is the same RegExp object the Host uses);
 *   2. readiness/per-repository presentation, which turns the Host's contract vocabulary into a light and a
 *      dictionary key the component renders;
 *   3. the defensive decoder for the Host's `status` RPC result, so a version skew shows an error instead of
 *      rendering half a page.
 */

import {
  MAX_PROBE_REPOS,
  REPOSITORY_SLUG,
  type ReadinessState,
  type ReadinessView,
  type RepoConnectivity,
  type RepoState,
  type StatusValue,
  type ViewerPartialView,
  type ViewerReadIssue,
} from '../protocol.ts'

/** Credential reference grammar the generated `remote.credentials` namespace enforces. */
export const CREDENTIAL_REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** One rejected textarea line. */
export interface WatchRepoLineError {
  /** 1-based line number in the textarea, so the message points where the user must look. */
  readonly line: number
  /** Trimmed text of the rejected line. */
  readonly text: string
}

/** Parsed textarea: the values a save would submit, plus the lines it would not. */
export interface WatchRepoDraft {
  /** Valid, trimmed, de-duplicated slugs in input order. */
  readonly values: readonly string[]
  /** Rejected lines in input order; a non-empty list blocks the save. */
  readonly errors: readonly WatchRepoLineError[]
}

/**
 * Split the `watchRepos` textarea into the values the Host schema would accept.
 *
 * Blank lines are separators, not entries. Every non-blank line is trimmed; an invalid line is reported and
 * excluded from {@link WatchRepoDraft.values}, so the save path can never write a value the Host would refuse.
 * Duplicates are collapsed to their first occurrence.
 *
 * @param text - raw textarea text.
 * @returns valid values and the rejected lines.
 */
export function parseWatchRepos(text: string): WatchRepoDraft {
  const values: string[] = []
  const errors: WatchRepoLineError[] = []
  const seen = new Set<string>()
  const lines = text.split(/\r?\n/)
  for (const [index, raw] of lines.entries()) {
    const value = raw.trim()
    if (value.length === 0) continue
    if (!REPOSITORY_SLUG.test(value)) {
      errors.push({ line: index + 1, text: value })
      continue
    }
    if (seen.has(value)) continue
    seen.add(value)
    values.push(value)
  }
  return { values, errors }
}

/**
 * Render a watch list as one-slug-per-line textarea text.
 * @param values - accepted slugs.
 * @returns the textarea text; an empty list is the empty string.
 */
export function formatWatchRepos(values: readonly string[]): string {
  return values.join('\n')
}

/**
 * The credential reference holding the token: the configured `tokenEnv` name, defaulting the way the Host does.
 * @param tokenEnv - the provider configuration's environment-variable name.
 * @returns the reference to pass to `remote.credentials`.
 */
export function tokenRefOf(tokenEnv: string | undefined): string {
  const trimmed = typeof tokenEnv === 'string' ? tokenEnv.trim() : ''
  return trimmed.length === 0 ? 'CNB_TOKEN' : trimmed
}

/**
 * Whether a name may be used as a credential reference; `remote.credentials` rejects the whole call otherwise.
 * @param value - candidate reference name.
 * @returns true for `^[A-Za-z_][A-Za-z0-9_]*$`.
 */
export function isCredentialRefName(value: string): boolean {
  return CREDENTIAL_REF_NAME.test(value)
}

/** Which status light the readiness state draws. */
export type StatusTone = 'ready' | 'warning' | 'error'

/** Dictionary keys the readiness light can use. */
export type ReadinessLabelKey =
  | 'readiness.ready'
  | 'readiness.unauthenticated'
  | 'readiness.toolMissing'
  | 'readiness.unavailable'

/** Everything the readiness light renders, derived once from the Host's answer. */
export interface ReadinessPresentation {
  /** Light family: green ready, amber attention, red failure. */
  readonly tone: StatusTone
  /** Dictionary key of the short state label. */
  readonly labelKey: ReadinessLabelKey
  /** Provider text explaining the state, shown verbatim, or null. */
  readonly message: string | null
  /** The copyable sign-in command, present only when the Host offered one for `unauthenticated`. */
  readonly command: string | null
}

/**
 * Map readiness onto the status light.
 *
 * The command is carried verbatim and only for `unauthenticated`, matching the forge panel: a network failure has
 * nothing for the user to copy. An unknown state is a failure, never an assumed success.
 *
 * @param readiness - the Host's readiness answer.
 * @returns light tone, label key, message, and optional command.
 */
export function readinessPresentation(readiness: ReadinessView): ReadinessPresentation {
  const message = readiness.message ?? null
  switch (readiness.state) {
    case 'ready':
      return { tone: 'ready', labelKey: 'readiness.ready', message, command: null }
    case 'unauthenticated':
      return {
        tone: 'warning',
        labelKey: 'readiness.unauthenticated',
        message,
        command: readiness.signIn?.command ?? null,
      }
    case 'tool-missing':
      return { tone: 'error', labelKey: 'readiness.toolMissing', message, command: null }
    default:
      return { tone: 'error', labelKey: 'readiness.unavailable', message, command: null }
  }
}

/** Dictionary keys a per-repository row can use. */
export type RepoLabelKey = 'repo.ready' | 'repo.unauthenticated' | 'repo.unavailable'

/** One repository row's presentation. */
export interface RepoPresentation {
  readonly tone: StatusTone
  readonly labelKey: RepoLabelKey
}

/**
 * Map one repository's connectivity onto its row light.
 * @param state - connectivity state from the Host.
 * @returns light tone and label key.
 */
export function repoPresentation(state: RepoState): RepoPresentation {
  switch (state) {
    case 'ready':
      return { tone: 'ready', labelKey: 'repo.ready' }
    case 'unauthenticated':
      return { tone: 'warning', labelKey: 'repo.unauthenticated' }
    default:
      return { tone: 'error', labelKey: 'repo.unavailable' }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReadinessState(value: unknown): value is ReadinessState {
  return value === 'ready' || value === 'unauthenticated' || value === 'tool-missing' || value === 'unavailable'
}

function isRepoState(value: unknown): value is RepoState {
  return value === 'ready' || value === 'unauthenticated' || value === 'unavailable'
}

function optionalMessage(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  return typeof value === 'string' ? value : undefined
}

function decodeReadiness(value: unknown): ReadinessView | undefined {
  if (!isRecord(value) || !isReadinessState(value.state)) return undefined
  const message = optionalMessage(value.message)
  if (message === undefined) return undefined
  const signIn = value.signIn
  let command: string | null = null
  if (signIn !== undefined && signIn !== null) {
    if (!isRecord(signIn) || typeof signIn.command !== 'string' || signIn.command.length === 0) return undefined
    command = signIn.command
  }
  return { state: value.state, message, signIn: command === null ? null : { command } }
}

function decodeRepo(value: unknown): RepoConnectivity | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.slug !== 'string' || value.slug.length === 0) return undefined
  if (typeof value.ok !== 'boolean' || !isRepoState(value.state)) return undefined
  const message = optionalMessage(value.message)
  if (message === undefined) return undefined
  return { slug: value.slug, ok: value.ok, state: value.state, message }
}

function decodeViewerIssue(value: unknown): ViewerReadIssue | undefined {
  if (!isRecord(value)) return undefined
  const { repository, filter, code, message } = value
  if (typeof repository !== 'string' || repository.length === 0) return undefined
  if (typeof filter !== 'string' || filter.length === 0) return undefined
  if (typeof code !== 'string' || code.length === 0) return undefined
  if (typeof message !== 'string') return undefined
  return { repository, filter, code, message }
}

/**
 * Decode the partial viewer read the Host reports beside the connectivity list.
 *
 * The field is normalized the way `readiness`/`repos` are: an old Host that sends none is a null partial
 * (the page then claims nothing), while a present but malformed value invalidates the whole answer.
 *
 * @param value - raw `partial` field.
 * @returns the decoded view, null, or undefined when it is not one.
 */
function decodeViewerPartial(value: unknown): ViewerPartialView | null | undefined {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) return undefined
  if (typeof value.host !== 'string' || value.host.trim().length === 0) return undefined
  if (typeof value.at !== 'string' || Number.isNaN(Date.parse(value.at))) return undefined
  if (!Array.isArray(value.failed)) return undefined
  const failed: ViewerReadIssue[] = []
  for (const entry of value.failed) {
    const issue = decodeViewerIssue(entry)
    if (issue === undefined) return undefined
    failed.push(issue)
  }
  return { host: value.host, at: value.at, failed }
}

/**
 * Validate the Host's `status` RPC value before the page renders it.
 *
 * A malformed answer returns undefined, which the page shows as "the check failed": rendering a guessed state would
 * make the light lie. A result naming more repositories than {@link MAX_PROBE_REPOS} is clamped, because the Host
 * caps the request itself and a longer answer is a protocol bug rather than content to display.
 *
 * @param value - raw RPC value.
 * @returns the typed status, or undefined when the value is not one.
 */
export function decodeStatus(value: unknown): StatusValue | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.host !== 'string' || value.host.trim().length === 0) return undefined
  const readiness = decodeReadiness(value.readiness)
  if (readiness === undefined) return undefined
  if (!Array.isArray(value.repos)) return undefined
  const partial = decodeViewerPartial(value.partial)
  if (partial === undefined) return undefined
  const repos: RepoConnectivity[] = []
  for (const entry of value.repos) {
    const repo = decodeRepo(entry)
    if (repo === undefined) return undefined
    repos.push(repo)
  }
  return { host: value.host, readiness, repos: repos.slice(0, MAX_PROBE_REPOS), partial }
}
