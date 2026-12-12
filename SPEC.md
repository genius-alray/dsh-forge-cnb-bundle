# SPEC — CNB 合并请求 provider（dsh-forge-cnb-bundle）

状态：待实现（P1 起）
目标版本：DSH `0.3.0-alpha.1`
实测依据：[cnb-api-probe-log.md](../cnb-api-probe-log.md)（沙箱仓库 `alray-lab/dsh-lab`，PR #1）
能力对照：[cnb-forge-parity.md](../cnb-forge-parity.md)

---

## Problem Statement

你在 cnb.cool 上工作，但 DeepSeek Harness 的变更请求（change request）面板只认 GitHub 和 GitLab：这两个
provider 把 `ForgeProvider` 契约的 39 个成员实现完整，而 cnb 没有对应实现。结果是：

- 会话面板里看不到任何 cnb 仓库的合并请求，连"这个会话推的分支有没有开 PR"都无从判断；
- 评审必须切回浏览器：行内评论、回复、approve、合并都不在 DSH 里；
- 每次要在 DSH 里用 cnb，都得手动开浏览器对照，agent 也无法读取 PR 状态来辅助决策。

cnb 的公开 OpenAPI（203 path / 273 operation）比 CLI 强得多，但仍有 9 处能力缺口，且**其中 1 处会让面板首页
彻底空白**（没有跨仓库"我的 PR"列表端点）。因此这不是"照抄 GitHub 适配器"就能完成的工作：必须明确
哪些能力真实实现、哪些按契约省略、哪些只能近似，并且**不允许用编造的数据填充面板**。

## Solution

一个本地 bundle 包 `@local/dsh-forge-cnb-bundle`，把 cnb 的 REST OpenAPI 适配成 DSH 的
`ForgeProvider` 契约，向面板交付"cnb 真实支持的那一部分"，并对每个缺口给出显式、可解释的降级：

- 读：仓库/远端识别、身份与 readiness、合并请求批量快照、单 PR 状态、统一 diff、文件正文、提交、
  compare、merge base、状态检查、评审线程（由评审评论合成）。
- 写：会话评论、一次性提交评审（含行内评论，`comment`/`approve`/`request-changes`）、线程回复、
  编辑自己的评审评论、合并、关闭/重开、请求评审人。
- GUI：插件页内一个配置页（关注仓库列表、连接状态灯、重新检测），token 存进 DSH 的凭据库而不是配置文件；
  首次安装/启用时弹出激活卡，引导用户去配置。
- 明确不做：pending 评审、线程 resolve、viewed 标记、auto-merge、update branch、rerun checks、
  draft 切换、closing issues 关联、issues 本身。

## User Stories

