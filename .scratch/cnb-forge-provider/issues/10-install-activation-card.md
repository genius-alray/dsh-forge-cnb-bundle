# 10: 安装后激活卡

**What to build:** 插件刚安装或刚被启用时，用户会被立刻提示去配置 CNB，而不是面对一个空面板；配置完成后这个提示不再出现。

**Blocked by:** 09

**Status:** done

- [x] 首次安装或启用时弹出激活卡，文案指向 CNB 配置页
- [x] 卡片按钮直接打开配置页；选择稍后不影响会话继续使用
- [x] 已完成配置（有关注仓库且令牌可用）后不再弹出
- [x] 手测证据：禁用→启用路径实测两次；"全新安装 → Enable now" 的 pnpm 安装路径被本沙箱的只读 pnpm store 阻止（见 Resolution），其激活状态与列表开关相同（源码核对）

## Resolution

### What was built

- `src/client/activation.ts` — pure, React-free decision logic:
  - `needsSetup(watchRepos, tokenConfigured)` is the ticket's rule
    `watchRepos.length === 0 || token not configured`. Unknown answers
    (`undefined`: settings not loaded, credential host did not answer, or no
    credential service) are not treated as a setup need; an empty list is a
    definite need even before the token answer arrives.
  - `activationPlan(...)` returns `wait` / `setup` / `configured`, so a
    configured install never flashes the card while the two answers are still
    in flight.
  - `openConfiguration({ packageName, onOpenDetails, openBundle? })` is the
    navigation helper: the owner callback first, then the optional
    `pluginNavigation.openBundle` route.
- `src/client/CnbActivation.tsx` — the self-dismissing `Modal`, copying the
  shipped `dsh-cua` / connector-account shape:
  - title + one sentence pointing at the CNB configuration page;
  - **Later** only calls `onDismiss`; **Configure** calls `onOpenDetails`
    (dismisses and opens bundle details) followed by
    `pluginNavigation.openBundle(packageName)` when that service exists;
  - `watchRepos` comes from the injected `ConfigForm`; the token badge is
    re-read through `remote.credentials` on mount and on every settings
    revision change, so a disable → enable after setup mounts a fresh card and
    immediately retires itself in an effect.
- `src/client/index.tsx` — third registration in the same client half, keyed
  exactly `@local/dsh-forge-cnb-bundle` (the bundle package name the Plugins
  list shows; `ACTIVATION_KEY` in `src/protocol.ts` is that constant).
  Slot props used: the owner's `{ packageName, onDismiss, onOpenDetails }`
  plus the injected `{ hooks: { settings }, describeToken, tokenWritable,
  openBundle }` and the `t` seat from the `cnb` locale namespace.
- `src/protocol.ts` — `ACTIVATION_KEY = FORGE_CNB_PACKAGE`, with a test that
  pins it to `package.json.name`.
- `locale/en.json` + `locale/zh.json` — `close`, `activation.title`,
  `activation.body`, `activation.later`, `activation.configure`; no prose is
  hardcoded in the component.
- `test/client-activation.test.ts` — 14 tests: the four required predicate
  cases (unconfigured / config-only / token-only / fully configured), the
  unknown-answer cases, the three-state plan, and the navigation helper
  (owner route first, optional service second, works without it).

### "First install" means a user-requested enablement

The Plugins owner does not persist a first-run flag, and it raises
`plugins.bundle.activation` only for an explicit enablement:

1. switching the bundle on from the Installed list or its detail page;
2. **Enable now** on the install dialog's success screen.

A bundle enabled by YAML, by a previous run, or by `dsh.profile.bundles` at
boot shows **no** card: the owner's `activation` is component-local state that
only `setBundleEnabled(..., true)` / `enableInstalledNow()` sets (research
§2.3). We deliberately did not invent a persisted first-run flag; the panel's
own "not configured" state remains the durable explanation.

### Commands and gates (ticket branch, before the merge)

```bash
npm run typecheck   # host + client tsc, clean
npm test            # 19 files, 328 tests passed (14 new in client-activation.test.ts)
npm run build       # tsc host build + rolldown client bundle (lib/client/index.js)
npm run verify:home # OK; PROBE cnb=...; real ~/.dsh/profiles unchanged
```

### Manual evidence (isolated `DSH_HOME`, never the real `~/.dsh`)

Throwaway home `.worktrees/10-activation/.home/gui10/home`, profile `gui`
copied from the shipped `web` template, forge bundle + this package added as
layers, this package installed as a `file:` dependency with a
`node_modules/@local` symlink but **left out of `dsh.profile.bundles`** so the
first enablement came from the Plugins switch. Booted on port 3099 and driven
with Playwright. Full narrative:
`.scratch/cnb-forge-provider/evidence/10-manual-evidence.txt`.

