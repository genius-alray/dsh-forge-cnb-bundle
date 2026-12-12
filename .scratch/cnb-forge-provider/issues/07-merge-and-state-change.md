# 07: 合并与状态变更

**What to build:** 能在面板里合并一个合并请求（可选合并方式），也能关闭与重新打开它；当 head 已经不是用户看到的那个提交时，合并必须被拒绝。

**Blocked by:** 02

**Status:** done

- [x] 合并前读取 head 与用户确认的提交比对，不一致返回 `stale` 且不发出合并请求；一致则合并成功
- [x] 合并方式在仓库允许的范围内生效；关闭与重新打开反映到状态字段
- [x] 接口没有"期望提交"参数这一限制被记录在代码注释与验收记录里，不得靠假设掩盖
- [x] 只在 PR #2 上做破坏性验证：关闭→重新打开→合并，最终状态为已合并且关闭时间有值；PR #1 保持 open

## Resolution

实现提交：`feat: merge, close/reopen, and review requests`（本分支）。

### 新增/修改文件

- `src/actions.ts`（新增）：`createActionHandler` 提供 `merge`、`changeState`、`requestReviews`；导出 `confirmHead` 作为
  head 守卫的共享实现，供 ticket 05/06 在写评论/提交评审前复用（本分支合并时 ticket 05 尚未落地，因此由本票先写）。
- `src/provider.ts`：把 `merge`/`changeState`/`requestReviews` 接到 action handler；`markReady` 保持原有诚实失败
  （`failed` + `is_wip` 只读），未伪装成功。
- `test/actions.test.ts`（新增，24 个测试）：provider 接缝，全部走 `FakeCnbApi` + 录制 fixture。
- `test/fixtures/`：`pull-2.json`、`write-patch-close-200.json`、`write-patch-reopen-200.json`、
  `write-merge-squash-200.json`、`write-merge-style-merge-200.json`、`write-merge-style-rebase-200.json`、
  `write-reviewers-201.json`、`error-merge-on-closed-409.json`、`error-merge-conflicting-409.json`、
  `error-merge-missing-commit_title-400.json`、`error-patch-state-invalid-400.json`、`error-pull-not-found-404.json`、
  `error-review-approve-self-403.json`。写入类 fixture 来自 probe 期间的 PR #3/#4/#5 真实响应；`pull-2.json` 是
  PR #2 的真实响应。响应体里的 `number` 不参与映射断言。
- `scripts/verify-actions.mjs` + `package.json` 的 `verify:actions`：真实 `HttpCnbApi` + `~/.cnb/token`，`--live`
  必填，固定只操作 PR #2，不进入 `npm test`。

### 行为

- `merge`：先 `GET /pulls/{n}` 读 head；与 `request.headSha` 不一致立即返回 `{code:'stale'}`，**不发送**任何 merge
  请求。一致时发送 `PUT /pulls/{n}/merge`，body 精确为：
  - `merge_style`：请求的 `merge`/`squash`/`rebase`（与 CNB 枚举同名）；
  - `commit_title`：合并请求自身的标题（唯一可诚实陈述的标题）；
  - **不发送 `commit_message`**：没有任何可诚实构造的正文，因此宁缺毋滥。
  - 响应 `merged:true` → 成功；`merged:false` → `failed` 并保留服务端 `message`；409/400/403 等有状态码的拒绝 →
    `failed` 且 `errmsg` 原文保留；401 → `unauthenticated`；有写入但读不到答案（超时/网络中断，无 HTTP 状态）→
    `unknown`，提示先在主机核实再重试。全路径不重试。
- `changeState`：`close` → `PATCH {state:'closed'}`，`reopen` → `PATCH {state:'open'}`；PATCH 后重新 `GET` 读回状态，
  与目标不符返回 `failed` 并给出观察到的状态（`merged` 优先于 `closed`）。`ready`/`draft` → `failed`，说明 CNB 的
  `is_wip` 只读、没有请求发出。
