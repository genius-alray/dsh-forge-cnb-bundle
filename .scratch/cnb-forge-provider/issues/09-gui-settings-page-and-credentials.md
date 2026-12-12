# 09: GUI 配置页与凭据

**What to build:** 用户不碰任何配置文件，在插件页就能维护关注仓库、看到连接状态、触发重新检测，并把访问令牌存进凭据库而不是配置里。

**Blocked by:** 01

**Status:** done

- [x] 配置页可编辑关注仓库（换行分隔），保存后 provider 热更新且无需重启
- [x] 非法仓库标识有就地提示，不会把坏值写进配置
- [x] 状态灯反映就绪状态：就绪 / 未登录（附登录命令）/ 不可达；"重新检测"可手动触发
- [x] 令牌写入凭据库；profile 的补丁 YAML 中不出现明文令牌
- [x] 面板手测清单在隔离 home 中完成，并记录"保存后无需重启即生效"的证据

## Resolution

### What was built

Host half (`src/`):

- `protocol.ts` — the half boundary: channel `/forge-cnb`, endpoint `status`, the settings section id
  `cnb`, the row-config key `@local/dsh-forge-cnb-bundle#forge-cnb`, the shared repository-slug RegExp
  (so client validation and the Host schema cannot drift), and the bounded payload/result types.
  `idx`/`status` results use a small local `ReadinessView` that is structurally identical to
  `ForgeReadiness`, so the browser bundle does not import the Host forge package.
- `repo-probe.ts` — one repository's connectivity through the real `CnbApi.repository`; readiness is the
  cheap gate (a non-ready host short-circuits to the same state for every repository without a network
  call), aborts are rethrown rather than displayed as connectivity, and a 401 stays `unauthenticated`
  while every other transport outcome is `unavailable`.
- `rpc.ts` — `createStatusHandler`: owner-only (same guard as `dsh-timeline`), one endpoint, bounded
  payload validation (≤ 20 slugs, trimmed, de-duplicated, same slug grammar as the config schema),
  readiness through `ctx.forge.readiness` (the panel's own source of truth), failures as one
  `code`/`message`, and an abort rethrown so the carrier cancels.
- `index.ts` — shares one token/transport seam between the provider and the probe (`resolveCnbToken`
  per call, live `hosts`/`watchRepos`), and mounts the RPC channel through
  `ctx.inject(['connection', 'webServer'], …)` (both are required: `rpc.handle` registers a route on the
  Web server).

Browser half (`src/client/`, built to `lib/client/index.js`):

- `index.tsx` — Cordis client plugin (`inject`, `apply`): registers the `cnb` locale namespace, the
  `settings.section` (id `cnb`, order 40) and `plugins.row.config` keyed
  `@local/dsh-forge-cnb-bundle#forge-cnb`. One injected face serves both surfaces.
- `CnbSettings.tsx` — the page: watchRepos textarea with inline per-line validation, save only when the
  draft is valid and dirty, per-repository status rows, one readiness light with the copyable
  `signIn.command`, a re-check button, and a password token field that writes through
  `remote.credentials` and only ever displays `describe`'s presence badge (`configured`/`source`/`masked`).
- `model.ts` — pure (no React) normalization/validation, token-ref derivation and grammar check,
  readiness → light mapping (unknown state = failure, never assumed ready), per-repo mapping, and a
  strict decoder for the Host's status value (a malformed answer is "the check failed", not a guessed
  light).
- `api.ts` — the two remote calls: `/forge-cnb` status (sends the explicit saved list, so the Host never
  substitutes its own) and the credential describe/set/unset wrappers.
- `cnb.css` — one stylesheet delivered through `meta().stylesheets`; theme tokens only.

Build/delivery:

- `tsconfig.client.json` — DOM + `react-jsx`, bundler resolution, `resolveJsonModule`, `noEmit`.
- `scripts/build-client.mjs` — rolldown (one CJS chunk, React/primitives/store/zod/cordis external) wrapped
  in the `window.__ModuleLoader__.load({id, factory, meta})` registration the shell expects; the CSS text
  is inlined in `meta`, so the artifact is one file. The id comes from `package.json`.