1. 作为一个在 cnb.cool 上工作的开发者，我想让 DSH 识别仓库属于 cnb，以便打开会话就能用面板而不用配置任何东西。
2. 作为一个开发者，我想在会话面板看到当前分支对应的 open 合并请求，以便知道要不要新建一个。
3. 作为一个开发者，我想看到合并请求的标题、状态（open/closed/merged）、是否 WIP、作者、head/base 分支与 sha，以便在不切浏览器的情况下判断进度。
4. 作为一个开发者，我想看到每个合并请求的增删行数，以便快速评估改动规模。
5. 作为一个开发者，我想看到可合并性（mergeable / conflicting / unknown）与阻塞原因，以便知道现在能不能合。
6. 作为一个开发者，我想看到仓库允许的合并方式（merge / squash / rebase / fast-forward），以便在面板里选择正确的方式合并。
7. 作为一个开发者，我想看到 head 提交上的状态检查（名字、状态、链接），以便知道流水线是否通过。
8. 作为一个开发者，我想看到每条状态检查的汇总（none/pending/success/failure），以便一眼判断。
9. 作为一个评审者，我想读到合并请求的统一 diff（`a/`、`b/` 前缀），以便 DSH 能展示文件改动。
10. 作为一个评审者，我想看到文件级 patch 与增删行数，以便逐文件阅读。
11. 作为一个评审者，我想看到提交列表（sha、父提交、标题、作者、时间），以便理解改动的演进。
12. 作为一个评审者，我想读任意 commit 下的文件正文，以便在评论前确认上下文。
13. 作为一个评审者，我想看到评审线程（根评论 + 回复），以便知道讨论进行到哪一步。
14. 作为一个评审者，我想看到每条线程的文件路径、行号区间、侧（left/right）与原始 hunk，以便定位代码。
15. 作为一个评审者，我想在"这个线程是不是还没解决"这件事上得到诚实的答案——cnb 没有 resolve 能力时，我希望面板不显示"已解决"按钮，而不是显示一个点了会报错的按钮。
16. 作为一个评审者，我想看到评审人的评审状态（pending/approved/changes-requested/commented/dismissed），以便知道谁还没看。
17. 作为一个评审者，我想在面板里回复某条评审评论，以便不切浏览器就能讨论。
18. 作为一个评审者，我想编辑我自己写过的评审评论，以便修正措辞。
19. 作为一个评审者，我想提交一条评审决定（评论 / 通过 / 请求修改）并附带多条行内评论，以便一次完成一次完整评审。
20. 作为 PR 作者，我自己的 PR 上不希望看到"通过/请求修改"按钮，因为 cnb 会拒绝自审；我希望面板直接只给"评论"。
21. 作为一个开发者，我想在面板里合并合并请求，并且当 head 已经变了时得到明确拒绝，以便不会把"不是我看到的那个版本"合进去。
22. 作为一个开发者，我想关闭或重新打开合并请求，以便流程能走完。
23. 作为一个评审者，我想把某个人加为评审人，以便推进评审。
24. 作为一个用户，我想看到会话评论（conversation comments）以及它们的时间与作者，以便了解上下文。
25. 作为一个用户，我想在会话面板里看到"未登录/工具缺失/不可达"的明确状态，以便知道该做什么。
26. 作为一个用户，我想在未登录时看到可以直接复制的登录命令，以便一步解决。
27. 作为一个用户，我想在插件安装或启用后立刻被提示"去配置 CNB"，以便不必自己去翻插件页。
28. 作为一个用户，我想在 GUI 的配置页里维护"关注仓库"列表，以便面板首页能显示我的合并请求，而不用改 YAML。
29. 作为一个用户，我想在 GUI 里保存 token，并且它不会出现在配置文件里，以便不必把凭据交给版本控制。
30. 作为一个用户，我想在配置页看到每个关注仓库的连通状态，以便知道哪个 slug 写错了。
31. 作为一个用户，我想在没配置关注仓库时，面板给出"去配置"的解释而不是空白，以便知道下一步。
32. 作为一个用户，我想在 cnb 不支持某能力时，面板上不要出现该按钮，以便我不会点了才发现不行。
33. 作为一个 agent，我想通过契约读到合并请求状态与评审线程，以便在会话里给出有依据的建议，而不是靠猜。
34. 作为一个维护者，我想在 DSH 升级后只需改动一个薄适配层，以便升级成本可控。
35. 作为一个维护者，我想用录制回放的单测锁住 diff 拼装与线程合成，以便这两处"静默错"不会回归。
36. 作为一个维护者，我想让能力缺口在代码里是显式声明的（省略而不是抛错），以便契约的"omission declares"语义被遵守。

## Implementation Decisions

### 包形态与装配

- 单一包承担两个身份：既是 provider 插件（`.` 导出），也是 bundle（`package.json` 的 `dsh.bundle.patch`）。
  `cordis.patch.yml` 自插一个条目：`{ id: forge-cnb, name: '@local/dsh-forge-cnb-bundle' }`。
  这样 profile 里只有一行配置，安装/卸载由插件管理器整体负责，不会留下指向已删包的脏条目。
- 依赖精确锁定到本机 DSH 版本：peer `@deepseek-ai/cordis@4.2.0-alpha.4`，
  dependencies `@deepseek-ai/dsh-experimental-forge@0.3.0-alpha.1`、`@deepseek-ai/schemastery@3.20.0-alpha.4`；
  `dsh-settings` 为可选 peer。`engines.dsh: ^0.3.0-alpha.1`。
- 不依赖任何 CLI：cnb CLI 没有 `api` 透传（`cnb api` 打印根帮助并 exit 0），stdout 超过 100KB 会截断，
  这两点都会让 diff 与失败判定出错。

### 传输层（唯一外部接缝）

