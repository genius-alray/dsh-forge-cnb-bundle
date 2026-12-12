/**
 * The CNB `ForgeProvider`: identity and readiness now, with every other member present so the package
 * type-checks and the registry can dispatch.
 *
 * The provider ships the complete transport (`src/api/`) plus the member halves earlier tickets built: identity
 * and readiness (ticket 01), merge request snapshots (ticket 02), and the diff, file text, commit, compare,
 * and merge-base reads (ticket 03). Later tickets add their own member objects at the `WIRING` marker below;
 * they do not touch the transport. A member no ticket has implemented honestly returns a failure naming the
 * ticket that will, and never fabricates data.
 */

import type {
  ChangeRequestRef,
  ForgeActionFailure,
  ForgeProvider,
  ForgeRepository,
} from '@deepseek-ai/dsh-experimental-forge'

import type { CnbApi } from './api/port.js'
import { createHttpCnbApi } from './api/http.js'
import { createActionHandler } from './merge-state.js'
import type { CredentialsServiceLike } from './credentials.js'
import { resolveCnbToken } from './credentials.js'
import { createDescriptionReader } from './description.js'
import { createDiffReader } from './diff.js'
import {
  changeRequestFromUrl,
  changeRequestUrl,
  fileUrl,
  repositoryFromRemote,
} from './identity.js'
import { probeReadiness } from './readiness.js'
import { createReviewReader } from './review.js'
import { createSnapshotReader } from './snapshot.js'
import { createWriteReader } from './write.js'
import { createThreadWriter } from './threads.js'
import { createHeadFinder, createViewerReader, type ViewerReadFailure } from './viewer.js'

/** Everything `createProvider` needs; `index.ts` supplies the live configuration, tests supply fakes. */
export interface ProviderDeps {
  /** Hosts this provider serves, from configuration. */
  readonly hosts: readonly string[]
  /** Environment-variable name shared with the GUI credential store. */
  readonly tokenEnv: string
  /** CNB OpenAPI base URL. */
  readonly apiEndpoint: string
  /** Deadline for one transport request; keep it strictly below the registry's own fetch deadline. */
  readonly fetchTimeoutMs: number
  /** Poll batching the registry may use once `fetch` exists; declared now so it is validated on registration. */
  readonly snapshotBatchSize?: number
  /** The same bound for briefs. */
  readonly briefBatchSize?: number
  /** Most review comments one snapshot reads while counting review threads. */
  readonly maxReviewThreads?: number
  /** Repository slugs the viewer lists span; empty declares no viewer capability. */
  readonly watchRepos?: readonly string[]
  /** Most merge requests one viewer list read returns. */
  readonly maxViewerItems?: number
  /** Where partial viewer reads report their failures; defaults to `console.warn`. */
  readonly log?: (message: string) => void
  /** Most changed files one diff read assembles. */
  readonly maxFiles?: number
  /** Environment for token resolution; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Home directory for `~/.cnb/token`; defaults to the OS home. */
  readonly homeDir?: string
  /** The optional DSH credentials service (`ctx.credentials`). */
  readonly credentials?: CredentialsServiceLike
  /** Override token resolution (tests); defaults to `resolveCnbToken` with the options above. */
  readonly resolveToken?: (host: string) => Promise<string | undefined>
  /** Override transport construction (tests); defaults to the REST client. */
  readonly createApi?: (token: string) => CnbApi
}

/**
 * The registered provider plus the diagnostic the contract has no field for.
 *
 * `ForgeViewerList` cannot carry a repository-level failure, so a partial viewer read keeps it beside the
 * provider and the settings page's status channel reads it here. The value is per provider build: a
 * volatile `watchRepos` replacement starts with no stale failure.
 */
export interface CnbProvider extends ForgeProvider {
  /** The most recent partial viewer read of this provider, or undefined when it did not leave one. */
  viewerReadFailure(): ViewerReadFailure | undefined
}

/** A one-line message for a thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Assemble the provider.
 *
 * @param deps live configuration and injectable seams.
 * @returns a `ForgeProvider` whose implemented members work and whose remaining members are honest stubs.
 */
