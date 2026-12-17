# dsh-forge-cnb-bundle

CNB（cnb.cool）的 DeepSeek Harness forge provider。它把 cnb 的 REST OpenAPI 适配成 DSH 的
`ForgeProvider` 契约，让会话面板能读取、评审并合并 cnb 上的合并请求。

- 真实机器验收脚本：见下文「验证脚本」

## 安装

需要 DSH ≥ `0.3.0-rc.3`（`engines.dsh: ^0.3.0-rc.3`）。

仓库只保存源码，`lib/` 由发布流程在打包时构建。普通用户请安装 GitHub Releases 里的 `.tgz` 附件：
它已经包含编译好的 Host 与浏览器半边，安装时不需要执行构建脚本，也就不需要 `allowBuilds` 授权。

### 在插件页里粘贴发布包地址（推荐，不用命令行）

1. 打开 **插件 → 添加插件**（对话框写明「支持 npm 包、Git 仓库和本地目录」）；
2. 在「包名或地址」里填最新发布包的下载地址（可在仓库的 Releases 页复制 `.tgz` 附件的地址），例如
   `https://github.com/genius-alray/dsh-forge-cnb-bundle/releases/download/v0.1.0/dsh-forge-cnb-bundle-0.1.0.tgz`，
   点「安装」；
3. 装好回到插件页启用这一行。首次启用会弹激活卡，点它去配置页填 token 与关注仓库（见下文「配置」）。

### 命令行

`dsh plugin` 把参数透传给 pnpm，发布包地址同样可装：

```sh
dsh plugin --profile web add https://github.com/genius-alray/dsh-forge-cnb-bundle/releases/download/v0.1.0/dsh-forge-cnb-bundle-0.1.0.tgz
```

发布包没有版本列表可做原地更新：升级时先在插件页卸载，再安装新版本的发布包地址。

### 从本地源码（开发）

```sh
git clone https://github.com/genius-alray/dsh-forge-cnb-bundle
cd dsh-forge-cnb-bundle
npm install     # 会跑 prepare，产出 lib/
```

然后在 **插件 → 添加插件** 里填这个目录的绝对路径。

不要用仓库地址（`github:genius-alray/dsh-forge-cnb-bundle`）给普通用户安装：Git 安装拿到的是源码，
pnpm 会拒绝执行 `prepare`，直到用户把该包加入 profile 的 `allowBuilds`。这是 pnpm 的安全限制，本仓库
不通过提交 `lib/` 绕过；需要免授权的安装方式时请使用 Release 附件。

### 发布新版本（维护者）

1. 修改 `package.json` 的 `version` 并提交；
2. 打标签并推送：`git tag vX.Y.Z && git push origin vX.Y.Z`；
3. `.github/workflows/release.yml` 会校验标签与 `package.json` 版本一致，运行 typecheck、测试与构建，
   把 `npm pack` 生成的 `.tgz` 作为该 Release 的附件上传。

## 状态

provider 已完整交付，不是分期骨架：

- **读**：仓库/远端识别、readiness、`fetch`/`fetchBriefs`/`fetchChecks`、统一 diff、文件正文、提交、
  `compare`、merge base、状态检查、描述、活动时间线、评审人候选、评审线程（由评审评论合成）、`findByHead`。
- **写**：会话评论、一次性提交评审（含行内评论，`comment`/`approve`/`request-changes`）、线程回复、
  编辑自己的评审评论、合并、关闭/重开、请求评审人。
- **GUI**：插件页内的配置页（关注仓库、连接状态灯、重新检测、token 写入凭据库）与首次启用后的激活卡。
- **列表**：只有配置了 `watchRepos` 时才声明 `viewer`/`listForViewer`/`countForViewer`，因为 cnb 没有跨仓库
  「我的 PR」端点。

`markReady` 是唯一永久不可用的成员：cnb 的 `is_wip` 只读，没有可写的 draft/ready 状态，因此它返回
`failed` 并说明原因，而不是假装成功。

## 能力对照

