/**
 * CNB forge provider plugin entry.
 *
 * The package is both a bundle (its `cordis.patch.yml` inserts this plugin) and the provider plugin
 * itself, so the profile composes exactly one entry: `forge-cnb`.
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'forge-cnb'

export const inject = ['forge']

/** Configuration of the CNB provider. Volatile fields are the ones the GUI settings page may edit. */
export interface Config {
  /** Repository slugs watched for the viewer lists, as `owner/repo` or `group/sub/repo`. */
  watchRepos: string[]
  /** Base URL of the CNB OpenAPI. */
  apiEndpoint: string
  /** Name of the environment variable that carries the access token. */
  tokenEnv: string
}

export const Config: Schema<Config> = Schema.object({
  watchRepos: Schema.array(Schema.string()).default([]).volatile(),
  apiEndpoint: Schema.string().default('https://api.cnb.cool'),
  tokenEnv: Schema.string().default('CNB_TOKEN'),
})

export function apply(_ctx: Context, _config: Config): void {
  // P1 wires the provider into the forge registry; this skeleton only holds the plugin shape.
}