export function createProvider(deps: ProviderDeps): CnbProvider {
  const served = new Set(deps.hosts.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0))
  const hosts = Object.freeze([...served])

  const resolveTokenFor = deps.resolveToken ?? (async (host: string) => {
    const resolved = await resolveCnbToken({
      tokenEnv: deps.tokenEnv,
      hosts,
      host,
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.credentials === undefined ? {} : { credentials: deps.credentials }),
    })
    return resolved?.token
  })

  const apiFor = deps.createApi ?? ((token: string) => createHttpCnbApi({
    endpoint: deps.apiEndpoint,
    token,
    fetchTimeoutMs: deps.fetchTimeoutMs,
  }))

  // The reader owns every read behind `fetch`/`fetchBriefs`/`fetchChecks`: one `pull-in-batch` per
  // repository, one repository-level access/settings read per repository per call, and the bounded thread
  // count. It resolves tokens through the same path readiness uses, so a fetch after a successful probe does
  // not repeat the credential lookup logic (though it does resolve the token again).
  const snapshots = createSnapshotReader({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
    maxReviewThreads: deps.maxReviewThreads ?? 500,
  })

  // Re-derived on every build: `watchRepos` is volatile, and a replacement provider must gain or lose the
  // whole viewer capability with it, never keep a stale list of watched repositories.
  const viewer = createViewerReader({
    hosts,
    watchRepos: deps.watchRepos ?? [],
    maxViewerItems: deps.maxViewerItems ?? 50,
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
    log: deps.log ?? ((message: string) => console.warn(message)),
  })

  // `findByHead` is independent of `watchRepos`: it answers questions about one repository the caller names.
  const findByHead = createHeadFinder({ hosts, apiForToken: apiFor, resolveToken: resolveTokenFor })

  // Description, activity, and reviewer candidates share the same token and transport path as the snapshot
  // reader, so a panel read after a successful probe resolves credentials the same way.
  const descriptions = createDescriptionReader({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
  })

  // The diff reader owns `diff` and the file/commit reads: one `pull` to confirm the head, one `compare` for
  // the patch, and never `/pulls/{n}/files` (its filenames are basenames).
  const diffs = createDiffReader({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
    maxFiles: deps.maxFiles ?? 3_000,
  })

  // The review reader verifies the head before it synthesizes a thread, and spends the same
  // `maxReviewThreads` comment budget ticket 02 uses to count threads.
  const reviews = createReviewReader({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
    maxReviewThreads: deps.maxReviewThreads ?? 500,
  })

  // Writes share the same token path and transport as reads. `write.ts` owns the head guard and the write-failure
  // vocabulary; tickets 06/07 reuse `guardHead` from `actions.ts` rather than copying it.
  const writes = createWriteReader({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
  })

  // Replies and comment edits reuse the same token path and the shared head guard. The writer resolves a
  // thread/comment id to its owning review id under the same `maxReviewThreads` comment budget `readReview`
  // spends, because CNB's write routes are addressed by review id, not by thread id.
  const threads = createThreadWriter({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
    maxReviewThreads: deps.maxReviewThreads ?? 500,
  })

  // The write actions share the same token path. `merge` reads the head immediately before its PUT because
  // CNB's merge route has no expected-sha parameter; `changeState` and `requestReviews` verify the host's
  // answer instead of trusting the status code.
  const actions = createActionHandler({
    apiForToken: apiFor,
    resolveToken: resolveTokenFor,
  })

  const provider: CnbProvider = {
    forge: 'cnb',
    hosts,
    label: 'CNB',
    changeRequestNoun: 'merge-request',
    // The registry batches by these; the configured defaults (4 and 8) are the honest declaration even when
    // a caller omits them, because an omitted size would put the whole due set into one call.
    snapshotBatchSize: deps.snapshotBatchSize ?? 4,
    briefBatchSize: deps.briefBatchSize ?? 8,

    // ----- viewer lists (ticket 08) --------------------------------------
    // All three members or none: the registry drops the whole source when one is missing, and with no watched
    // repository the panel must show "not configured" instead of an empty list.
    ...(viewer.capability === undefined || viewer.listForViewer === undefined || viewer.countForViewer === undefined
      ? {}
      : {
          viewer: viewer.capability,
          listForViewer: viewer.listForViewer,
          countForViewer: viewer.countForViewer,
        }),

    // ----- identity ------------------------------------------------------
    repositoryFromRemote(url: string): ForgeRepository | undefined {
      return repositoryFromRemote(url, hosts)
    },

    changeRequestFromUrl(url: string): ChangeRequestRef | undefined {
      return changeRequestFromUrl(url, hosts)
    },

    changeRequestUrl(ref: ChangeRequestRef): string {
      return changeRequestUrl(ref)
    },

    // ----- readiness -----------------------------------------------------
    async readiness(host: string, signal: AbortSignal) {
      const normalized = host.trim().toLowerCase()
      if (!served.has(normalized)) {
        return {
          state: 'unavailable' as const,
          message: `forge-cnb does not serve ${host}; add it to the provider's hosts setting`,
          signIn: null,
        }
      }
      try {
        return await probeReadiness({
          host: normalized,
          signal,
          tokenEnv: deps.tokenEnv,
          resolveToken: () => resolveTokenFor(normalized),
          createApi: apiFor,
        })
      } catch (error) {
        // Readiness must always answer; `probeReadiness` already catches, this is the last guard.
        return { state: 'unavailable' as const, message: messageOf(error), signIn: null }
      }
    },

    // ----- the diagnostic the viewer lists cannot carry (A1) --------------
    viewerReadFailure: viewer.lastFailure,

    // ----- file URL (pure identity, no host read) ------------------------
    fileUrl(ref: ChangeRequestRef, commit: string, path: string): string {
      return fileUrl(ref.repository, commit, path)
    },

    // ----- merge request reads (ticket 02) -------------------------------
    fetch: snapshots.fetch,

    fetchBriefs: snapshots.fetchBriefs,

    fetchChecks: snapshots.fetchChecks,

    // ----- description, activity, and reviewer candidates (ticket 11) ----
    readDescription: descriptions.readDescription,

    readActivity: descriptions.readActivity,

    reviewerCandidates: descriptions.reviewerCandidates,

    // ----- diff and file reads (ticket 03) -------------------------------
    diff: diffs.diff,

    compare: diffs.compare,

    mergeBase: diffs.mergeBase,

    fileText: diffs.fileText,

    commits: diffs.commits,

    // ----- review threads (ticket 04) ------------------------------------
    readReview: reviews.readReview,

    // ----- writes (ticket 05) --------------------------------------------
    addComment: writes.addComment,

    submitReview: writes.submitReview,

    // ----- review thread writes (ticket 06) -------------------------------
    writeReview: threads.writeReview,

    // ----- honest stubs until their tickets land -------------------------

    findByHead,

    async markReady(_ref: ChangeRequestRef, _signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
      return {
        code: 'failed',
        message: 'CNB has no writable draft flag (is_wip is read-only); "ready" stays unavailable',
      }
    },

    // ----- write actions (ticket 07) -------------------------------------
    merge: actions.merge,

    changeState: actions.changeState,

    requestReviews: actions.requestReviews,

    // ---------------------------------------------------------------------
    // WIRING — later tickets spread their own member objects here. They must
    // not edit src/api/: the transport is complete.
    //
    //   ticket 02  fetch, fetchBriefs, snapshotBatchSize, briefBatchSize
    //   ticket 04  readReview
    //   ticket 06  writeReview — done
    //   ticket 07  merge, changeState, requestReviews (and keeps markReady unavailable) — done
    //   ticket 08  viewer, listForViewer, countForViewer, findByHead refinements
    //   ticket 11  readDescription, readActivity, reviewerCandidates
    //
    // NOTE: the registry dispatches `requestReviews` only when `reviewerCandidates` also exists. Ticket 11
    // adds that member; until then the action works when called on the provider directly (and in the
    // verify:actions acceptance) but the registry reports "requests no reviews".
    // ---------------------------------------------------------------------
  }

  return provider
}
