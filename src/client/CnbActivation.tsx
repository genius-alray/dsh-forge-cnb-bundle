/**
 * The `plugins.bundle.activation` entry: guidance shown after the user enables CNB from the Plugins page.
 *
 * The Plugins owner raises activation only for a user-requested enablement (the list switch, a detail-page switch, or
 * **Enable now** after an install), never for a bundle that a profile or a previous run already had on (research
 * §2.3). This card then carries the "already configured ⇒ never shows" half:
 *
 *   - `watchRepos` comes live from the same `ConfigForm` the settings page edits;
 *   - the token's presence is re-read through `remote.credentials` on mount and whenever the settings revision moves,
 *     so a disable → enable after setup mounts a fresh card that immediately decides there is nothing to do.
 *
 * Like both shipped registrants (`dsh-cua`, the connector account), it portals a self-dismissing `Modal`: it opens for
 * `setup`, calls `onDismiss` once the verdict becomes `configured`, and **Later** only dismisses the card — the session
 * and the panel stay fully usable.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'

import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'

import { activationPlan, openConfiguration } from './activation.ts'
import type { TokenPresence } from './api.ts'
import type { CnbConfig } from './CnbSettings.tsx'
import { isCredentialRefName, tokenRefOf } from './model.ts'

/** The business face the activation registration injects. */
export interface CnbActivationFace {
  /** Reactive snapshot of the `forge-cnb` settings namespace; the same form the settings page edits. */
  readonly hooks: { readonly settings: ConfigForm<CnbConfig> }
  /** Read the token badge; never the token. */
  readonly describeToken: (ref: string) => Promise<TokenPresence | undefined>
  /** Whether this deployment composed the credential Remote namespace. */
  readonly tokenWritable: boolean
  /** Open the bundle page through `pluginNavigation`, when the Plugins page provided it. */
  readonly openBundle: (packageName: string) => void
}

/** The activation registration's props: owner callbacks, the injected face, and the translator. */
export type CnbActivationProps = PropsRuntime<'plugins.bundle.activation'>
  & InjectFace<CnbActivationFace>
  & PropsLocale<'cnb'>

/**
 * Render the activation card.
 *
 * @param props - owner callbacks, live settings/credential access, and the translator.
 * @returns the self-dismissing modal; it renders closed while the answers are still unknown.
 */
export function CnbActivationCard(props: CnbActivationProps): ReactNode {
  const { packageName, onDismiss, onOpenDetails, t, useSettings, describeToken, tokenWritable, openBundle } = props

  const config = useSettings(snapshot => snapshot.value)
  const revision = useSettings(snapshot => snapshot.revision)
  const ref = tokenRefOf(config?.tokenEnv)
  const refValid = isCredentialRefName(ref)

  const [tokenConfigured, setTokenConfigured] = useState<boolean | undefined>(undefined)
  useEffect(() => {
    if (!tokenWritable || !refValid) {
      setTokenConfigured(undefined)
      return
    }
    let live = true
    setTokenConfigured(undefined)
    void describeToken(ref)
      .then((presence) => {
        if (live) setTokenConfigured(presence?.configured)
      })
      .catch(() => {
        if (live) setTokenConfigured(undefined)
      })
    return () => {
      live = false
    }
  }, [ref, refValid, tokenWritable, describeToken, revision])

  const plan = activationPlan(config?.watchRepos, tokenConfigured)
  // Shipped shape: the card retires itself as soon as its condition is satisfied (cua, connector-account).
  useEffect(() => {
    if (plan === 'configured') onDismiss()
  }, [plan, onDismiss])

  const configure = useCallback(() => {
    openConfiguration({ packageName, onOpenDetails, openBundle })
  }, [packageName, onOpenDetails, openBundle])

  return (
    <Modal
      open={plan === 'setup'}
      title={t('activation.title')}
      closeLabel={t('close')}
      onClose={onDismiss}
      footer={
        <>
          <Button variant="ghost" onClick={onDismiss}>{t('activation.later')}</Button>
          <Button variant="primary" data-modal-autofocus onClick={configure}>{t('activation.configure')}</Button>
        </>
      }
    >
      <p>{t('activation.body')}</p>
    </Modal>
  )
}
