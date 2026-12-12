# 02: 合并请求快照

**What to build:** 面板显示一个合并请求的完整现状：标题、状态、是否草稿、作者、head/base 分支与提交、增删行数、可合并性与阻塞原因、允许的合并方式、评审人及其结论、状态检查汇总，以及当前用户能做哪些状态变更。

**Blocked by:** 01

**Status:** done

- [x] 批量读不超过 `snapshotBatchSize`；批量端点静默丢弃不存在的编号时，缺失项解析为 `not-found` 而不是错位或整批失败
- [x] 分支名剥掉 `refs/heads/` 前缀；状态三值直译；草稿取 WIP 标记；可合并性按实测映射；`blocked_on` 的 `""`/`unblocked` 不视为阻塞
- [x] 增删行数由文件列表求和（沙箱 PR #1 应为 6/0）；**文件列表读取失败时整张快照按该失败码失败，不填 0**
- [x] 合并方式来自仓库合并设置（merge/squash/rebase 三项）；评审结论由评审人状态聚合；状态变更能力由仓库访问级别推导
- [x] 离线层：PR #1 录制回放覆盖上述全部字段与缺失编号场景
- [x] 真机层：PR #1 的快照与提交的期望快照逐字段一致

## Resolution

### 实现内容

- `src/snapshot.ts` — 本票的全部读与映射：
  - 按 **repository**（不是仅按 host）分组 refs，每个仓库调用一次 `pull-in-batch`；按 `number` 重新键入响应，
    缺失编号对那个 key 返回 `not-found`，不会错位，也不会整批失败。
  - 每张快照是 all-or-nothing：`pull`、`pullFiles`、`pullCommitStatuses`、`reviews`（以及线程计数的评论读）
    任一失败即该 key 返回该失败码，绝不填 0；同批其他 PR 不受影响。
  - 仓库级读（当前用户 `GET /{repo}/-/members/access-level` 的 `access_level`，与
    `GET /{repo}/-/settings/pull-request`）在同一次 fetch 中对每个仓库各读一次，用 Promise 共享；失败只降级
    它们供给的字段（`stateChanges`/`canRequestReviews` → 空/false，`mergeMethods` → `[]`），不使快照失败。
  - 字段映射按 research §6.1：`is_merged ? 'merged' : state`、剥 `refs/heads/`、`mergeable/conflict/else`、
    `blocked_on` 的 `""`/`unblocked` 不算阻塞、`mergeReady = open && !draft && mergeable && !blocked`、
    `additions/deletions` 由 files 求和、`author.username`、`reviewers`（`requested = pending`、`verdict`）、
    `reviewDecision` 聚合、`checks` 与 rollup（空 `statuses` ⇒ `none`）、`checksTruncated/canRerunChecks/
    reviewersTruncated` 全 false、`branchUpdates/closingIssues` 空、省略 `autoMerge`、`closedAt` 空串→null、
    `updatedAt` 取 batch item（单 PR 对象没有 `updated_at`）。
  - 线程计数：`reviews`（一页取 11 条）后对最多 10 条 review 逐个读 `reviewComments`；根评论的
    `reply_to_comment_id` 为空或 `"0"`；cnb 不会 resolve，故未解决数 = 根评论数。评论预算为
    `maxReviewThreads`；触及任一上限时 `threadsTruncated: true`，计数只作下界，绝不谎报 false。
  - 每个子请求都带调用方 `AbortSignal`；取消时整个 fetch 直接 reject，不返回半张快照。
  - `fetchBriefs`：仅批量读 + 每个存在的 PR 一次 `commit-statuses`（补 `checksRollup`），缺失编号仍为
    `not-found`；batch 不带 `is_merged` 且 `reviewers` 常为空，故 brief 的 `state`/`reviewDecision` 如实标注
    为 best-effort（快照才是权威）。
  - `fetchChecks`：对单个 ref 走与 `fetch` 完全相同的路径（含 batch 读以取 `updated_at`）。
- `src/provider.ts` — 用 `createSnapshotReader` 接上 `fetch`/`fetchBriefs`/`fetchChecks`，新增
  `maxReviewThreads` 依赖；即使调用方没给也声明 `snapshotBatchSize: 4`、`briefBatchSize: 8`（省略尺寸意味着
  注册表把整批塞进一次调用）。
- `src/index.ts` — 把 `maxReviewThreads` 传进 provider；`fetchTimeoutMs` 默认由 30 000 降到 **20 000**，
  严格小于 forge 注册表自带的 30 000 ms fetch deadline（research §8.11），让内层超时先触发。
