# 05: 会话评论与提交评审

**What to build:** 能在面板里对一个合并请求发会话评论，也能一次性提交一条评审决定（评论/通过/请求修改）并附带多条行内评论——评审在 cnb 网页上立刻可见。

**Blocked by:** 02

**Status:** done

- [x] 会话评论写入成功后读回一致；写请求从不重试，结果不确定时如实报告"未知"
- [x] 提交评审支持三种决定与多条行内评论（文件、行号区间、左右侧）
- [x] 写前校验 head：与用户看到的 head 不一致时返回 `stale` 且不发出写请求
- [x] 自审被服务端拒绝时返回失败并保留服务端原文（实测为 403），不得吞掉或改写
- [x] 真机层：在 PR #1 上发一条会话评论与一条带行内评论的评审，随后读回验证

## Resolution

### 实现内容

- `src/actions.ts`（新）— 写路径共享管线，tickets 06/07 直接复用，不复制：
  - `resolveWriteTarget(ref, deps)`：按 host 解析 token → 构造 `CnbApi`；无 token 返回 `unauthenticated`，
    token 解析抛错返回 `failed`（两者都没有碰到主机）。
  - `guardHead(ref, headSha, deps, signal)`：**先** `GET /pulls/{n}`，读到的 `head.sha` 与用户看到的提交不一致
    时返回 `stale`，调用方因此不发任何写请求；读失败 → `unauthenticated`/`failed`（什么都没写）。
    返回 `{target, pull}` 以便 07 复用同一次读，不再重复 `GET /pulls/{n}`。
  - `writeFailure(error, credentials)`：写路径失败分类，见下表。**没有重试**：`CnbApi` 每个方法只发一次请求，
    provider 也不循环。
  - `rethrowIfAborted(signal)`：注册表会丢弃"调用期间已取消"的结果（research §3.4），所以取消必须继续抛出，
    不能悄悄变成 action failure。
- `src/write.ts`（新）：
  - `addComment(ref, body, signal)`：`POST /pulls/{n}/comments`，一次；成功 `undefined`；401/403 →
    `{code:'unauthenticated'}` 并原样保留服务端文本；其他确定拒绝 → `{code:'failed'}` 带 cnb 的 `errmsg`；
    不确定 → `{code:'unknown'}` 带主机/传输层文本。
  - `submitReview(ref, request, signal)`：先 `guardHead`；`kind:'comment'` → `event:'comment'` + 一条行内评论；
    `kind:'review'` → `event` 映射 `comment→comment`、`approve→approve`、`request-changes→request_changes`，
    发送 body 与每一条行内评论；成功 `{ok:true, url}`。
  - 行内评论映射：`{path, start_line, end_line, start_side, end_side, body, subject_type:'line'}`；契约的
    `L`/`R` → `left`/`right`；**start 与 end 两套字段都发**（实测 `subject_type:'line'` 即使单行也必须两个
    `*_line` 都在，swagger 写的是可选）。
  - 评审 URL：cnb 的 `api.PullReview` 响应没有网页 URL 字段（实测），因此成功 URL 是 PR 网页 URL +
    `#review-{review.id}`。页面本身可导航；fragment 是评审的稳定定位符，不是 cnb 文档承诺会滚动的锚点。
  - 空 body：cnb 对 `body:""`、缺字段、纯空白一律 `400 {"errcode":2000088,"errmsg":"pull review body is
    mandatory"}`（实测）。契约的 `kind:'comment'` 没有评审正文，`kind:'review'` 也可能收到空正文，故两者在
    空/纯空白时发送 U+200B（零宽空格）：它是 cnb 能接受的最小正文，网页渲染为空白，保留"无评审意见"的语义。
    非空正文原样发送。
- `src/provider.ts` — 在 `WIRING` 处接上 `addComment`/`submitReview`；token 解析与 transport 和 readiness/reads
  完全同一条路径。
- `scripts/verify-write.mjs` + `package.json` 的 `verify:write` — 真机验收（见下）。
- `test/write.test.ts` — 17 个 provider 层测试，全部经由 fake `CnbApi`。
- `test/fixtures/` — 新增录制：`write-comment-201.json`、`write-review-inline-line-201.json`、
  `write-review-body-only-201.json`、`error-review-approve-self-403.json`、
  `error-review-request-changes-self-403.json`、`error-review-body-mandatory-400.json`（最后一份是本次真机 400
  的原文，用来锁住"服务端 `errmsg` 逐字保留"）。PR #1 读回用已有的 `pull-1.json`（head 仍是
  `b7fe22b2…`）。

### 发给 cnb 的请求体（测试断言的实际形状）

`kind:'comment'`（单条行内评论，无评审正文）：

```json
{
  "event": "comment",
  "body": "\u200b",
  "comments": [
    {"path": "src/a.txt", "start_line": 1, "end_line": 2, "start_side": "right", "end_side": "right",
     "body": "published inline", "subject_type": "line"}
  ]
}
```

`kind:'review'`（request-changes、右侧两行 + 左侧一行）：

