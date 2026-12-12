/**
 * The CNB plugin's shared half boundary: values both the Host plugin and the browser client need.
 *
 * Nothing here imports another module, so the browser bundle can inline it (`src/client/*` imports this file with an
 * explicit `.ts` extension, which `tsconfig.client.json` allows) while the Host build imports it as `./protocol.js`.
 *
 * The RPC channel is the browser's only door to the Host: `ctx.connection.rpc.call('/forge-cnb', 'status', …)` asks
 * the Host to probe the configured host and each watched repository through the real `CnbApi`. Results use the
 * smallest vocabulary the settings page renders, and readiness reuses the forge contract's four states verbatim.
 */

/** Forge family the provider registers under; the registry and the panel key on it. */
export const FORGE_CNB = 'cnb'

/** Loader entry id of the Host plugin; also the settings namespace the browser half edits. */
export const FORGE_CNB_ENTRY_ID = 'forge-cnb'

/** `settings.section` id: the Settings navigation key and the claimed row page's identity. */
export const SETTINGS_SECTION_ID = 'cnb'

/** Package name; the plugins-page row configuration slot is keyed by `<package>#<row id>`. */
export const FORGE_CNB_PACKAGE = '@local/dsh-forge-cnb-bundle'

/** Key for `plugins.row.config`: `<package name>#<row id>` exactly as `rowConfigKey` builds it. */
export const ROW_CONFIG_KEY = `${FORGE_CNB_PACKAGE}#${FORGE_CNB_ENTRY_ID}`

/**
 * Key for `plugins.bundle.activation`: the bundle's own package name, exactly as the Plugins list shows it.
 *
 * The owner keys the slot by the enabled bundle, so a key that differs from `package.json.name` never renders.
 */
export const ACTIVATION_KEY = FORGE_CNB_PACKAGE

/** The single logical RPC channel the browser half talks to (research §5.1). */
export const RPC_CHANNEL = '/forge-cnb'

/** The one endpoint on {@link RPC_CHANNEL}: probe readiness and per-repository connectivity. */
export const RPC_STATUS = 'status'

/**
 * A repository slug as cnb addresses it: `owner/repo` or `group/sub/repo`, never a bare name.
 *
 * Shared so the client's inline validation and the Host schema cannot drift apart.
 */
export const REPOSITORY_SLUG = /^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/

/** Most repositories one probe request may name; keeps a single probe bounded. */
export const MAX_PROBE_REPOS = 20

/** Readiness states the forge contract defines (`ForgeReadiness.state`). */
export type ReadinessState = 'ready' | 'unauthenticated' | 'tool-missing' | 'unavailable'

/**
 * The readiness shape the settings page renders, structurally identical to `ForgeReadiness`.
 *
 * Declared here rather than imported so the browser bundle has no dependency on the Host forge package.
 */
export interface ReadinessView {
  readonly state: ReadinessState
  readonly message: string | null
  readonly signIn: { readonly command: string } | null
}

/** One watched repository's connectivity, as the settings page renders it. */
export type RepoState = 'ready' | 'unauthenticated' | 'unavailable'

/** One (repository, list) query of a partial viewer read that failed, as the settings page renders it. */
export interface ViewerReadIssue {
  /** Repository slug the read could not reach. */
  readonly repository: string
  /** Viewer filter that was being read (`authored` or `involved`). */
  readonly filter: string
  /** The failure's stable code, never localized text. */
  readonly code: string
  /** Provider text explaining the failure. */
  readonly message: string
}

/**
 * The most recent partial viewer read: the watched repositories the panel could not read.
 *
 * `ForgeViewerList` has no repository-level field, so the provider keeps this diagnostic and the settings
 * page shows it instead of pretending an unreachable repository held nothing.
 */
export interface ViewerPartialView {
  /** Host the read ran on. */
  readonly host: string
  /** When the read ran, as an ISO 8601 instant. */
  readonly at: string
  /** The queries that failed, in configured and filter order. */
  readonly failed: readonly ViewerReadIssue[]
}

/** Bounded result of probing one watched repository. */
export interface RepoConnectivity {
  readonly slug: string
  readonly ok: boolean
  /** Why the probe failed, when it did; provider text, never localized. */
  readonly state: RepoState
  readonly message: string | null
}

/** Request payload of {@link RPC_STATUS}; an omitted list asks for the saved `watchRepos`. */
export interface StatusPayload {
  readonly repos?: readonly string[]
}

/** Successful result of {@link RPC_STATUS}. */
export interface StatusValue {
  readonly host: string
  readonly readiness: ReadinessView
  readonly repos: readonly RepoConnectivity[]
  /** The last partial viewer read of the registered provider, or null when it left none. */
  readonly partial: ViewerPartialView | null
}

/** The two endpoints' request/result table, so both halves name one shape. */
export interface ForgeCnbRpc {
  readonly status: { readonly payload: StatusPayload; readonly value: StatusValue }
}

/** Endpoint names, exactly as they travel on the wire. */
export type ForgeCnbEndpoint = keyof ForgeCnbRpc