- `scripts/verify-snapshot.mjs` + `package.json` 的 `verify:snapshot` — 真机验收：不启动 DSH home，从
  `~/.cnb/token` 取 token，经真实 `CnbApi` 读 `alray-lab/dsh-lab#1`，与
  `test/fixtures/expected-pr-1.json` 逐字段 diff；`--update` 可重录期望值。该脚本不在 `npm test` 中。
- `test/snapshot.test.ts` — 25 个 provider 层测试（fake `CnbApi` + 录制夹具；仅评审人 `review_state`、
  `blocked_on=code_conflict`、Reporter 权限、review 上限等真机单账号无法覆盖的分支用合成对象，形状照抄录制响应）。
- `test/fixtures/` — 保留并提交上一轮已复制的 8 份录制（`pull-1*`、`pull-in-batch-n-1-n-99`、
  `settings-pull-request`、`members-alray-access-level`），另加入 `members-access-level.json`（真机录制的对象
  形式）与由真机生成的 `expected-pr-1.json`。

### 一次 fetch 的请求预算

对 PR #1：

| 读 | 次数 |
|---|---|
| `pull-in-batch`（每仓库一次） | 1 |
| 仓库级 `members/access-level` + `settings/pull-request`（每仓库每次 fetch 各一次） | 2 |
| 每个返回的 PR：`pulls/{n}` + `/files` + `/commit-statuses` + `/reviews` | 4 |
| 线程计数：每个 review 的 `/reviews/{id}/comments`（PR #1 有 1 条 review） | 1 |
| **合计** | **8** |

一般式：`3 + 4N + Σ(review 评论读)`，其中每个 PR 至多 10 个 review，评论总预算 `maxReviewThreads`。
`fetchBriefs` 为 `1 + M`（M = 返回的 PR 数，每个一次 `commit-statuses`）；`fetchChecks` 对单个 ref 与 `fetch`
相同。

### 命令与证据

```bash
npm run typecheck   # clean
npm test            # 8 files, 141 tests passed（test/snapshot.test.ts 25）
npm run build       # clean
npm run verify:snapshot  # 35 fields, 35 equal, 0 different
```

`verify:snapshot` 尾部：

```
verify:snapshot: reading alray-lab/dsh-lab #1 from https://api.cnb.cool
  = additions: 6
  = author: "alray"
  = baseBranch: "main"
  = baseSha: "8656c54a3d6dd90fd77303b206054803e15a4a8c"
  = branchUpdates: []
  = canRequestReviews: true
  = canRerunChecks: false
  = checks: []
  = checksRollup: "none"
  = checksTruncated: false
  = closedAt: null
  = closingIssues: []
  = closingIssuesTruncated: false
  = deletions: 0
  = draft: false
  = headBranch: "feat/probe"
  = headSha: "b7fe22b261993a2c02c0529f496f9895c86ec246"
  = mergeMethods: ["merge","squash","rebase"]
  = mergeReady: true
  = mergeability: "mergeable"
  = ref.number: 1
  = ref.repository.forge: "cnb"
  = ref.repository.host: "cnb.cool"
  = ref.repository.name: "dsh-lab"
  = ref.repository.owner: "alray-lab"
  = reviewDecision: "none"
  = reviewers: []
  = reviewersTruncated: false
  = state: "open"
  = stateChanges: ["close"]
  = threadsTruncated: false
  = title: "feat: probe pending review"
  = unresolvedThreads: 1
  = updatedAt: "2026-12-12T05:02:47Z"
  = url: "https://cnb.cool/alray-lab/dsh-lab/-/pulls/1"

verify:snapshot: 35 fields, 35 equal, 0 different — snapshot matches the committed expectation
```

离线测试覆盖：PR #1 逐字段（含 additions 6 / deletions 0 / checksRollup none / state open / mergeability
mergeable / 分支剥前缀 / author / draft false）；请求 1+99 返回一张快照 + 以 99 为 key 的 `not-found`；
`pullFiles` 失败 → 快照带该失败码（`too-large`）而不是 0；`blocked_on` 的 `""`/`unblocked` 不阻塞、
`code_conflict` 阻塞；Reporter → `stateChanges=[]`、`canRequestReviews=false`；访问级别/合并设置读失败只降级
对应字段；`reviewDecision` 四种聚合及 `changes_requested > approved > pending` 优先级；merged/closed/draft
状态；评审人映射与作者排除；线程精确计数/评论预算下界/超过 10 条 review 的截断；brief 映射与缺失编号；
`fetchChecks` 与 `fetch` 完全一致；取消时 reject；无 token 时每个 key 都是 `unauthenticated` 且不访问主机。

### 与 SPEC 的偏差（均为有意、已在代码注释里说明）

