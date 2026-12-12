/**
 * The CNB browser half: a Cordis client plugin that registers the configuration page on both surfaces DSH offers.
 *
 *   - `settings.section` (id `cnb`) puts the page in Settings and lets the Plugins row whose module is this package
 *     claim it, which is what produces the row's **Configure** control (research §2.2);
 *   - `plugins.row.config` keyed `@local/dsh-forge-cnb-bundle#forge-cnb` gives that row its own configuration body
 *     (research §2.1). Registering both is what the ticket asks for; it also suppresses the claimed duplicate on the
 *     row page while Settings keeps its own entry.
 *   - `plugins.bundle.activation` keyed by the bundle's own package name renders the self-dismissing setup card after
 *     a user-requested enablement (research §2.3); it never shows once the watch list and token are both configured.
 *
 * The half is built by `scripts/build-client.mjs` into the `window.__ModuleLoader__.load({...})` registration the
 * shell's module table expects. It talks to its own Host half only through `/forge-cnb`, and writes the token only
 * through `remote.credentials` — never through a config field.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'

import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'

import { clearToken, describeToken, requestStatus, saveToken, type CredentialsRemoteLike } from './api.ts'
import { CnbActivationCard, type CnbActivationFace } from './CnbActivation.tsx'
import { CnbRowConfig, CnbSection, type CnbConfig, type CnbFace } from './CnbSettings.tsx'
import { dictionaries } from './locales.ts'
import { ACTIVATION_KEY, FORGE_CNB_ENTRY_ID, ROW_CONFIG_KEY, SETTINGS_SECTION_ID } from '../protocol.ts'

/** Client services this half requires; `remote.credentials` is read softly, so it is not an activation gate. */
export const inject = ['slots', 'locale', 'configForms', 'connection', 'remote']

/**
 * Register the locale namespace and both configuration surfaces.
 * @param ctx client context carrying the browser services declared in {@link inject}.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('cnb', dictionaries), 'cnb: labels')
  const t = ctx.locale.bind('cnb')

  const settings: ConfigForm<CnbConfig> = ctx.configForms.get<CnbConfig>(FORGE_CNB_ENTRY_ID)
  const connection = ctx.get('connection') as ConnectionHandle
  // Read softly through `ctx.get`: a deployment that composes no credential Remote still gets the page, with the
  // token section explaining that credential storage is unavailable (research §10, risk 4).
  const credentials = ctx.get('remote.credentials') as CredentialsRemoteLike | undefined
  const tokenWritable = credentials !== undefined
  const readTokenPresence = async (ref: string) => (credentials === undefined ? undefined : describeToken(credentials, ref))

  // One face for both surfaces: the hooks source and the callbacks are created once, so the component's effects see
  // stable identities and re-probe only when the watch list or the re-check counter changes.
  const face = (): CnbFace => ({
    hooks: { settings },
    saveRepos: (values, revision) =>
      settings.mutate([{ op: 'set', path: ['watchRepos'], value: values }], revision),
    status: (repos, signal) => requestStatus(connection.rpc, repos, signal),
    describeToken: readTokenPresence,
    saveToken: async (ref, value) =>
      (credentials === undefined ? t('tokenUnavailable') : saveToken(credentials, ref, value)),
    clearToken: async ref =>
      (credentials === undefined ? t('tokenUnavailable') : clearToken(credentials, ref)),
    tokenWritable,
  })

  // The card reads the same settings form and credential badge as the configuration page, and opens the bundle page
  // through the owner callback; `pluginNavigation` is an optional second route to that page, resolved per click so a
  // page that has not mounted its Plugins panel yet cannot make activation fail.
  const activationFace = (): CnbActivationFace => ({
    hooks: { settings },
    describeToken: readTokenPresence,
    tokenWritable,
    openBundle: (packageName) => { ctx.get('pluginNavigation')?.openBundle(packageName) },
  })

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SETTINGS_SECTION_ID,
    order: 40,
    label: () => t('nav'),
    locale: 'cnb',
    inject: () => face(),
  }, CnbSection))

  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
    name: 'plugins.row.config',
    key: ROW_CONFIG_KEY,
    locale: 'cnb',
    inject: () => face(),
  }, CnbRowConfig))

  ctx.slots.inject('plugins.bundle.activation', () => ctx.slots.register({
    name: 'plugins.bundle.activation',
    key: ACTIVATION_KEY,
    locale: 'cnb',
    inject: () => activationFace(),
  }, CnbActivationCard))
}