```json
{
  "event": "request_changes",
  "body": "ship it after these two",
  "comments": [
    {"path": "src/a.txt", "start_line": 1, "end_line": 2, "start_side": "right", "end_side": "right",
     "body": "new side", "subject_type": "line"},
    {"path": "src/b.txt", "start_line": 1, "end_line": 1, "start_side": "left", "end_side": "left",
     "body": "old side", "subject_type": "line"}
  ]
}
```

没有发送 `work_mode`（实测无效果，见 research §3.1）。`comments` 为空数组时整个字段省略，避免 cnb 对空
`comments` 的 `subject_type` 校验。

### 写失败分类（`writeFailure`）

| 传输结果 | `addComment` | `submitReview` | 理由 |
|---|---|---|---|
| 401 | `unauthenticated` | `failed` + 服务端原文 | `ForgeReviewResult` 没有 `unauthenticated` |
| 403 | `unauthenticated` + 服务端原文 | `failed` + 服务端原文 | 票据要求 addComment 403 归 unauthenticated；评审 403（自审）必须 `failed` 且原文不可改写 |
| 其他 4xx（400/404/409/413/429，408 除外） | `failed` + `errmsg` | `failed` + `errmsg` | 主机读到了请求并明确拒绝，什么都没写 |
| 408 / 5xx | `unknown` | `unknown` | 请求可能已到达主机，结果未知；必须先在主机确认 |
| 无 status（网络断开/超时） | `unknown` | `unknown` | 同上；这是传输层唯一能给出的形状 |
| 2xx 但响应体无法解析 | `unknown` | `unknown` | 写可能已生效，不能谎报失败 |

`unknown` 的 message 保留主机文本（有 `errmsg` 时）或传输层一行原因（无主机回复时）。

### 真机验收

```bash
npm run verify:write            # 默认只打印计划，不写（等价 --dry-run）
npm run verify:write -- --live  # 写一条会话评论 + 一条带行内评论的已发布评审，再读回
```

脚本从 `~/.cnb/token` 取 token，用真实 `HttpCnbApi`；先读 PR #1，按 `contents_url` 取完整路径（不用 basename
的 `filename`），从第一个 `add` 文件选 `src/a.txt`、右侧 1-2 行，**先打印完整计划**再决定是否写。`--live`
下分别调用 `provider.addComment` / `provider.submitReview`（`kind:'comment'`，`event:'comment'`），随后通过
API 读回会话评论、评审、行内评论并逐项断言。

最终一次 `--live` 输出（2026-12-12T07:20:22Z，最终代码）：

```
verify:write: plan for https://cnb.cool/alray-lab/dsh-lab/-/pulls/1
  head: b7fe22b261993a2c02c0529f496f9895c86ec246
  conversation comment: "verify:write 2026-12-12T07:20:22.142Z — conversation comment from the DSH cnb provider"
  review: kind=comment event=comment body="" (CNB rejects an empty review body; the provider sends a zero-width space, which renders blank)
  inline comment: path=src/a.txt side=R lines=1-2 body="verify:write 2026-12-12T07:20:22.142Z — inline review comment from the DSH cnb provider"
verify:write: reads alray-lab/dsh-lab#1 through https://api.cnb.cool; token from /var/home/alray/.cnb/token
write: conversation comment accepted
write: review accepted at https://cnb.cool/alray-lab/dsh-lab/-/pulls/1#review-2131650359026597888
PASS conversation comment visible: id=2131650357059465216
PASS review visible: id=2131650359026597888 state=commented url=https://cnb.cool/alray-lab/dsh-lab/-/pulls/1#review-2131650359026597888
PASS inline comment visible: id=2131650359026597888 path=src/a.txt lines=1-2 sides=right/right
verify:write OK
```

这就是"写入成功后读回一致"的真机证据。早前一次 `--live` 还记录了本票最有价值的负结果：`kind:'comment'`
按契约发 `body:""` 时 cnb 回 `400 {"errcode":2000088,"errmsg":"pull review body is mandatory"}`，直接证明了必须
做零宽空格的降级（该 400 已固化为 `test/fixtures/error-review-body-mandatory-400.json`）。PR #1 的 head 未被
本票改变，仍是 `b7fe22b261993a2c02c0529f496f9895c86ec246`；PR #1 上多了本票写入的会话评论/评审（sandbox PR 的
预期副作用）。

### 离线测试覆盖（`test/write.test.ts`，17 个）

- `addComment` 成功：只调用一次 `createConversationComment`，参数精确为 `('alray-lab/dsh-lab', 1, body)`，
  返回 `undefined`。
- `addComment` 403 → `unauthenticated` + 服务端原文，调用次数 1；400 → `failed` + `errmsg`；502 → `unknown`；
  网络超时（无 status）→ `unknown`；每次都断言调用次数保持 1（从不重试）。
- 无 token → `unauthenticated`，且 fake 记录 0 次调用（不访问主机）。
- head 不一致 → `{ok:false, code:'stale'}`，`submitReview` **0 次调用**，总共只有 1 次 `pull` 读。
- `kind:'comment'` 的请求体逐字段断言（含 `subject_type`、start/end、sides、`event:'comment'`），URL 断言为
  `https://cnb.cool/alray-lab/dsh-lab/-/pulls/1#review-<id>`。
