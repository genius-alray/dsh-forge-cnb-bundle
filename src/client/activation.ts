/**
 * Pure logic for the CNB activation card, kept free of React so it can be unit-tested in Node.
 *
 * The Plugins page owns the activation trigger: it renders `plugins.bundle.activation` only after a user enables a
 * bundle from the list or presses **Enable now** (research §2.3). The card's own job is the second half of the rule —
 * never show for an install that is already configured, and retire itself as soon as the configuration becomes
 * complete — so the decision here is expressed as a small state machine over live answers, not as a first-run flag:
 *
 *   - `wait` means an answer that could still change the verdict has not arrived; the card stays closed rather than
 *     flashing for a configured install;
 *   - `setup` means at least one known fact proves the setup is incomplete;
 *   - `configured` means both facts are known and complete, which is when the card dismisses itself.
 */

/** What the activation card should do with the answers currently in hand. */
export type ActivationPlan = 'wait' | 'setup' | 'configured'

/** One user-requested activation's route to the configuration form. */
export interface ConfigurationNavigation {
  /** Bundle package name, used to address it on the Plugins page. */
  readonly packageName: string
  /** The owner callback: dismisses the card and opens the bundle's detail page. */
  readonly onOpenDetails: () => void
  /**
   * The optional `pluginNavigation.openBundle` service. It opens the same bundle detail page from outside the page's
   * owner; the form's final hop is the row's **Configure** control there.
   */
  readonly openBundle?: ((packageName: string) => void) | undefined
}

/**
 * Whether the CNB configuration is incomplete: no watched repository, or no credential for the token.
 *
 * Understands only definite answers. `undefined` (settings not loaded, the credential host did not answer, or this
 * deployment has no credential service) is not a setup need, so a configured install never sees a card while the
 * answers are still in flight. An empty watch list is already definite: it needs setup whatever the token turns out
 * to be.
 *
 * @param watchRepos - accepted `watchRepos`, or undefined until the settings form loads.
 * @param tokenConfigured - the credential badge's `configured` fact, or undefined while unknown.
 * @returns true only when a known fact proves the setup is incomplete.
 */
export function needsSetup(
  watchRepos: readonly string[] | undefined,
  tokenConfigured: boolean | undefined,
): boolean {
  return (watchRepos !== undefined && watchRepos.length === 0) || tokenConfigured === false
}

/**
 * Decide what the card does with the current answers.
 *
 * @param watchRepos - accepted `watchRepos`, or undefined until the settings form loads.
 * @param tokenConfigured - the credential badge's `configured` fact, or undefined while unknown.
 * @returns `setup` when the card should open, `configured` when it should retire, and `wait` otherwise.
 */
export function activationPlan(
  watchRepos: readonly string[] | undefined,
  tokenConfigured: boolean | undefined,
): ActivationPlan {
  if (needsSetup(watchRepos, tokenConfigured)) return 'setup'
  if (watchRepos === undefined || tokenConfigured === undefined) return 'wait'
  return 'configured'
}

/**
 * Navigate from the card to the place where the configuration form lives.
 *
 * `onOpenDetails` is the owner's supported route and dismisses the card; `pluginNavigation.openBundle` is the public
 * cross-plugin route to the same bundle page and is called afterwards when the deployment composes it. Neither can
 * open the row page directly: the last hop is the row's **Configure** control, which ticket 09's `plugins.row.config`
 * registration gives that page (research §8.2).
 *
 * @param request - the owner callback, optional navigation service, and the bundle to open.
 */
export function openConfiguration(request: ConfigurationNavigation): void {
  request.onOpenDetails()
  request.openBundle?.(request.packageName)
}