1. **`stateChanges` 不是字面的 `['close','reopen']`**：契约说它是“用户**现在**能请求的状态变更”，故
   merged→[]、open→['close']、closed→['reopen']，再由 Owner/Master/Developer 门控。SPEC 的字面写法要求面板
   对一个 open PR 同时给出 close 和 reopen，二者不可能同时成立。
2. **权限门用 `GET /{repo}/-/members/access-level`**（当前登录用户的单一 `access_level`），而不是
   `GET /{repo}` 的 `access` 或成员数组；集合按实测定为 Owner/Master/Developer（SPEC 写的 Maintainer 在 cnb
   上叫 Master）。真机账号是 Owner，Reporter 分支无法用录制覆盖，测试用同形状合成对象。
3. **`canRequestReviews` 只由写权限门决定**（本票指示“same gate”）。一个已 merged 的 PR 仍可能得到 true；
   请求评审的实际可行性留给写路径票据在动作时判定。
4. **线程计数是受限的精确计数**：默认最坏 10 个 review + `maxReviewThreads` 条评论；触及上限时
   `threadsTruncated: true`，`unresolvedThreads` 是下界。PR #1 未截断（1 个根评论）。
5. **`baseSha` 总是输出**（research §8.6 建议输出，注册表会把它喂回 `diff`），虽然本票清单未逐字列出。
6. **`updatedAt` 回退链**：batch 的 `updated_at` → `last_acted_at` → `created_at`；契约要求 string，三者都缺时
   给 `""` 而不是编造时间。
7. **未知 check 状态映射为 `neutral`，未知 rollup 映射为 `none`**：cnb 的文档枚举之外不谎报成功或失败。
8. **评审人按 login 去重并排除作者**：契约写明“each once; the author is never listed”。
9. **仓库级读不做跨 fetch 的 TTL 缓存**：本票只承诺“每次 fetch 每仓库一次”，实现成同一个 fetch 内的 Promise
   共享；下一轮 poll 会重新读。若后续票据发现预算吃紧，可在这里加短 TTL。
10. **`fetchTimeoutMs` 默认 30 000 → 20 000**：注册表自己有 30 000 ms 的 deadline（research §8.11），
    内层必须更小，否则真实传输错误会被注册表的取消掩盖。
11. **brief 的 `state`/`reviewDecision` 是 best-effort**：`pull-in-batch` 不带 `is_merged`，且录制里
    `reviewers` 恒空；merged PR 在 brief 里会显示为 closed，评审结论需由快照补全。代码注释与测试都显式说明。

### 合并

`git merge feat/cnb-forge-provider --no-edit` → `已经是最新的`（该分支仍停在 `7134b42`，是本分支的祖先），
没有冲突需要按 union 解决。合并后重跑 `typecheck` / `test` / `build`，全部通过。

### 给 03–11 的风险

- **03（diff/files/commits）**：`diff`/`fileText`/`commits`/`compare` 仍是 stub。快照没有暴露文件列表，03 需要
  自己再读 `compare`；路径必须取 `compare.files[].path`，不能取 `/files` 的 basename。
- **04（评审线程）**：本票已经在 `src/snapshot.ts` 里定义了“根评论 = `reply_to_comment_id` 空或 `0`”和
  10 review 的计数上限；04 合成线程时应复用同一判定，避免两套规则。`reviews` 读失败当前会让整张快照失败，
  04 不要悄悄改成返回空线程。
- **05/06/07（写路径）**：`canRequestReviews` 只是权限门，动作时仍要处理 merged/closed；`stateChanges`
  已排除 merged；`markReady` 保持 `failed`（cnb 的 `is_wip` 只读）。07 的 `changeState` 应只接受快照给出的值。
- **08（viewer/成员）**：`members-alray-access-level.json`（数组形式）本票未使用但保留在夹具里；08 做成员级
  授权/评审人候选时可直接用。viewer 扇出需要自己的并发预算，本票的“按 repository 分组”可复用。
- **09（GUI/配置）**：`fetchTimeoutMs` 默认值已改成 20 000，配置页/表单要显示新默认；`maxReviewThreads`
  现在真正被使用，调小会直接让 `threadsTruncated` 变 true。
- **10（激活卡）**：无影响；readiness 路径未改。
- **11（描述/活动）**：本票没有读会话评论；`readActivity` 需要新的 `conversationComments` 读，勿与评审线程
  计数混用。`readDescription` 的 `images` 仍需空映射。
- **所有后续票据**：真机 PR #1 的 `baseSha` 已随 `main` 前进到 `8656c54`，而录制的 `pull-1.json` 仍写
  `0da1ecd`；夹具是录制时刻的真相，真机验收以 `expected-pr-1.json` 为准。单 PR 对象没有
  `created_at`/`updated_at`，任何时间字段都必须从 batch/list 取。