### 实现（逐字段直译）

`forge='cnb'`、`hosts`、`label='CNB'`、`changeRequestNoun='merge-request'`、`repositoryFromRemote`、
`changeRequestFromUrl`、`changeRequestUrl`、`readiness`、`fileText`、`fileUrl`、`commits`、`compare`、
`mergeBase`、`fetchChecks`、`addComment`、`submitReview`、`requestReviews`、`snapshotBatchSize`、
`briefBatchSize`。

### 近似（实现但如实降级）

| 成员 | 近似方式 |
| --- | --- |
| `fetch` | 批量走 `pull-in-batch`（该端点不含增删行数与状态检查）；增删行数按 `snapshotBatchSize` 逐个补 `files` 求和，状态检查单独拉。 |
| `fetchBriefs` | 批量结果直接映射 brief；`reviewDecision` 为尽力而为（批量项常不含 reviewers），快照才是权威读。 |
| `findByHead` | cnb 无 head 过滤参数，只翻 `state=open` 列表比对 `head.ref` 并排除默认分支；扫描上限 3 页。 |
| `merge` | `PUT /pulls/{n}/merge` 无 expected-sha：先读一次 head 与用户确认的 `headSha` 比对，不一致返回 `stale`，一致才合并（读→写窗口见「已知限制」）。 |
| `diff` | 走 `git/compare/{base}...{head}`；逐文件补丁只有裸 hunk，本地补 `diff --git`、`new/deleted file mode`、`rename/copy from/to`、`---`/`+++` 头。 |
| `readDescription` | `body` + `labels` + 创建时间直读；`images` 恒为空映射、`imagesExpireAt` 为 null（私有图片地址需会话鉴权，无法给出免鉴权地址）。 |
| `readActivity` | 由会话评论 + 已发布评审 + 提交拼时间线；cnb 不报状态变更/重命名/force-push 事件，不虚构。 |
| `readReview` | 评审评论没有 thread 概念，按根评论（`reply_to_comment_id` 为空/`0`）+ 回复合成；`resolved` 恒 false；`diffHunk` 由行数组重建。 |
| `writeReview` | 只支持 `reply`、`edit-comment`；`resolve`、`delete-comment`、pending 组一律 `unsupported` 且不发请求。 |
| `changeState` | 只接受 `close`/`reopen`；`ready`/`draft` 因 `is_wip` 只读而失败。 |
| `reviewerCandidates` | cnb 无用户搜索，返回仓库成员页的前 20 个匹配；`name`/`avatarUrl` 可能为 null，`suggested` 恒 false。 |
| `viewer` 列表 | 仅在配置 `watchRepos` 时声明；filters 只有 `authored`/`involved`（`review-requested` 无法跨仓库查询）。 |

### 省略（契约缺省，不抛错）

`setAutoMerge`、`viewedFiles`、`setViewed`、`rerunChecks`、`updateBranch`；未配置 `watchRepos` 时不声明
`viewer`/`listForViewer`/`countForViewer`。pending 评审、线程 resolve、draft 切换、closing issues 关联、
以及 issue 本身，都不在 provider 的范围内。

## 结构

- `src/api/` 是**唯一**传输接缝：`port.ts` 声明 `CnbApi`，`http.ts` 是 REST 实现，`types.ts` 是原始 JSON 形状，
  `failure.ts` 是 `CnbApiError` 与两套契约失败词汇的映射。provider 模块不直接碰 HTTP。
- `src/provider.ts` 组装 `ForgeProvider`；每个成员对象在各自模块里（`snapshot.ts`、`diff.ts`、`review.ts`、
  `write.ts`、`threads.ts`、`merge-state.ts`、`description.ts`、`viewer.ts`）。
- `src/support.ts` 是共享小件（`messageOf`、`rethrowIfAborted`、`isFailure`、`nonEmpty`、token→传输解析），
  `src/review-threads.ts` 是唯一的线程合成规则与有界评审评论遍历——`readReview` 渲染线程、快照数线程、
  `writeReview` 定位评论都走它，三个数字不会各自漂移。