- `requestReviews`：`kind:'team'` 直接 `failed` 并点名不支持的 kind 与 login（不静默丢弃后继续加 user）；其余按
  login 去重后 `POST /reviewers`，随后重新 `GET` 读 `reviewers[]`；只有请求的 login 全部出现才算成功。未知 login
  或作者被 CNB 静默忽略（201 但 `reviewers:[]`）→ `failed`，消息说明 CNB 的静默语义。POST 成功但回读失败 →
  `unknown`。

### 不能验证 / 已知限制

1. **没有 expected-sha 参数（必须记录）**：CNB 的 `PUT /pulls/{n}/merge` body/query 都没有期望提交字段（swagger
   与实测双重确认）。本实现只能"先读 head → 比对 → 再 PUT"，读与写之间的窗口真实存在；实测在 head 已被推进后
   merge 仍然成功且没有任何警告，所以该窗口只能收窄、不能关闭。代码注释（`src/actions.ts` 模块头与 `merge` 注释）
   明确写明这一点，禁止以后误以为这是原子的 compare-and-swap。
2. **`mergeable` 不是保证**：CNB 曾对 rename 导致的 remove/modify 冲突报 `mergeable` 并成功合并，静默丢掉分支改动
   （research 01 §4）。代码注释同样记录；本票没有再次制造该场景。
3. **`requestReviews` 成功路径**：只有一个账号，线上只能观察"201 + reviewers 仍为空"的静默忽略；"login 真的出现
   在 `reviewers[]`"只由 fixture/合成响应覆盖。这是 SPEC 已记录的单账号风险。
4. **registry 的 `requestReviews` 门控**：契约注册表在 `reviewerCandidates` 缺失时会直接报 "requests no reviews"
   而不调用 `requestReviews`。`reviewerCandidates` 属于 ticket 11；本票在 provider 上已实现并可直接调用（验收脚本
   即如此），ticket 11 接上 `reviewerCandidates` 后注册表路径才可用。
5. `rebase` 风格会忽略 `commit_title`（research 01 §3.5），本票只对 squash/merge/rebase 的 body 与响应映射做了
   fixture 断言；真实 PR #2 用 squash 合并。
6. `fast_forward` 是 CNB 枚举里的第四个值，但契约 `MergeMethod` 只有三个，本票不发送它。

### 真实机器验收（唯一破坏性目标：PR #2）

`npm run verify:actions -- --live` 输出（2026-12-12）：

```
verify:actions: alray-lab/dsh-lab #2 via https://api.cnb.cool
verify:actions: step=read state=open is_merged=false closed_at=""
verify:actions: step=stale-guard result=stale observed=state=open is_merged=false closed_at="" message="CNB merge request 2 head is now af489edb823c4e7005e4134acd0f155545cea682, not the confirmed 0000000000000000000000000000000000000000; refresh before merging"
verify:actions: step=close state=closed is_merged=false closed_at="2026-12-12T07:18:43Z"
verify:actions: step=reopen state=open is_merged=false closed_at=""
verify:actions: step=mergeable mergeable_state="mergeable" head=af489edb823c4e7005e4134acd0f155545cea682
verify:actions: step=merge state=closed is_merged=true closed_at="2026-12-12T07:18:47Z"
verify:actions: step=merged_by "alray"
verify:actions: PASS #2 closed -> reopened -> merged, final state=closed is_merged=true closed_at="2026-12-12T07:18:47Z"
```

- stale 证据：bogus head 返回 `stale`，随后 PR #2 仍是 `state=open is_merged=false`、head 未变 ⇒ 没有写出 merge。
- 最终 PR #2：`state=closed`、`is_merged=true`、`closed_at="2026-12-12T07:18:47Z"`。
- PR #1 验收前后均为 `state=open is_merged=false`，head `b7fe22b2…` 未变，未被本票触碰。

### 门禁

`npm run typecheck`、`npm test`（9 个文件 / 165 个测试，其中本票 24 个）、`npm run build`、`npm run verify:home`
全部通过。
