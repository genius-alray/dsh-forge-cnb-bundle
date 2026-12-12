# 01: Provider 身份与 readiness

**What to build:** 装好插件后，面板认得 cnb 仓库：远端地址被正确归一为仓库身份，合并请求地址能双向映射，当前凭据状态以 `ready` / `unauthenticated` 呈现，未登录时给出可直接复制的登录命令、登录后显示当前用户。这一票同时立起唯一的外部接缝（CNB API 端口）与录制夹具。

**Blocked by:** 00

**Status:** done

- [x] `https://cnb.cool/alray-lab/dsh-lab`、`.../dsh-lab.git`、嵌套组路径都归一为 `forge=cnb`、`host=cnb.cool`、完整命名空间 owner、仓库名
- [x] 合并请求地址与其反向构造往返一致；不在 `hosts` 内的地址不被认领
- [x] 无 token → `unauthenticated` 且带可复制的登录命令；有 token → `ready` 且 viewer 为用户登录名；401 → `unauthenticated`；连不上 → `unavailable`
- [x] token 解析顺序为 credentials → 配置指定的环境变量 → `~/.cnb/token`，三者皆无时不得抛出启动异常
- [x] 离线层：URL 表驱动测试与 readiness 映射测试；录制 `user` 与 `repository` 两份夹具
- [x] 真机层：在隔离 home 中注册成功，且 `cnb.cool` 不与 github/gitlab 的 host 冲突到被注册表拒绝

## Resolution

### What was built

- `src/api/types.ts` — raw snake_case CNB JSON shapes for exactly the endpoints the provider needs.
- `src/api/port.ts` — `CnbApi` port, 29 typed methods, no generic `request`, every method takes the
  repo slug and an `AbortSignal`.
- `src/api/http.ts` — full REST client: Bearer auth, vendor `Accept`, configurable base, composed
  per-request deadline, base64 `contents`, `x-cnb-page`/`x-cnb-page-size`/`x-cnb-total` pagination that
  stops on a stalled cursor and reports `truncated`, 8 MiB response guard → `too-large`.
- `src/api/failure.ts` — `CnbApiError` plus HTTP/`errcode`/`errmsg` classification. Read 401/403 →
  `unauthenticated`; write 403 → `failed` with the server text preserved; 404 → `not-found`; 429 /
  rate-limit text → `rate-limited`; timeout → `unavailable`; oversize → `too-large`; unknown → `unavailable`.
- `src/credentials.ts` — credentials → `tokenEnv` environment → `~/.cnb/token`
  (`{auths:{"cnb.cool":{access_token}}}`). Missing/malformed file and absent service are absence, never
  a throw; the token is never logged.
- `src/identity.ts` — remote parsing (`.git`, trailing slash, nested groups, `http(s)`, case-insensitive
  host restriction) and change-request URL round-tripping.
- `src/readiness.ts` — real `GET /user` probe; `cnb login` sign-in command on no token/401; network,
  timeout, and unexpected answers become `unavailable`; never throws.
- `src/provider.ts` — `createProvider` with identity and readiness implemented, `fileUrl` implemented,
  `findByHead` implemented against the port (the signature has no failure channel, so a stub could only
  throw or fabricate), and honest stubs for the rest. `viewerLoginOf(provider)` exposes the login a
  successful probe learned for later tickets' `fetch`.
- `src/index.ts` — real `ctx.forge.register`, `loader/volatile-update` → `registration.replace` (one
  synchronous step, no gap), credential service read lazily per resolution, effect-bound disposal on unload.
- `test/support/fake-cnb-api.ts` — fixture-driven `CnbApi` fake, method-or-route keys, unrecorded-route
  error, call assertions, and `raiseForgeFailure`.
- `test/fixtures/user.json`, `test/fixtures/repository.json` — copied scrubbed recordings only.

### Commands run

```bash
npm run typecheck   # clean
npm test            # 7 files, 116 tests passed
npm run build       # clean (tsc -p tsconfig.build.json)
npm run verify:home # exit 0, PROBE exit=0
```

`verify:home` tail:

```
PROBE cnb={"forge":"cnb","label":"CNB","changeRequestNoun":"merge-request","hosts":["cnb.cool"]}
PROBE github={"forge":"github","label":"GitHub","changeRequestNoun":"pull-request","hosts":["github.com"]}
PROBE cnb-remote={"forge":"cnb","host":"cnb.cool","owner":"alray-lab","name":"dsh-lab"}
PROBE exit=0
verify:home OK
```

The real forge bundle inserts both `forge-github` and `forge-gitlab`; booting the probe with
`PROBE_REQUIRE_CNB=1` succeeded while both were registered, so `cnb.cool` did not collide with either
family. `npm run verify:home` now sets `PROBE_REQUIRE_CNB=1` in `package.json`.

### Evidence

- Identity: table-driven tests cover plain/`.git`/trailing-slash/nested/`http(s)`/uppercase-host remotes,
  custom `hosts`, and rejects SSH, foreign hosts, lookalike hosts, bare repo names, issues, and
  non-numeric/zero pull numbers; change-request URLs round-trip.
- Readiness: missing token (no host call), 401 (host text preserved, sign-in command), DNS/network,
  timeout, unexpected throw (never rejects), unserved host; success reads `username` from the recorded
  `user.json` and stores it for `fetch`.
- Credentials: temp `HOME` proves credentials > env > file, custom `tokenEnv`, empty env falls through,
  missing/malformed file does not throw, and a multi-host file picks the probed host's token.
- Registration: metadata, real `ForgeService.register`/`describe`/`repositoryFromRemote`, synchronous
  `replace` with no gap, clean unregister, coexistence with a github provider, and the
  `loader/volatile-update` wiring.

### Risks for later tickets

- The transport implements every port method, but only `user` (readiness) and `gitHead`/`listPulls`
  (`findByHead`) are exercised by tests; the remaining endpoints are implemented from the live-verified
  record and their fixtures, not re-probed per method here.
- `findByHead` is a working baseline rather than a stub: CNB's return type has no failure result and the
  ticket forbade throwing/fabrication. Ticket 08 should still own its budget, fork, and default-branch
  refinements on top of the existing query.
- Ticket 08 must declare `viewer` + `listForViewer` + `countForViewer` together; this ticket intentionally
  declares no viewer capability.
- The real `ctx.credentials` service already layers the environment below its managed store. This
  provider's explicit order still falls through to the environment, per this ticket; a custom provider
  that treats "service mounted" as authoritative will behave the same in practice.
- `http.ts` pagination trusts `x-cnb-page` as the cursor and falls back to the requested page when that
  header is absent; a host that repeats a page is reported `truncated` instead of looping.
- The first `verify:home` run failed the side-effect stage because the running DSH Web GUI changed
  `~/.dsh/profiles/web` concurrently during the run; an immediate rerun against the settled profile
  passed. The harness itself wrote only its throwaway home.

### Stubs left for later tickets

| Member | Result now | Ticket |
|---|---|---|
| `fetch` | `unavailable`, names ticket 02 | 02 |
| `diff`, `fileText` | `unavailable`, names ticket 03 | 03 |
| `merge` | `failed`, names ticket 07 | 07 |
| `markReady` | `failed` (CNB has no writable draft flag), names ticket 07 | 07 |
| `findByHead` | implemented baseline, refine in 08 | 08 |
| optional reads/writes (`readReview`, `addComment`, `submitReview`, `writeReview`, `changeState`, `commits`, `compare`, `mergeBase`, `readDescription`, `readActivity`, `reviewerCandidates`, viewer lists) | omitted until their tickets | 03–08, 11 |