- `src/index.ts` 注册 provider，并在 `hosts`/`watchRepos`（volatile）变化时用 `registration.replace` 原地替换，
  不留「注册表里没有 provider」的空窗；`src/client/` 是浏览器半边（配置页 + 激活卡 + `/forge-cnb` RPC）。

## 已知限制与接受的偏差

- **合并的读→写窗口**：cnb 的 merge 路由没有 expected-sha，provider 只能先读 head 再 PUT；两步之间的 push
  仍会被合入。这个窗口无法关闭，文档如实记录，代码不假装能关闭它。
- **U+200B 评审正文**（唯一无法字面实现的点）：契约的 `kind:'comment'` 没有评审摘要，但 cnb 拒绝空/
  纯空白正文（`400 errcode 2000088 "pull review body is mandatory"`，实测）。provider 发送一个零宽空格
  `U+200B`，评审页渲染为空白；`write.ts` 的注释保留这条实测依据。若 cnb 将来接受空正文，应改回 `''`。
- **面板空状态的「去配置」文案**（story 31）：面板的空状态文案是固定的，且不声明 `viewer` 的 provider 不会
  出现在任何宿主列表里，provider 无法自己产出这句话。接受的替代是：配置页（`settings.section`）与首次启用
  的激活卡承担解释职责。这是被证据支持的产品层偏差，不是 provider 缺口。
- **brief 的 `reviewDecision` 是尽力而为**：批量端点常不带 reviewers，此时 brief 报 `none`；`fetch` 的快照
  是权威读。契约允许这个近似。
- **快照的增删行数不填零**：任一文件缺 `additions`/`deletions` 时整个快照以 `unavailable` 失败并点名文件与
  字段，而不是静默少算；文件列表读取失败同样让快照失败。
- **`fileText` 的空文件是空字符串**：传输层返回 cnb 的条目类型，`blob` 即使内容为空也返回 `''`；只有非
  `blob`（目录等）才是 `not-found`。
- **两种状态检查形状**：`/pulls/{n}/commit-statuses`（对象，带宿主 rollup）先读，仅当宿主不提供该路由
  （404/405）时回退到 `/git/commit-statuses/{sha}`（数组，rollup 本地聚合）；限流/超时不会触发二次读取。
- **`unresolvedThreads` 可能是下界**：cnb 无 resolve 能力，线程数等于合成线程数；评论/评审页预算被截断时
  `threadsTruncated=true`，数字只保证「至少」。
- **`findByHead` 扫描有界**：最多 3 页 open 列表；更多 open PR 的仓库可能漏掉。契约没有截断字段，边界写在
  代码注释里。
- **部分 viewer 读失败会显式可见**：某个关注仓库不可读时，列表只含可读仓库，失败被记录在 provider 上并通过
  `/forge-cnb` 的 `status` 返回；设置页显示「部分关注仓库无法读取」，不把失败的仓库伪装成空列表。
- **token 解析顺序**：`ctx.credentials`（GUI 保存）→ `tokenEnv` 环境变量 → `~/.cnb/token` 的
  `access_token`；三者都缺失时 readiness 报 `unauthenticated` 并给出 `cnb login` 命令。GUI 只把 token 写进
  凭据库，配置文件里只有环境变量名。
- **写路径失败词汇**：401 是 `unauthenticated`；403 是能力拒绝（如自审），保留服务端原文归入 `failed`；
  5xx/超时/无状态是 `unknown`，调用方需先核对宿主再重试。所有写只尝试一次（无幂等键）。
- **权限**：`stateChanges`/`canRequestReviews` 由成员 access-level 决定（Owner/Master/Developer）；自审只给
  `comment`，因为 cnb 对自评/自请求修改返回 403；team reviewer 不受支持，整个请求被拒绝而不是静默丢弃。

## 验证脚本

