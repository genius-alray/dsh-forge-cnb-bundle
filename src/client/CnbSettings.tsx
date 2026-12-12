/**
 * The CNB configuration body rendered by both registration surfaces.
 *
 * `settings.section` renders it in Settings and claims the plugin row page's Configure control; `plugins.row.config`
 * renders it as that row page's own body (research §2.1/§2.2). One component serves both: the only difference is the
 * `view` prop, and the summary face is a one-liner the row page uses when it has no description.
 *
 * Everything reactive comes through the injected `useSettings` hook; the Host is only ever called through the
 * injected callbacks, so the component never touches `ctx`, files, or secrets. The token is written through
 * `remote.credentials` and only its presence badge (`configured`, `source`, `masked`) is ever displayed.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'

import { Button, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'

import type { StatusOutcome, TokenPresence } from './api.ts'
import {
  formatWatchRepos,
  isCredentialRefName,
  parseWatchRepos,
  readinessPresentation,
  repoPresentation,
  tokenRefOf,
  type StatusTone,
} from './model.ts'
import type { StatusValue } from '../protocol.ts'

/** The Host configuration this page edits; only the volatile members appear in the row form. */
export interface CnbConfig {
  /** Watched repository slugs, one per line in the textarea. */
  readonly watchRepos?: readonly string[]
  /** Environment-variable name that doubles as the credential reference. */
  readonly tokenEnv?: string
}

/** The business face both registrations inject; built once per `apply`. */
export interface CnbFace {
  /** Reactive snapshot of the `forge-cnb` settings namespace. */
  readonly hooks: { readonly settings: ConfigForm<CnbConfig> }
  /** Submit the watch list at the revision this render read. */
  readonly saveRepos: (values: readonly string[], revision: number) => Promise<boolean>
  /** Ask the Host to probe readiness and each repository. */
  readonly status: (repos: readonly string[], signal: AbortSignal) => Promise<StatusOutcome>
  /** Read the token badge; never the token. */
  readonly describeToken: (ref: string) => Promise<TokenPresence | undefined>
  /** Store a token in the credential service. */
  readonly saveToken: (ref: string, value: string) => Promise<string | undefined>
  /** Remove the stored token. */
  readonly clearToken: (ref: string) => Promise<string | undefined>
  /** Whether this deployment composed the credential Remote namespace. */
  readonly tokenWritable: boolean
}

/** The Settings-page registration's props. */
export type CnbSectionProps = PropsRuntime<'settings.section'> & InjectFace<CnbFace> & PropsLocale<'cnb'>

/** The plugins-row registration's props; `view` is the owner's request, `form` the owner's write handle. */
export type CnbRowConfigProps = PropsRuntime<'plugins.row.config'> & InjectFace<CnbFace> & PropsLocale<'cnb'>

/** The shared body's props; both surfaces differ only in `view`. */
type CnbBodyProps = InjectFace<CnbFace> & PropsLocale<'cnb'> & { readonly view: 'summary' | 'page' }

/** What the last probe established. */
type ProbePhase =
  | { readonly kind: 'checking' }
  | { readonly kind: 'ready'; readonly status: StatusValue }
  | { readonly kind: 'failed'; readonly reason: ProbeFailure }

type ProbeFailure =
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'disconnected' }

/** Map a presentation tone onto the primitives' state dot vocabulary. */
function dotState(tone: StatusTone): StateDotState {
  if (tone === 'ready') return 'done'
  if (tone === 'warning') return 'warning'
  return 'error'
}

/** Render the Settings section (also used by the claimed row page). */
export function CnbSection({ close: _close, ...props }: CnbSectionProps): ReactNode {
  return <CnbBody {...props} view="page" />
}

/** Render the dedicated plugins-row face; the summary view is the row page's one-liner. */
export function CnbRowConfig({ view, form: _form, ...props }: CnbRowConfigProps): ReactNode {
  return <CnbBody {...props} view={view} />
}