- `package.json` — `dsh.client` (`platform: web`, inject list), `build:host`/`build:client`,
  `typecheck:host`/`typecheck:client`, client packages and `@types/react`/`rolldown` as devDependencies
  (the client packages are provided by the DSH installation, as `dsh-timeline` does).
- `locale/en.json`, `locale/zh.json` — nested `meta` block (the real reader format) plus a `ui` dictionary;
  the dictionaries are imported at build time and registered as namespace `cnb`, so no prose is hardcoded
  in components.

Tests added (vitest, no DOM): `test/client-model.test.ts` (textarea normalization/validation, slug
parity, credential-ref grammar, readiness/repo presentation, status decoding, row-key/package parity),
`test/client-api.test.ts` (RPC call/payload/outcome mapping, credential wrappers), `test/repo-probe.test.ts`,
`test/rpc.test.ts`, and the registration test now asserts the `/forge-cnb` route and its owner guard.

### Commands run

```bash
npm run typecheck   # host + client tsc, clean
npm test            # 11 files, 170 tests passed
npm run build       # tsc host build + rolldown client bundle
npm run verify:home # OK; PROBE cnb=…; real ~/.dsh/profiles unchanged
```

### Isolated-home verification (never the real `~/.dsh`)

Throwaway home `.worktrees/09-gui/.home/gui-verify/home`, profile `gui` copied from the shipped `web`
template, forge bundle + this package added as layers, this checkout linked as `@local/dsh-forge-cnb-bundle`,
then booted with `dsh --profile gui --patch <observer> --port 3099 --no-open` and driven in a browser
(Playwright). The provider's `apiEndpoint` pointed at a local CNB fixture (`127.0.0.1:3130`, Bearer
`good-token`) so `ready` / `unauthenticated` / `unavailable` are deterministic without a shared credential;
the traffic still goes through the real `createHttpCnbApi` transport.

What the isolated run proved (screenshots + captured artifacts in
`.scratch/cnb-forge-provider/evidence/`):

- **Settings → CNB renders** (`09-settings-unauthenticated.png`, `09-settings-ready-and-repos.png`,
  `09-settings-english.png` after switching the UI language; en/zh dictionaries both render).
- **Plugin row → Configure opens the same body** (`09-plugin-row-configure.png`): the row shows our
  `plugins.row.config` body, while the Settings nav keeps the separate `settings.section` entry (no
  duplicate section on the row page).
- **Inline validation** (`09-settings-inline-validation.png`): line 2 rejected in place, Save disabled, and
  the profile patch is untouched until the value is valid.
- **Hot reload without restart and without page refresh**: saving a changed watchRepos wrote the provider's
  config into `profiles/gui/cordis.patch.yml`; the loader emitted
  `loader/volatile-update paths=[["watchRepos"]]` (`09-volatile-update.log`, captured by a `--patch`
  observer plugin because the loader does not log the event itself); the page marker
  `window.__ticket09Marker` survived the save (no navigation/reload); a status call with an omitted list
  returned the new four-slug list, proving the Host-side config moved too; the process kept the same
  `dsh web:` token line (no restart). The page then showed the new row list and the "saved, provider
  reloaded in place" notice.
- **profile patch YAML**: `09-saved-profile-patch.yml` has `watchRepos: [ … ]` and no token field/value.
- **credentials store**: `.credentials.yaml` gained `refs: CNB_TOKEN: <value>` after the token save
  (`09-credentials-ref.txt`; the value is the fixture token and is redacted there), and the badge showed
  `configured` + masked value (`09-settings-token-configured.png`).
- **Status light states**: `ready` with mixed per-repository results (`09-settings-ready-four-repos.png`,
  one reachable + three `not found`), `unauthenticated` with the copyable `cnb login` command
  (`09-settings-unauthenticated.png` and after saving a bad token
  `09-settings-bad-token-unauthenticated.png`), and `unavailable` after stopping the fixture
  (`09-settings-unavailable.png`, all rows inherit it). `09-status-rpc.json` is the raw RPC answer.