脚本都在 `scripts/verify-*.mjs`，默认在 `npm test` 之外（需要网络与 `~/.cnb/token` 里的真实凭据）。
其中带写操作的两个默认 dry-run，只有 `--live` 才写入。真实机器脚本是本仓库的**保留资产**：每个交付切片
都要求一层真机验证，离线单测通过不算交付完成。

| 命令 | 证明什么 | 是否写入 |
| --- | --- | --- |
| `npm run verify:home` | 一次性 `DSH_HOME` 里跑通真实 dsh：profile 组合、真 loader/注册表里挂载 `forge-cnb`、provider 元数据与一份契约输出；并断言真实 `~/.dsh/profiles` 未被增删 profile、profile 的 `package.json`/`cordis.patch.yml` 未变（运行中的 GUI 写 session/cache 不算 harness 副作用）。 | 否 |
| `npm run verify:snapshot` | 真实读 PR #1 的 `fetch` 结果与 `test/fixtures/expected-pr-1.json` 逐字段比对；`--update` 重录期望值。 | 否 |
| `npm run verify:diff` | 把 `provider.diff` 的补丁在真实 `git` clone 上 `git apply`，比较写入树与 head 树哈希，并核对 `fileText` 与 clone 内容一致。 | 否 |
| `npm run verify:review` | 真实读 PR #1 的评审线程树（根/回复、锚点、`viewerCanEdit`、`truncated`）。 | 否 |
| `npm run verify:viewer` | 声明的 viewer capability 只有 authored/involved，九种 state×order 列表可读，`findByHead('feat/probe')` 命中 PR #1、默认分支不命中。 | 否 |
| `npm run verify:activity` | 真实读 `readDescription`/`readActivity`/`reviewerCandidates` 并打印。 | 否 |
| `npm run verify:write` | 默认打印将写入的评论/评审计划；`--live` 在 PR #1 写一条会话评论和一条行内评审并读回。 | dry-run 默认；`--live` 写入 PR #1 |
| `npm run verify:threads` | 默认打印回复/编辑计划；`--live` 在 PR #1 回复一个线程、编辑自己的一条评论并读回。 | dry-run 默认；`--live` 写入 PR #1 |
| `npm run verify:actions` | **一次性**脚本：stale 守卫、close、reopen、merge 的破坏性验收。它按设计合并保留 PR #2（PR #2 已合并），重跑需要新的 open PR；因此不作为可重复 gate。 | `--live` 必需 |

## 测试

`npm test` 是离线单元套件，全部经 `ForgeProvider` 这一层断言：用录制 JSON 驱动的 `CnbApi` 假实现
（`test/support/fake-cnb-api.ts`）装配 provider，断言快照字段、`ForgeFailure.code`、评审写结果、merge/
close 的成功与 `stale` 判定。`test/fixtures/` 是真实 cnb 响应，录制后不再手改。

**额外的测试接缝（有意保留的例外）**：测试只约定 `CnbApi` 一个接缝，但以下两处是有意保留的：

- `test/http.test.ts` 直接测传输层（分页游标、超时、大小守卫、真实 `Response` 解析）——这些是 `CnbApi` 之下
  的 Host 行为，没有第二个生产消费者能观察到；
- 写路径里 `api.calls*` / `assertNotCalled` 断言「没有发出写请求」——`stale` 守卫的唯一可证明方式就是证明
  写请求根本没发生。

其余断言只走 provider 外部行为，不测私有函数或调用顺序。

## 配置

`hosts`（默认 `['cnb.cool']`）、`watchRepos`（默认 `[]`，为空则不声明 viewer）、`apiEndpoint`、`tokenEnv`
（默认 `CNB_TOKEN`）、`fetchTimeoutMs`、`snapshotBatchSize`、`briefBatchSize`、`maxReviewThreads`、
`maxFiles`、`maxViewerItems`。`hosts` 与 `watchRepos` 是 `.volatile()`：既进 GUI 表单，改动也只触发热替换
而不是整个插件 remount。

字段映射以真机录制的请求/响应为准，它们保存在 `test/fixtures/`；对应关系见上文「能力对照」。