- 定义 `CnbApi` 端口，只暴露 provider 需要的高层方法（不要暴露通用 `request`）：读取仓库、批量取 PR、
  取单 PR、取文件列表、取 compare、取提交、取状态检查、取/写评论、取/写评审、写回复、合并、改状态、
  取成员权限、取当前用户、搜索用户。
- 实现为一个 REST 客户端：`Authorization: Bearer <token>`、`Accept: application/vnd.cnb.api+json`、
  基础地址来自配置（默认 `https://api.cnb.cool`）。
- token 解析顺序：`ctx.credentials` 中 GUI 保存的值 → 配置里 `tokenEnv` 命名的环境变量 → `~/.cnb/token`
  的 `access_token`。三者都缺失时 `readiness` 报 `unauthenticated` 并给出 `cnb login` 命令。
- 失败映射（`ForgeFailure`）：HTTP 401/403 → `unauthenticated`；404 → `not-found`；429 或响应含限流语义 →
  `rate-limited`；响应体过大/超时 → `too-large` / `unavailable`；`errcode` 无法归类 → `unavailable`。
  写路径的 403（例如评审自己的 PR）必须保留服务端原文，归入 `failed`。
- 分页：读 `x-cnb-page` / `x-cnb-total` 与 `page`/`page_size`（上限 100）；游标不前进时停止并置
  `truncated`，不允许死循环。

### 配置与热更新

- 配置字段：`hosts`（默认 `['cnb.cool']`）、`watchRepos`（默认 `[]`）、`apiEndpoint`、`tokenEnv`、
  `fetchTimeoutMs`（30000）、`snapshotBatchSize`（4）、`briefBatchSize`（8）、`maxReviewThreads`（500）、
  `maxFiles`（3000）。
- `hosts` 与 `watchRepos` 必须 `.volatile()`：否则既进不了 GUI 表单，改动还会导致整个插件 remount。
  插件监听 `loader/volatile-update`，用 `registration.replace()` 换掉运行中的 provider。
- 配置变更期间不允许出现"注册表里没有 provider"的空窗。

### 契约映射（决定：19 实现 / 11 近似 / 9 省略）

实现（逐字段直译）：`forge='cnb'`、`hosts`、`label='CNB'`、`changeRequestNoun='merge-request'`、
`repositoryFromRemote`、`changeRequestFromUrl`、`changeRequestUrl`、`readiness`、`fileText`、`fileUrl`、
`commits`、`compare`、`mergeBase`、`fetchChecks`、`addComment`、`submitReview`、`requestReviews`、
`snapshotBatchSize`、`briefBatchSize`。

近似（实现但必须如实降级）：
- `fetch`：批量走 `pull-in-batch`，但该端点不含增删行数与状态检查；增删行数按 `snapshotBatchSize=4`
  逐个补 `files` 求和（不接受"列表态填 0"），状态检查在需要时单独拉。
- `fetchBriefs`：用批量结果直接映射 brief 字段；`reviewDecision` 由评审人状态推断，`checksRollup` 缺失时
  以一次 `commit-statuses` 补齐；预算不足时省略 `fetchBriefs` 让注册表退回 `fetch`（契约允许）。
- `findByHead`：cnb 没有 head 过滤参数，只能翻 `state=open` 列表比对 `head.ref`，并排除默认分支。
- `merge`：`PUT /pulls/{n}/merge` 没有 expected-sha；先读一次 head 与用户确认的 `headSha` 比对，
  不一致返回 `stale`，一致才合并，读与写之间的窗口如实记入文档。
- `diff`：走 `git/compare/{base}...{head}`（`files[].path` 是完整路径，且一次给齐 merge base 与提交）；
  逐文件补丁只有裸 hunk，必须本地补 `diff --git`、`new/deleted file mode`、`rename from/to`、`---`/`+++` 头。
- `readDescription`：`body` + `labels` + `created_at` 直读；`images` 返回空映射（cnb 的私有图片地址需要
  会话鉴权，无法给出免鉴权地址），`imagesExpireAt` 为 null。
- `readActivity`：用会话评论 + 已发布评审 + 提交拼时间线；没有状态变更/重命名/force-push 事件。
- `readReview`：评审评论没有 thread 概念，按根评论（`reply_to_comment_id` 为空）+ 回复合成线程；
  `resolved` 恒 false；`diffHunk` 由 `{type,left_line_number,right_line_number,prefix,content}` 数组重建。
