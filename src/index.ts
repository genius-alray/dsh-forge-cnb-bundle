/**
 * CNB forge provider plugin entry.
 *
 * The package is both a bundle (its `cordis.patch.yml` inserts this plugin) and the provider plugin itself, so a profile
 * composes exactly one entry: `forge-cnb`.
 *
 * Registration follows the GitHub/GitLab precedent: `ctx.forge.register` is an effect on this fiber, so
 * the loader disposes it on unload; a `loader/volatile-update` re-registers through
 * `registration.replace`, which is synchronous and therefore leaves no window without a provider.
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-experimental-forge'

import type { CnbApi } from './api/port.js'
import { createHttpCnbApi } from './api/http.js'
import type { CredentialsServiceLike } from './credentials.js'
import { resolveCnbToken } from './credentials.js'
import { createProvider, type CnbProvider, type ProviderDeps } from './provider.js'
import { FORGE_CNB, REPOSITORY_SLUG, RPC_CHANNEL } from './protocol.js'
import { probeRepositories } from './repo-probe.js'
import { createStatusHandler } from './rpc.js'

export const name = 'forge-cnb'
export const inject = ['forge']

/** A host name with an optional port, as `hosts` lists it. */
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?$/i

/** CNB service hosts, watched repositories, and read limits. */
export interface Config {
  /**
   * Host names this provider serves, at least one. Editable live: the provider registers again with the new list.
   */
  hosts: Volatile<string[]>
  /**
   * Repository slugs whose merge requests the viewer lists cover, as `owner/repo` or `group/sub/repo`. CNB answers no
   * cross-repository merge request list, so a viewer list can only span these repositories. Editable live; empty means
   * the provider declares no viewer lists at all.
   */
  watchRepos: Volatile<string[]>
  /** Base URL of the CNB OpenAPI. */
  apiEndpoint?: string
  /** Name of the environment variable that carries the access token. */
  tokenEnv?: string
  /**
   * Deadline in milliseconds for one OpenAPI request. The forge registry adds its own 30 000 ms deadline
   * around each provider call, so this inner bound must stay strictly below it or the registry would cancel
   * the call first and mask the real transport error (research §8.11).
   */
  fetchTimeoutMs?: number
  /** Most merge requests one batch read asks for; CNB silently omits the numbers it does not find. */
  snapshotBatchSize?: number
  /** The same bound for one brief read. */
  briefBatchSize?: number
  /** Most review threads read per merge request, which reports itself truncated past it. */
  maxReviewThreads?: number
  /** Most changed files one diff read assembles. */
  maxFiles?: number
  /** Most merge requests one viewer list read returns. */
  maxViewerItems?: number
}

export const Config = z.object({
  hosts: z.array(z.string().pattern(HOST)).min(1).default(['cnb.cool']).volatile(),
  watchRepos: z.array(z.string().pattern(REPOSITORY_SLUG)).default([]).volatile(),
  apiEndpoint: z.string().default('https://api.cnb.cool'),
  tokenEnv: z.string().default('CNB_TOKEN'),
  fetchTimeoutMs: z.number().default(20_000),
  snapshotBatchSize: z.number().default(4),
  briefBatchSize: z.number().default(8),
  maxReviewThreads: z.number().default(500),
  maxFiles: z.number().default(3_000),
  maxViewerItems: z.number().default(50),
})

/** The only event this plugin listens to; the loader package is not a dependency of this package. */
interface VolatileUpdateContext {
  on(name: 'loader/volatile-update', listener: () => void): unknown
}

/** Read the optional `ctx.credentials` service without making `dsh-credentials` a dependency. */
function credentialsOf(ctx: Context): CredentialsServiceLike | undefined {
  const getter = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof getter !== 'function') return undefined
  let candidate: unknown
  try {
    candidate = getter.call(ctx, 'credentials')
  } catch {
    return undefined
  }
  if (candidate === null || typeof candidate !== 'object') return undefined
  return typeof (candidate as { resolve?: unknown }).resolve === 'function'
    ? (candidate as CredentialsServiceLike)
    : undefined
}

/**
 * The part of the Host connection service this plugin uses.
 *
 * Kept structural so `@deepseek-ai/dsh-client-connection` stays out of the runtime dependency graph: the service is
 * optional (a headless profile has no browser transport), and the import would otherwise be a hard edge.
 */
interface ConnectionHostLike {
  readonly rpc: {
    handle(channel: string, handler: ReturnType<typeof createStatusHandler>): () => Promise<void>
  }
}