- `kind:'review'` 的 approve / request-changes 两种 event 映射、body、多条行内评论（R 侧区间 + L 侧单行）逐
  字段断言；空 `comments` 时省略该字段；空 body 时发送 U+200B。
- 自审 403：approve 与 request-changes 两份录制都断言 `{ok:false, code:'failed',
  message:'forbidden to approve pull request created by your own NPC'}`，调用次数 1；400 空正文原文同样逐字保留。
- 503 → `unknown`，调用次数 1；head 读返回 401 → `failed`（`ForgeReviewResult` 无 `unauthenticated`），
  `submitReview` 0 次调用。
- `pull-1.json`（head 匹配）与真实录制响应；只有"评审状态/空 body 校验顺序"等单账号无法触发的分支用同形状
  合成对象。

### 与 SPEC / 票据的偏差（均为有意，代码注释逐条说明）

1. **`kind:'comment'` 的"空 body"改为 U+200B**：真机拒绝空串/缺失/纯空白（400 errcode 2000088），这是本票
   唯一无法照字面实现的契约点。零宽空格渲染为空白，保留"没有评审意见"的语义；若 cnb 以后接受空 body，
   `write.ts` 里 `reviewBodyOf` 就是唯一改动点。
2. **评审 URL 用 `PR URL#review-<id>`**：cnb 响应无网页 URL。可导航的是 PR 页面，fragment 是定位符。
3. **`submitReview` 的 401/403 报 `failed`**：`ForgeReviewResult` 没有 `unauthenticated`；服务端原文完整保留。
   `addComment` 的 403 按票据要求报 `unauthenticated`。
4. **head 校验与写之间有窗口**：`POST /reviews` 没有 expected-sha 参数，guard 只能"先读后写"；两次请求之间
   用户推送新提交时写仍会落到新 head。这是 cnb 的限制，已在 `actions.ts` 顶部注明，ticket 07 同样适用。
5. **会话评论读回只在真机脚本里**：provider 还没有 `readActivity`（ticket 11），离线层能断言的只有"发出去的
   body 逐字正确"；读回一致由 `verify:write` 通过 API 直接验证。
6. **PROBE / DOC-ONLY**：approve / request-changes 的成功路径（200）单账号不可达——PR #1 是本人的，自审 403。
   403 的处理用真机录制夹具锁定；200 路径只能靠 research §3.1 的文档形状与 fake 测试。`work_mode` 未发送
   （实测无效果）。
7. **`kind:'review'` 的空 body 行为是 DOC-ONLY**：approve/request-changes 先做权限校验再校验 body（实测自审
   403 先于 body 校验），所以"允许评审时空 body 是否 400"无法用单账号验证；实现与 `kind:'comment'` 一样用
   U+200B 兜底。
8. **本票未在 `verify:write` 里触发自审 403**（票据禁止在 PR #1 上 approve/request-changes）；另用一次
   `curl` 只读探测确认文案仍是
   `{"errcode":2003024,"errmsg":"forbidden to approve pull request created by your own NPC"}`（403，无写入）。

### 合并

`git merge feat/cnb-forge-provider --no-edit` → `已经是最新的。`（该分支仍停在 `6adbf51`，是本分支的祖先），
没有冲突需要按 union 解决，也没有产生合并提交。合并后重跑 `typecheck` / `test` / `build` / `verify:home`，
全部通过（158 tests）。

### 给 06 / 07 的风险

- **06（writeReview：reply / edit）**：一定要用 `src/actions.ts` 的 `guardHead`（不要自己再写一遍），并把
  `ForgeReviewWriteResult` 的 `unauthenticated` 缺失记在心里：401/403 → `failed` + 原服务器文本。
  `replyToReviewComment` 的 `review_id` 是根评审 id、`reply_to_comment_id` 是根评论 id（两者对首条评论恰好
  相同）；编辑他人评论的 403 无法用单账号实测（DOC-ONLY），必须保留 `errmsg`。
- **07（merge / changeState）**：`PUT /pulls/{n}/merge` 没有 expected-sha，必须复用 `guardHead(ref,
  request.headSha, …)`，拿到它返回的 `pull` 后直接发 merge；409（`the pull has been closed` /
  `the pull can not merge yet`）是确定失败 → `failed` 带原文；5xx/超时 → `unknown`（不要重试）。
  `merge_style` 与 `commit_title` 都是必填（实测），`fast_forward` 是 DOC-ONLY。`changeState` 的 close/reopen
  用同一个 `resolveWriteTarget` + `writeFailure(error,'failed')`。
- **所有后续写票据**：`verify:write` 已经在 PR #1 上留下多条评论/评审；head 未变，读回断言请用唯一 body 匹配，
  不要假设 PR #1 只有一个评论。
- **11（readActivity）**：会话评论读可直接复用 `CnbApi.conversationComments`；注意 PR #1 的评论数已被本票
  真机验收增加，录制夹具仍是录制时刻的快照。