- `writeReview`：只支持 `reply`、`edit-comment`；`resolve`、`delete-comment`、`add-pending`、
  `submit-pending`、`discard-pending` 一律返回 `unsupported`。
- `changeState`：只给 `['close', 'reopen']`；`draft`/`ready` 在 cnb 上不可写（`is_wip` 只读）。
- `reviewerCandidates`：`autocomplete_source` 只返回 login 字符串，`name`/`avatarUrl` 为 null、
  `suggested` 恒 false。

省略（快照字段按契约缺省）：`viewer`/`listForViewer`/`countForViewer`（见下）、`markReady`、`setAutoMerge`、
`viewedFiles`、`setViewed`、`rerunChecks`、`updateBranch`。

### 字段映射细则（来自实测，不是猜）

- `head.ref`/`base.ref` 带 `refs/heads/` 前缀，必须剥掉才是分支名。
- `state` 三值（open/closed/merged）与契约枚举完全一致，直译；`draft` 取 `is_wip`。
- `mergeability`：`mergeable`→mergeable、`conflict`→conflicting、其余（checking/merging/merged/no-merge-base）→unknown。
- `blocked_on` 实测返回 `""` 与 `"unblocked"`，与文档枚举不符：只有非空且不属于
  {`unblocked`, `""`} 时才视为阻塞原因参与 `mergeReady` 判定。
- **`/pulls/{n}/files` 的 `filename` 只有 basename**，完整路径要从 `blob_url`/`contents_url` 取；
  因此文件的权威路径一律用 `compare.files[].path`，不要用 `files[].filename`。
- `additions`/`deletions` 不在 PR 对象上：由 `files` 求和；超预算时按协议降级而不是填 0。
- `reviewDecision` 由 `reviewers[].review_state` 聚合：任一 `changes_requested` → changes-requested；
  否则任一 `approved` → approved；否则有 `pending` → review-required；否则 none。
- `reviewEvents`：`author.username === viewer` 时只给 `['comment']`（cnb 对自审返回 403，
  文案是 "forbidden to approve pull request created by your own NPC"）；否则给全部三项。
- `checks`：`/pulls/{n}/commit-statuses` 返回对象、`/git/commit-statuses/{sha}` 返回数组，形状不同必须分别处理；
  `startedAt`/`completedAt`/`workflow`/`rerun` 在 cnb 上恒为 null。
- `unresolvedThreads`：等于合成线程总数（cnb 永不 resolve），`threadsTruncated` 如实反映分页。
- `closingIssues`：恒为 `[]`（不解析正文里的 `#n`，那会制造假关联）。
- `stateChanges`：读 `GET /{repo}` 的 `access` 与成员 access-level，Owner/Maintainer/Developer 给
  `['close','reopen']`，其余给 `[]`。

### viewer 列表（缺口补偿）

- cnb 没有 `/user/pulls`，所以 `viewer` 只在用户配置了 `watchRepos` 时才声明，且 `filters` 只含
  `authored` 与 `involved`（`review-requested` 无法跨仓库查询，必须从集合里去掉，界面就不会出现该标签）。
- 查询按 `watchRepos` 扇出：每个仓库 `GET /pulls?state=…&authors=me`（involved 用 `reviewers=me`），
  再按 `updated`/`newest`/`oldest` 排序截断；任一仓库失败不影响其他仓库，但失败要在结果里体现。
- 未配置 `watchRepos` 时不声明 `viewer`——面板宁可显示"未配置"也不要显示空列表。

### GUI

- 客户端半边（P5）：注册插件页的配置区（`plugins.row.config`）与一个 `settings.section` 页，内容为：
  关注仓库 textarea（换行分隔，保存时 trim/去重/校验 slug 形态）、连接状态灯、重新检测按钮、登录命令展示。
- 首次安装/启用提示：注册 `plugins.bundle.activation` 激活卡，文案引导到配置页；这是"刚装完"这一时刻
  唯一可用的机制（`welcome-notice` 对第三方关闭，也没有任何 toast/通知服务）。
- token：GUI 写入 `ctx.credentials`，配置里只保留环境变量名；绝不使用 `role('secret')`（它只在传输层脱敏，
  profile 的 patch YAML 仍是明文）。

### 分期