function CnbBody(props: CnbBodyProps): ReactNode {
  const { t, useSettings, saveRepos, status, describeToken, saveToken, clearToken, tokenWritable, view } = props

  const value = useSettings(snapshot => snapshot.value)
  const revision = useSettings(snapshot => snapshot.revision)
  const writable = useSettings(snapshot => snapshot.writable)
  const phase = useSettings(snapshot => snapshot.status)

  const saved = useMemo(() => value?.watchRepos ?? [], [value])
  const savedText = formatWatchRepos(saved)
  const savedKey = saved.join('\n')

  // `undefined` means "follow the accepted value"; defined means the user is editing.
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const text = draft ?? savedText
  const parsed = useMemo(() => parseWatchRepos(text), [text])
  const dirty = draft !== undefined && text !== savedText

  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'refused' | 'failed'>('idle')
  const submit = useCallback(async () => {
    if (revision === undefined || parsed.errors.length > 0 || !writable) return
    setSaveState('saving')
    try {
      const accepted = await saveRepos(parsed.values, revision)
      setSaveState(accepted ? 'saved' : 'refused')
      if (accepted) setDraft(undefined)
    } catch {
      setSaveState('failed')
    }
  }, [parsed, revision, saveRepos, writable])

  // Probe readiness and per-repository connectivity on mount, after each accepted watch list, and on re-check.
  const [probe, setProbe] = useState<ProbePhase>({ kind: 'checking' })
  const [probeNonce, setProbeNonce] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let live = true
    setProbe({ kind: 'checking' })
    void status(saved, controller.signal)
      .then((outcome) => {
        if (!live) return
        if (outcome.kind === 'status') setProbe({ kind: 'ready', status: outcome.status })
        else if (outcome.kind === 'failed') setProbe({ kind: 'failed', reason: { kind: 'failed', message: outcome.message } })
        else setProbe({ kind: 'failed', reason: { kind: 'invalid' } })
      })
      .catch(() => {
        if (live) setProbe({ kind: 'failed', reason: { kind: 'disconnected' } })
      })
    return () => {
      live = false
      controller.abort()
    }
  }, [savedKey, probeNonce, status])

  const ref = tokenRefOf(value?.tokenEnv)
  const refValid = isCredentialRefName(ref)
  const [tokenPresence, setTokenPresence] = useState<TokenPresence | undefined>(undefined)
  useEffect(() => {
    if (!tokenWritable || !refValid) {
      setTokenPresence(undefined)
      return
    }
    let live = true
    void describeToken(ref)
      .then((presence) => {
        if (live) setTokenPresence(presence)
      })
      .catch(() => {
        if (live) setTokenPresence(undefined)
      })
    return () => {
      live = false
    }
  }, [ref, refValid, tokenWritable, describeToken])

  const [tokenDraft, setTokenDraft] = useState('')
  const [tokenBusy, setTokenBusy] = useState(false)
  const [tokenNotice, setTokenNotice] = useState<
    { readonly kind: 'saved' } | { readonly kind: 'removed' } | { readonly kind: 'refused'; readonly message: string } | undefined
  >(undefined)
  const writeToken = useCallback(async () => {
    const token = tokenDraft.trim()
    if (token.length === 0 || tokenBusy || !refValid) return
    setTokenBusy(true)
    setTokenNotice(undefined)
    try {
      const refusal = await saveToken(ref, token)
      if (refusal === undefined) {
        setTokenDraft('')
        setTokenNotice({ kind: 'saved' })
        setTokenPresence(await describeToken(ref))
      } else {
        setTokenNotice({ kind: 'refused', message: refusal })
      }
    } catch {
      setTokenNotice({ kind: 'refused', message: '' })
    } finally {
      setTokenBusy(false)
    }
  }, [tokenDraft, tokenBusy, ref, refValid, saveToken, describeToken])

  const removeToken = useCallback(async () => {
    if (tokenBusy || !refValid) return
    setTokenBusy(true)
    setTokenNotice(undefined)
    try {
      const refusal = await clearToken(ref)
      if (refusal === undefined) {
        setTokenNotice({ kind: 'removed' })
        setTokenPresence(await describeToken(ref))
      } else {
        setTokenNotice({ kind: 'refused', message: refusal })
      }
    } catch {
      setTokenNotice({ kind: 'refused', message: '' })
    } finally {
      setTokenBusy(false)
    }
  }, [tokenBusy, ref, refValid, clearToken, describeToken])

  const watchId = useId()
  const tokenId = useId()
  const [copied, setCopied] = useState<string | undefined>(undefined)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const copyCommand = useCallback((command: string) => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined) return
    void clipboard.writeText(command).then(() => {
      setCopied(command)
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { setCopied(undefined) }, 1_500)
    }).catch(() => { setCopied(undefined) })
  }, [])
  useEffect(() => () => {
    if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
  }, [])

  if (view === 'summary') {
    return <span>{saved.length === 0 ? t('summaryNone') : t('summary', { count: saved.length })}</span>
  }

  const readiness = probe.kind === 'ready' ? readinessPresentation(probe.status.readiness) : undefined
  const repos = probe.kind === 'ready' ? probe.status.repos : []
  const partial = probe.kind === 'ready' ? probe.status.partial : null
  const host = probe.kind === 'ready' ? probe.status.host : undefined
  const command = readiness?.command ?? null
  const canSave = writable
    && phase === 'ready'
    && revision !== undefined
    && parsed.errors.length === 0
    && dirty
    && saveState !== 'saving'

  return (
    <div className="cnb-root">
      <div>
        <h3 className="cnb-title">{t('title')}</h3>
        <p className="cnb-intro">{t('intro')}</p>
      </div>

      <section className="cnb-section">
        <div className="cnb-section-head">
          <h4 className="cnb-section-title">{t('readinessTitle')}</h4>
          <div className="cnb-actions">
            {host === undefined ? null : <span className="cnb-muted">{t('readinessHost', { host })}</span>}
            <Button size="sm" onClick={() => { setProbeNonce(count => count + 1) }} disabled={probe.kind === 'checking'}>
              {probe.kind === 'checking' ? t('checking') : t('recheck')}
            </Button>
          </div>
        </div>

        {probe.kind === 'checking' ? <p className="cnb-muted" role="status">{t('checking')}</p> : null}

        {probe.kind === 'failed' ? (
          <p className="cnb-error" role="alert">
            {probe.reason.kind === 'failed'
              ? t('probeFailed', { message: probe.reason.message })
              : probe.reason.kind === 'invalid' ? t('probeInvalid') : t('disconnected')}
          </p>
        ) : null}

        {readiness === undefined ? null : (
          <div className="cnb-light" role="status" aria-live="polite">
            <StateDot state={dotState(readiness.tone)} />
            <span>{t(readiness.labelKey)}</span>
          </div>
        )}
        {readiness?.message === null || readiness?.message === undefined ? null : (
          <p className="cnb-muted">{t('readinessMessage')}: {readiness.message}</p>
        )}
        {command === null ? null : (
          <div>
            <p className="cnb-hint">{t('readinessSignInHint')}</p>
            <div className="cnb-code-row">
              <code className="cnb-code">{command}</code>
              <Button size="sm" onClick={() => { copyCommand(command) }}>
                {copied === command ? t('copied') : t('copy')}
              </Button>
            </div>
          </div>
        )}
      </section>

      <section className="cnb-section">
        <h4 className="cnb-section-title">{t('reposTitle')}</h4>
        {probe.kind === 'ready' && repos.length > 0 ? (
          <ul className="cnb-list">
            {repos.map((repo) => {
              const presentation = repoPresentation(repo.state)
              return (
                <li key={repo.slug} className="cnb-repo">
                  <StateDot state={dotState(presentation.tone)} />
                  <span className="cnb-repo-slug">{repo.slug}</span>
                  <span className="cnb-muted">{t(presentation.labelKey)}</span>
                  {repo.message === null ? null : <span className="cnb-muted">{repo.message}</span>}
                </li>
              )
            })}
          </ul>
        ) : null}
        {probe.kind === 'checking' ? null : saved.length === 0 ? <p className="cnb-muted">{t('reposEmpty')}</p> : null}
        {partial === null || partial.failed.length === 0 ? null : (
          <p className="cnb-error" role="alert">
            {t('viewerPartial', {
              repos: [...new Set(partial.failed.map((entry) => entry.repository))].join(', '),
            })}
          </p>
        )}
      </section>

      <section className="cnb-section">
        <div>
          <label className="cnb-label" htmlFor={watchId}>{t('watchLabel')}</label>
          <p className="cnb-hint" id={`${watchId}-hint`}>{t('watchHint')}</p>
        </div>
        <textarea
          id={watchId}
          className="cnb-textarea"
          value={text}
          placeholder={t('watchPlaceholder')}
          spellCheck={false}
          aria-invalid={parsed.errors.length > 0}
          aria-describedby={`${watchId}-hint`}
          onChange={(event) => { setDraft(event.target.value); setSaveState('idle') }}
        />
        {parsed.errors.map(error => (
          <p key={`${error.line}:${error.text}`} className="cnb-error" role="alert">
            {t('invalidLine', { line: error.line, text: error.text })}
          </p>
        ))}
        {parsed.errors.length === 0 ? null : <p className="cnb-hint">{t('fixHint')}</p>}
        <div className="cnb-actions">
          <Button variant="primary" size="sm" disabled={!canSave} onClick={() => { void submit() }}>
            {saveState === 'saving' ? t('saving') : t('save')}
          </Button>
          {writable ? null : <span className="cnb-hint">{t('readOnly')}</span>}
        </div>
        {saveState === 'saved' ? <p className="cnb-notice" role="status">{t('saved')}</p> : null}
        {saveState === 'refused' || saveState === 'failed' ? (
          <p className="cnb-error" role="alert">{t('saveRefused')}</p>
        ) : null}
      </section>

      <section className="cnb-section">
        <div>
          <label className="cnb-label" htmlFor={tokenId}>{t('tokenTitle')}</label>
          <p className="cnb-hint">{t('tokenHint', { ref })}</p>
        </div>
        {tokenWritable && refValid ? (
          <>
            <p className="cnb-notice" role="status">
              {tokenPresence === undefined
                ? null
                : tokenPresence.configured ? t('tokenConfigured') : t('tokenMissing')}
              {tokenPresence?.source === undefined ? null : <span className="cnb-muted"> · {t('tokenSource', { source: tokenPresence.source })}</span>}
              {tokenPresence?.masked === undefined ? null : <span className="cnb-muted"> · {t('tokenMasked', { masked: tokenPresence.masked })}</span>}
            </p>
            <input
              id={tokenId}
              className="cnb-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={tokenDraft}
              placeholder={t('tokenPlaceholder')}
              onChange={(event) => { setTokenDraft(event.target.value); setTokenNotice(undefined) }}
            />
            <div className="cnb-actions">
              <Button
                variant="primary"
                size="sm"
                disabled={tokenBusy || tokenDraft.trim().length === 0}
                onClick={() => { void writeToken() }}
              >
                {t('tokenSave')}
              </Button>
              <Button size="sm" disabled={tokenBusy || !(tokenPresence?.configured ?? false)} onClick={() => { void removeToken() }}>
                {t('tokenRemove')}
              </Button>
            </div>
            {tokenNotice?.kind === 'saved' ? <p className="cnb-notice" role="status">{t('tokenSaved')}</p> : null}
            {tokenNotice?.kind === 'removed' ? <p className="cnb-notice" role="status">{t('tokenRemoved')}</p> : null}
            {tokenNotice?.kind === 'refused' ? (
              <p className="cnb-error" role="alert">{t('tokenRefused', { message: tokenNotice.message })}</p>
            ) : null}
          </>
        ) : (
          <p className="cnb-hint">{tokenWritable ? t('tokenInvalidRef', { ref }) : t('tokenUnavailable')}</p>
        )}
      </section>
    </div>
  )
}
