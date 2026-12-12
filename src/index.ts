/**
 * CNB forge provider plugin entry.
 *
 * The package is both a bundle (its `cordis.patch.yml` inserts this plugin) and the provider plugin itself, so a profile
 * composes exactly one entry: `forge-cnb`.
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-experimental-forge'

export const name = 'forge-cnb'
export const inject = ['forge']

/** A host name with an optional port, as `hosts` lists it. */
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?$/i

/** A repository slug as cnb addresses it: `owner/repo` or `group/sub/repo`, never a bare name. */
const SLUG = /^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/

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
  /** Deadline in milliseconds for one OpenAPI request. */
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
  watchRepos: z.array(z.string().pattern(SLUG)).default([]).volatile(),
  apiEndpoint: z.string().default('https://api.cnb.cool'),
  tokenEnv: z.string().default('CNB_TOKEN'),
  fetchTimeoutMs: z.number().default(30_000),
  snapshotBatchSize: z.number().default(4),
  briefBatchSize: z.number().default(8),
  maxReviewThreads: z.number().default(500),
  maxFiles: z.number().default(3_000),
  maxViewerItems: z.number().default(50),
})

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
    if (!SLUG.test(slug)) throw new Error(`forge-cnb: watchRepos entry ${JSON.stringify(slug)} is not a repository slug`)
  }

  // P1 registers the provider here; the skeleton only validates configuration.
  void ctx
}