- P1 读：远端/URL 识别、token/`readiness`、`fetch`、`fetchChecks`、`diff`、`fileText`、`commits`、`compare`、`mergeBase`。
- P2 写：`addComment`、`submitReview`、`merge`（预读比对）、`changeState`(close/reopen)、`requestReviews`。
- P3 评审面板：`readReview`（线程合成）、`writeReview`（reply/edit）。
- P4 可选：`readActivity`、`readDescription`、`reviewerCandidates`、`findByHead`、伪 `viewer`（依赖 `watchRepos`）。
- P5 GUI：配置页 + 激活卡 + credentials 写入。

## Testing Decisions

**接缝（唯一）**：`CnbApi` 端口。所有外部行为测试都在 `ForgeProvider` 这一层进行——用一个由录制 JSON 驱动的
`CnbApi` 假实现装配 provider，断言契约输出。这样测试与 HTTP 细节解耦，且 provider 没有第二个可被单独测的接缝。
另加**一条**集成测试：把插件装进真实的 forge 注册表，断言注册元数据（`forge`/`hosts`/`label`/`changeRequestNoun`）
与 `registration.replace` 行为。

- 什么算好测试：只断言外部行为——快照字段、`ForgeFailure.code`、`ForgeReviewWriteResult`、合并/关闭的成功与
  `stale` 判定；不断言内部调用次数、顺序或私有函数。
- 纯逻辑（diff 头拼装、线程合成、`reviewDecision` 聚合、slug 解析）不单独开测试接缝，一律经由 provider 行为断言；
  若某条断言难以表达，则说明该逻辑放错了层。
- fixture 来源：沙箱 PR #1 的真实响应（`pull-in-batch`、`pulls/{n}`、`compare`、`reviews`、`reviews/{id}/comments`），
  保存为 `test/fixtures/*.json`，录制后不再手改。
- 必须覆盖的回归点：`filename` basename 陷阱（路径必须来自 compare）、裸 hunk 补头（add/modify/delete/rename）、
  `refs/heads/` 剥离、`blocked_on="unblocked"`、自审 `reviewEvents` 只留 comment、`pull-in-batch` 静默丢号
  （请求 1 与 99 只返回 1，缺失必须是 `not-found` 而不是错位）。
- 先例：DSH 自带 `dsh-agent-loop-testkit` 展示的 cordis 测试装配方式；GitLab provider 的 `pool.ts`/`position.ts`
  说明平台怪癖应当独立成模块并配单测，本规格用同一思路但把怪癖收进 `CnbApi` 与纯映射函数。

## Out of Scope

- Issues（创建/读取/评论）：forge 契约本就没有 issue 工具，本 spec 不新增。
- pending 评审：公开 API 无法发现（列表不含、单条 404）、无法追加、无法提交，实测已定性为不可用。
- 线程 resolve / delete comment：cnb 无对应字段与端点。
- viewed 标记、auto-merge、update branch、rerun checks、draft 切换：cnb 无写入能力。
- closing issues 关联、webhook、通知、GraphQL、SSH 克隆。
- 自建/企业版 cnb 实例：`hosts` 可配，但本 spec 只对 `cnb.cool` 验证。

## Further Notes

- 本仓库未配置 issue tracker（`/to-spec` 默认发布到 issue tracker，此处改为仓库内 `SPEC.md`）；
  若之后接入，`ready-for-agent` 标签应等价于"本 spec 已确认、可直接实现"。
- 沙箱仓库 `alray-lab/dsh-lab` 与 PR #1 保留作为联调夹具；PR #1 里有测试评论，P2 验证合并后可关闭。
- 待验证项（P2/P3）：`PUT /merge` 的返回与 head 变动行为、`PATCH /pulls/{n} {state}`、加/删评审人（需第二账号）、
  有 `.cnb.yml` 时 `commit-statuses` 的真实内容、重命名文件在 `compare.files[]` 的形状、`work_mode` 参数语义。
- 无第二账号 ⇒ approve/request-changes/reviewers 的 200 路径短期只能靠文档与失败路径测试，规格要求把这条风险
  写进代码注释，避免以后误以为"测过了"。
- cnb 的限流值官方未公开，因此 `snapshotBatchSize` 默认 4、并发受限，并在日志里记录被限流的仓库。