- **Isolation**: `~/.dsh/profiles` file hashes were identical before and after, and the real
  `~/.dsh/.credentials.yaml` sha1 did not change (`09-isolation.txt`). The earlier accidental
  `dsh web --help` without `DSH_HOME` failed with `EROFS` before writing anything.

Only visually checked (no automated DOM test in this repo): the React rendering/layout itself, the
copy-button clipboard call, and the row's Configure navigation. Their inputs and outputs are covered by
the unit tests (presentation mapping, payload mapping, RPC result) plus the screenshots above.

### Deviations forced by the real API / implementation

1. **`ctx.remote.credentials` cannot be read as a property without injecting it.** The first isolated
   boot failed with `cannot get property "remote.credentials" without inject`. The client now reads it
   softly with `ctx.get('remote.credentials')`, so the page still mounts on deployments that compose no
   credential Remote (research §10 risk 4); the token section explains it is unavailable there.
2. **The probe channel registers through `ctx.inject(['connection', 'webServer'], …)`.** Injecting only
   `connection` mounts before the web server exists and `rpc.handle` throws; the route was absent until
   both were injected (the `dsh-timeline` precedent does the same).
3. **`locale/en.json` / `locale/zh.json` use the nested `meta` shape.** The previous flat `meta.title`
   keys are not read by `app-boot`'s `readPluginMeta`; they are now `{ meta: { title, description }, ui: {…} }`.
   That also fixed the package's display title/description in the Plugins list.
4. **`exports["./client"]` no longer carries a `types` path.** The client artifact has no declaration
   emit (it is a wrapped browser bundle, not an ESM entry); resolution only needs `default`.
5. **The status light uses our own `/forge-cnb` `status` endpoint** (whose Host implementation calls
   `ctx.forge.readiness`, the panel's source of truth) instead of the `remote.forgePanel.hostReadiness`
   Remote, so the settings page does not depend on the forge panel client being composed. It also carries
   the per-repository answers, which `hostReadiness` cannot.
6. **The research's §8.1 "minimum" recommended `settings.section` alone; this ticket registered both
   surfaces as required**, with the corrected key `@local/dsh-forge-cnb-bundle#forge-cnb`.
7. **`dsh.client.inject` also lists `dsh-api-remotes` and `dsh-client-locale`** in addition to the
   research's four: the half uses the Remote service and registers a locale namespace.
8. **Verification used a local CNB fixture** rather than live `cnb.cool` (no real credential was used or
   copied, and the three light states stay reproducible). Readiness and probes use the real `CnbApi` HTTP
   transport, not a fake.
9. **`plugins.bundle.activation` is not implemented here** — that is ticket 10; the locale namespace and
   slot-registration shape are already in place for it.

### Risks for ticket 10

- The activation slot's key is the exact bundle package name (`@local/dsh-forge-cnb-bundle`), and the
  card must be the self-dismissing `Modal` shape (`dsh-cua` / connector-account precedent). Its state is
  component-local, so enabling from YAML or a previous run shows nothing.
- Registering a third slot in this client half is additive and HMR-reloadable (verified: a rebuild was
  picked up without a page refresh), but keep the injected face and locale registration unchanged.
- Because `plugins.row.config` now exists for the `forge-cnb` row, the row page suppresses the claimed
  `settings.section` there; the card's second hop should use the row's Configure control (or
  `pluginNavigation.openBundle`), not assume a Settings deep link.
- The credential badge's `source` for a GUI-written token is `file` (the managed store is file-backed);
  do not test for `source === 'user'`.
- The probe endpoint is owner-only and bounded to 20 slugs; ticket 10 should not reuse it for arbitrary
  network checks.

### Conflicts

No conflicts, during development or in the merge. The ticket committed as `acfcd99`; `git merge
feat/cnb-forge-provider` (then at `2e76d50`, tickets 03/04/05/07/11 included) merged cleanly as `fe636f7`
with `--no-edit`; `typecheck` (host + client), `test` (17 files, 286 tests), `build` and `verify:home`
were all re-run green on the merged tree.