- **Enable with nothing configured** — the switch on (`setBundleEnabled 200`)
  loaded `/plugins/??@local/dsh-forge-cnb-bundle/client.js` and the modal
  appeared with title `配置 CNB`, the one-sentence body, and
  **稍后 / 去配置**. Screenshot `10-activation-card-first-enable.png`.
- **Later** — the modal closed and a new session opened; the UI stayed
  usable.
- **Disable → enable again** — the card appeared again (second
  `setBundleEnabled 200`), screenshot `10-activation-card-second-enable.png`.
  The two screenshots are byte-identical because the UI state is identical;
  the network log distinguishes the two cycles.
- **Configure** — `onOpenDetails` opened the bundle page
  (`10-activation-configure-bundle-page.png`); the row's **配置 CNB** control
  opened the same form (`10-configured-form.png`). This is the documented
  second hop: the owner exposes bundle details only, and ticket 09's
  `plugins.row.config` supplies the row's Configure control; no public seam
  opens the row page directly.
- **Configured ⇒ no card** — saved `watchRepos = [alray-lab/dsh-lab]` and a
  token, then ran two full disable → enable cycles. The client half reloaded
  each time and `/api/credentials/describe` answered, but no modal appeared
  (5 s wait; `配置 CNB` absent). Screenshot `10-no-card-after-setup.png`.
- **State files** — `10-profile-package.json` (bundle now selected),
  `10-saved-profile-patch.yml` (`watchRepos` only; no token),
  `10-isolated-credentials.txt` (`refs.CNB_TOKEN`, value redacted),
  `10-network-requests.txt`, `10-http-evidence.txt` (shell 200 + client module
  200), `10-console.log` (no page errors), `10-boot.log`.
- **Isolation** — `10-isolation-before.txt` / `10-isolation-after.txt`:
  real `~/.dsh/.credentials.yaml` sha256 and the real `~/.dsh/profiles` tree
  sha256 unchanged across a final configured disable → enable; the real
  profiles' newest mtime predates the isolated boot.

### Deviations / honest notes

1. **The Configure button is a two-hop path, not a deep link.** The owner gives
   `onOpenDetails()` (bundle details) and no `openSettings`. We call it, then
   `pluginNavigation.openBundle(packageName)` when the Plugins page provides
   that service (read softly through `ctx.get`, so no hard dependency); both
   land on the bundle page, where the row's Configure control opens the form.
   This matches research §8.2 and is the best public seam available.
2. **"Token configured" means the managed credential store.** The card uses the
   same `remote.credentials.describe` badge as the configuration page. A token
   supplied only by `tokenEnv`/`~/.cnb/token` can make readiness `ready` while
   the badge still says "not configured"; in this isolated run readiness was
   `就绪` from the host's own CNB token file even though the badge was
   `未配置`. Such a user still sees the card on an explicit enablement until
   they store a token in the GUI (or dismiss it). Treating the badge as the
   source of truth keeps the card and the page from disagreeing; using
   readiness instead would make the card depend on a network round trip and
   would nag on transient `unavailable`.
3. **The fresh-install → Enable now path was not executable here.** A second
   throwaway home's `dsh plugin add file:<worktree>` (the same pnpm path the
   install dialog drives) failed with
   `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK ... Read-only file system (os error
   30)` because pnpm's store is outside the writable workspace. The owner
   activation state for that path is identical to the list switch
   (`setActivation(installed)` / `setBundleEnabled(name, true)`); our card
   depends only on `enabled`, the `forge-cnb` settings, and the credential
   badge, so it was verified end-to-end on the switch path and source-checked
   on this one.
4. **Unknown answers keep the card closed.** `activationPlan` returns `wait`
   for an unloaded settings value or a pending token read, so "already
   configured ⇒ never shows" holds without a flash; the cost is that a card
   for a definitely-incomplete setup may open a moment before the second
   answer arrives only when the first answer already proves the need (empty
   watch list, or a definite missing token).

### Risks

- The env/file-token case in note 2 is the one place the card can appear for a
  working provider; it is a deliberate "the GUI badge is the truth" choice.
- The fresh-install activation path remains unverified end-to-end in this
  sandbox (note 3).
- `pluginNavigation.openBundle` is called after `onOpenDetails`; it is
  redundant when both exist and could overwrite a bundle page's `from: 'more'`
  return target. Our bundle is a third-party Installed entry, not a More-list
  official bundle, so the loss cannot occur in practice; the test pins the
  ordering.

### Conflicts

None at implementation time. The ticket committed as `e8de1b5`;
`git merge feat/cnb-forge-provider --no-edit` (then at `72993ea`, ticket 06
included) merged cleanly as `b930ded`. Gates re-run on the merged tree:
`typecheck` (host + client) clean, `test` 20 files / 349 tests,
`build` and `verify:home` green.