/**
 * Register the CNB provider, and replace it in place when `hosts` or `watchRepos` change.
 *
 * @param ctx plugin context; `forge` is the only hard dependency.
 * @param config validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  if (resolved.apiEndpoint.trim().length === 0) throw new Error('forge-cnb: apiEndpoint must not be empty')
  if (resolved.tokenEnv.trim().length === 0) throw new Error('forge-cnb: tokenEnv must not be empty')
  for (const key of [
    'fetchTimeoutMs', 'snapshotBatchSize', 'briefBatchSize', 'maxReviewThreads', 'maxFiles', 'maxViewerItems',
  ] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] <= 0) {
      throw new Error(`forge-cnb: ${key} must be a positive safe integer`)
    }
  }
  if (resolved.maxViewerItems > 100) throw new Error('forge-cnb: maxViewerItems must be no greater than 100, one CNB page')
  for (const slug of resolved.watchRepos.get()) {
    if (!REPOSITORY_SLUG.test(slug)) throw new Error(`forge-cnb: watchRepos entry ${JSON.stringify(slug)} is not a repository slug`)
  }

  // Resolve the credentials service per token read, not once at load: the service is optional and may
  // mount after this plugin. The proxy also keeps `dsh-credentials` out of the dependency graph.
  const credentials: CredentialsServiceLike = {
    resolve: async (ref: string) => (await credentialsOf(ctx)?.resolve(ref)),
  }

  // One token/transport seam for the provider and the settings probe, so the page can never show a state the
  // provider would not also see. `hosts` and `watchRepos` are read per call: the volatile fields change live.
  const firstHost = (): string => resolved.hosts.get()[0] ?? 'cnb.cool'
  const resolveTokenFor = async (host: string): Promise<string | undefined> => {
    const token = await resolveCnbToken({
      tokenEnv: resolved.tokenEnv,
      hosts: resolved.hosts.get(),
      host,
      credentials,
    })
    return token?.token
  }
  const apiFor = (token: string): CnbApi => createHttpCnbApi({
    endpoint: resolved.apiEndpoint,
    token,
    fetchTimeoutMs: resolved.fetchTimeoutMs,
  })

  const build = (): CnbProvider => {
    const deps: ProviderDeps = {
      hosts: resolved.hosts.get(),
      tokenEnv: resolved.tokenEnv,
      apiEndpoint: resolved.apiEndpoint,
      fetchTimeoutMs: resolved.fetchTimeoutMs,
      snapshotBatchSize: resolved.snapshotBatchSize,
      briefBatchSize: resolved.briefBatchSize,
      maxReviewThreads: resolved.maxReviewThreads,
      watchRepos: resolved.watchRepos.get(),
      maxViewerItems: resolved.maxViewerItems,
      maxFiles: resolved.maxFiles,
      credentials,
      resolveToken: resolveTokenFor,
      createApi: apiFor,
    }
    return createProvider(deps)
  }

  // `register` runs inside `ctx.effect(...)`, so this fiber's unload disposes the registration and waits
  // for its in-flight calls. There is no separate dispose hook to install.
  //
  // `current` is the provider the registry is serving: the settings page reads its last partial viewer
  // read, and `loader/volatile-update` replaces it in place. A rejected replacement keeps the previous
  // provider, and its diagnostic, serving.
  let current = build()
  const registration = ctx.forge.register(current)

  ;(ctx as unknown as VolatileUpdateContext).on('loader/volatile-update', () => {
    // `replace` publishes the new provider synchronously, then aborts the old one: no registration gap.
    // A rejected replacement (a host collision) is logged by the loader; the previous provider keeps serving.
    const next = build()
    registration.replace(next)
    current = next
  })

  // The settings page's probe channel: readiness through the forge registry (the panel's own source of truth) and one
  // connectivity record per watched repository through the same transport the provider uses. The service is optional,
  // so a profile without a browser transport simply never mounts this route.
  // Both services: `rpc.handle` registers a route on the Web server, so mounting before it exists would throw
  // (the same seam `dsh-timeline/src/storage.ts` injects).
  ctx.inject(['connection', 'webServer'], (scope) => {
    const connection = (scope as unknown as { connection?: ConnectionHostLike }).connection
    if (connection === undefined) return
    // `handle` installs the route inside this injection scope's effect, so the route dies with the scope.
    void connection.rpc.handle(RPC_CHANNEL, createStatusHandler({
      host: firstHost,
      watchRepos: () => resolved.watchRepos.get(),
      readiness: async signal => await ctx.forge.readiness({ forge: FORGE_CNB, host: firstHost() }, signal),
      probeRepos: (slugs, readiness, signal) => probeRepositories(slugs, {
        host: firstHost(),
        readiness,
        resolveToken: () => resolveTokenFor(firstHost()),
        createApi: apiFor,
        signal,
      }),
      viewerFailure: () => current.viewerReadFailure(),
    }))
  })
}
