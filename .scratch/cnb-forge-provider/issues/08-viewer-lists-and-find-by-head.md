# 08: Viewer 列表与 findByHead

**What to build:** 面板首页能列出"我创建的"与"我参与的"合并请求（范围限于用户配置的关注仓库），会话也能判断"当前分支是否已经有合并请求"。

**Blocked by:** 02

**Status:** done

- [x] 未配置关注仓库时不声明任何 viewer 列表，面板显示"去配置"而不是空列表
- [x] 配置后只提供"我创建的"与"我参与的"两个列表；"待我评审"因无法跨仓库查询而不出现在可选集合里
- [x] 按关注仓库扇出：单个仓库失败不影响其他仓库，但失败必须体现在结果里（见下方"失败隔离的取舍"：契约没有逐仓库字段，因此用模块级诊断 + 日志表达）
- [x] 排序（最近更新/最新/最旧）与截断如实反映，数量不超过 `maxViewerItems`
- [x] 按分支查找：命中沙箱 PR #1；默认分支上的分支不返回自身
- [x] 真机层：真实 `CnbApi` + `~/.cnb/token` 下，配好关注仓库的 provider 列表包含 PR #1（`verify:viewer`）；"隔离 home 内挂载"由 `verify:home` 覆盖，本票没有再往 home 探针里加 viewer 读——见偏差 6）

## Resolution

### 实现内容

- `src/viewer.ts` — 本票的全部 viewer/findByHead 逻辑：
  - **声明**：`createViewerReader` 只在 `watchRepos` 非空时返回 capability：`{hosts, filters: new Set(['authored','involved']), maxItems}`。
    `review-requested` 从不进入集合。没有关注仓库时 capability 为 `undefined`，`listForViewer`/`countForViewer` 也为
    `undefined`；provider 把三者当作一个整体展开（三缺一注册表会丢掉整个 source）。
  - **重算**：`createProvider` 每次构建都调用一次 `createViewerReader`，`src/index.ts` 的 `build()` 在注册和每次
    `loader/volatile-update` 替换时都传入 `watchRepos.get()`，所以 volatile 改动会连同替换后的 provider 一起生效/消失。
  - **校验**：host 不在 `hosts`、filter 不在集合 → `unsupported`（注册表本会先拒，provider 仍自守）；`limit` 非正整数或
    超过 `maxItems` → **抛出**（与 GitHub/GitLab 先例一致；静默截断会让面板误以为列表到头了），代码注释写明这一选择。
  - **登录**：每次读先取 token，再 `GET /user` 一次拿到 `username`，作为 `ForgeViewerList.viewer` 和 `authors`/`reviewers`
    参数；cnb 没有 `me`/`@me` 别名。`/user` 失败直接返回该失败。
  - **扇出**：`query.repository` 非空时只读该仓库；否则按配置顺序读每个 `watchRepos` 条目。`authored` → `authors=<login>`，
    `involved` → `reviewers=<login>`；`query.author` 非空时，`authored` 若指向别人直接返回空列表（不把 viewer 自己的列表
    改名交出去），`involved` 则同时带 `authors=<author>`（cnb 允许两个过滤参数并存，取交集；未真机验证，见偏差 5）。
  - **排序**：`updated` → `-updated_at`、`newest` → `-created_at`、`oldest` → `created_at`；跨仓库合并后再按同一时间
    客户端排序（并列时按 repo path、number 决定，保证确定性），最后截到 `limit`。
  - **状态**：`open` 直接问 cnb `state=open`；`merged` 与 `closed` 都问 `state=closed`（`?state=merged` 是 400），
    `merged` 只保留 `is_merged === true`，`closed` 反而排除 merged。`total` = 实际读到的仓库的 `x-cnb-total` 之和
    （缺 header 时退化为实际条数，是下界）。
  - **逐条映射**：`ref` 仓库取 item 的 `repo.path`（缺失时回退到所读 slug）；`state` 用查询态；`url` 用 `changeRequestUrl`；
    `author` 由 `author.username/avatar/is_npc` 组成 `ForgeCommentAuthor`（空 avatar → null）；`draft = is_wip`；
    `headSha = head.sha`；`checksRollup:'none'`（列表端点不带状态检查）；`reviewDecision` 在 item 带 `reviewers` 时按
    changes_requested > approved > pending 聚合、否则 `'none'`（best-effort，快照才是权威）；`viewerReview`/`viewerRequest`
    恒 null（列表页不携带）。
  - **失败隔离**：见下节。成功部分照常返回；`lastViewerFailure()` 保留最近一次部分失败的边界记录，
    `options.log`（默认 `console.warn`）逐条记录；全部仓库失败时把第一个失败原样返回，不设部分诊断。取消（signal 已
    abort）直接抛出，不算仓库失败。
  - **`countForViewer`**：同一个 host/登录路径，对每个关注仓库 × `authored`/`involved` 各读一次 `state=open`，只请求
    1 条（`pageSize:1, maxItems:1`）拿 `x-cnb-total` 求和，返回 `Map{authored, involved}`；失败隔离与 list 相同，
    每条失败按 (仓库, filter) 记录。
  - **`findByHead`**（`createHeadFinder`，provider 直接接线）：先读 `GET /{repo}/-/git/head` 排除默认分支；再扫
    `state=open`（**上限 3 页 / 300 条**，cnb 没有 head_ref 过滤），比对剥掉 `refs/heads/` 的 `head.ref`；head 仓库
    path 与请求仓库不同即视为 fork 跳过；返回全部命中（去重编号）。契约没有失败结果，所以无 token、host 不受支持、
    真实传输失败都**抛出**而不是伪装成"没有合并请求"。
- `src/provider.ts` — 新增 `watchRepos`/`maxViewerItems`/`log` 依赖；viewer 三成员整体展开；`findByHead` 改为
  `createHeadFinder(...)`，删掉 02 的 baseline 实现。
- `src/index.ts` — `build()` 把 `resolved.watchRepos.get()` 与 `resolved.maxViewerItems` 传给 provider。
- `scripts/verify-viewer.mjs` + `package.json` 的 `verify:viewer` — 真机验收脚本（不进 `npm test`）：不启动 DSH home，
  从 `~/.cnb/token` 取 token，配 `watchRepos: ['alray-lab/dsh-lab']`，断言 filters 恰好两个且无 `review-requested`，
  对 3 种 state × 3 种 order × 2 种 filter 全量列表并打印前 3 条，断言 open authored 列表含 PR #1；再断言
  `findByHead('feat/probe')` 命中 #1、`findByHead('main')` 为空。
- `test/viewer.test.ts` — 28 个 provider 层测试（fake `CnbApi` + 录制夹具 + 合成对象）。覆盖：无 watchRepos 三成员全无；
  有 watchRepos 恰好两个 filter；volatile 改动后重新构建会整组出现/消失；host/filter 拒绝与 limit 抛出；单仓库
  authored 的全字段映射与请求参数；involved 用 reviewers；别人作者的 authored 列表为空；三种排序及 `order_by`
  映射；merged 只留 merged、closed 排除 merged；多仓库合并/排序/截断/总数求和；同 (repo,number) 去重；命名仓库时只读
  一个仓库；单仓库失败时返回可达部分 + 日志 + `lastViewerFailure()`；全失败返回失败本身且无部分诊断；`/user` 失败；
  取消抛出；countForViewer 求和/部分失败/全失败/不服务 host；findByHead 命中 #1、默认分支不扫、传输失败抛出。
- `test/fixtures/` — 新增 `pulls-list-open-authors-alray.json`、`pulls-list-state-all.json`、
  `pulls-list-state-all-order_by-created_at.json`、`pulls-list-open-reviewers-alray-empty.json`、`git-head.json`（照抄
  research fixtures；`user.json`/`repository.json` 02 已在）。

### 失败隔离的取舍（诚实说明）

契约的 `ForgeViewerList` 只有 `{viewer, items, total}`，**没有逐仓库字段**，所以"失败必须体现在结果里"无法写进返回值
本身。本票的实现是：

1. 可达仓库的条目照常返回，失败仓库的 `total` **不**计入（不编造、不用 0 假装它没有数据）；
2. `options.log` 每个失败仓库一条日志（默认 `console.warn`），消息含 host、filter、仓库 slug、失败码与原因；
3. 模块级 `lastViewerFailure()` 保留最近一次部分读的边界记录
   `{host, at, failed: [{repository, filter, failure}]}`，供 09 的逐仓库状态/配置页浮出；
4. 全部仓库都失败时，把第一个失败原样返回（整次读就是失败），不留部分诊断；
5. 调用方取消时抛出，不把取消伪装成仓库失败。

已知局限（有意接受）：诊断是**模块级"最近一次"**，同一模块加载里的多个 provider 实例共享它；一次读之后的第二次
部分失败会覆盖它；它只覆盖"部分失败"，整次失败通过返回值表达。09 若需要稳定的逐仓库状态，应在每次列表读之后立即
读取并展示，或在下一次轮询里重新计算——本票不为此加缓存或持久化。

### 真机证据

```bash
npm run typecheck   # clean
npm test            # 9 files, 169 tests passed（test/viewer.test.ts 28）
npm run build       # clean
npm run verify:home # verify:home OK（隔离 home 内 cnb provider 仍正常挂载）
npm run verify:viewer
```

`verify:viewer` 尾部（2026-12-12 真机，`alray-lab/dsh-lab`）：

```
verify:viewer: viewer hosts=cnb.cool maxItems=50 filters=authored,involved
verify:viewer: open   updated authored viewer=alray items=1 total=1
    #1 open feat: probe pending review
verify:viewer: open   updated involved viewer=alray items=0 total=0
verify:viewer: open   newest  authored viewer=alray items=1 total=1
    #1 open feat: probe pending review
verify:viewer: open   oldest  authored viewer=alray items=1 total=1
    #1 open feat: probe pending review
verify:viewer: closed updated authored viewer=alray items=1 total=6
    #7 closed chore: conflict pair probe-cf-b (throwaway)
verify:viewer: closed newest  authored viewer=alray items=1 total=6
    #7 closed chore: conflict pair probe-cf-b (throwaway)
verify:viewer: closed oldest  authored viewer=alray items=1 total=6
    #7 closed chore: conflict pair probe-cf-b (throwaway)
verify:viewer: merged updated authored viewer=alray items=5 total=6
    #2 merged chore: ticket 07 fixture anchor
    #6 merged chore: conflict pair probe-cf-a (throwaway)
    #5 merged chore: closed-merge probe (throwaway)
verify:viewer: merged newest  authored viewer=alray items=5 total=6
    #6 merged chore: conflict pair probe-cf-a (throwaway)
    #5 merged chore: closed-merge probe (throwaway)
    #4 merged chore: conflict probe (throwaway)
verify:viewer: PR #1 appears in the open authored list
verify:viewer: findByHead(feat/probe) -> #1
verify:viewer: findByHead(main) -> nothing
verify:viewer: viewer lists and findByHead match the recorded truth
```

（中间省略的 involved 行都是 `items=0 total=0`，真机没有把 PR 评审请求派给 alray；`closed total=6` 与
`merged total=6` 同时出现，正是偏差 2 描述的 cnb 限制。）

### 与 SPEC/工单文字的偏差（均为有意）

1. **失败隔离不是结果字段**：契约没有逐仓库字段，用日志 + `lastViewerFailure()` 表达，见上节。没有任何"静默吞掉"：
   部分失败有日志与诊断，整次失败原样返回。
2. **`total` 不是该状态精确条数**：它按工单要求取"实际读到仓库的 `x-cnb-total` 之和"。cnb 的 `closed` 总数同时包含
   merged 与未 merged，所以 `merged`/`closed` 的 `total` 会大于该状态真正可见的条数（真机 merged items=5、total=6）。
   `open` 的 total 是精确的。契约允许 total 大于 items 数，注释写明这是上层过滤前的主机总数。
3. **merged/closed 是受限扫描**：cnb 不能按 merged 过滤，客户端过滤时每仓库最多扫 `limit × 10` 条（上限 500），
   所以当某个仓库的 merged/closed 分布很靠后时，返回可能少于 `limit`，即使主机还有更多匹配项。open 列表不受此限
   （服务端精确）。这是"如实反映截断"的代价，宁可少返回也不虚构。
4. **`involved` 只等于"评审人"**：cnb 只有 `reviewers` 过滤，没有 assignee/commenter/mention/涉及 过滤，所以本票不声称
   更广的列表；契约的 involved 定义（assignee/commenter/reviewer/mention）在 cnb 上只能覆盖 reviewer 部分。
5. **`query.author` 是 best-effort**：`authored` + 别的作者 → 空列表（不冒充为 viewer 的列表）；`involved` + 作者 →
   同时发 `reviewers=<viewer>&authors=<author>`。cnb 是否对两者取交集**未真机验证**（本票没有第二个账号），代码注释
   写明；面板正常路径 `author` 为 null，不受影响。
6. **真机层没有启动隔离 home**：派单明确要求 `verify:viewer` 用真实 `CnbApi` + token 直接验证列表与 findByHead，
   并保持不在 `npm test`；"隔离 home 内挂载"已由 `verify:home` 覆盖（本票新增依赖不改变挂载路径）。没有把 viewer 读
   塞进 home 探针，因为那会把网络与账号状态绑进 `verify:home` 的隔离承诺。
7. **每次列表读多一次 `GET /user`**：`ForgeViewerList.viewer` 非空、cnb 无 `me` 别名（research §8.7），本票不复用
   readiness 的 WeakMap 缓存（读时可能早于 readiness，缓存也只能省一次请求）；作为交换，单次读内只解析一次。
8. **`reviewDecision` 与 `checksRollup` 是列表态 best-effort**：列表页不总带 reviewers、从不带状态检查，所以只在
   item 带 reviewers 时聚合，否则 `none`；`checksRollup` 恒 `none`。快照读仍是权威，代码与测试都写明。
9. **`countForViewer` 只请求 1 条**：计数只需要 `x-cnb-total`，`pageSize:1, maxItems:1` 是同一查询的最小代价形态；
   过滤参数与列表完全一致。
10. **`findByHead` 的 3 页上限**：open PR 超过 300 条的仓库可能漏掉；契约没有截断字段可报，只能把上限写进代码注释
    与本文件。默认分支先读、fork 跳过、无 token/传输失败抛出，均按契约与工单。
11. **诊断记录只覆盖最近一次**：见"失败隔离的取舍"的已知局限；09 需要逐仓库状态时应即时消费。

### 合并

`git merge feat/cnb-forge-provider --no-edit` 时有 3 个文件冲突（feat 已前进到票 04 的合并，带进票 03/04/11），
按 union 解决：

- `package.json`：保留本票的 `verify:viewer`，同时保留 feat 的 `verify:activity`/`verify:diff`/`verify:review`。
- `src/index.ts`：`build()` 同时传 `watchRepos`/`maxViewerItems`（本票）与 `maxFiles`（票 03）。
- `src/provider.ts`：同时保留 `createViewerReader`/`createHeadFinder` 与 feat 的 `createDescriptionReader`
  （票 11）、`createDiffReader`（票 03）、`createReviewReader`（票 04）；`findByHead` 用本票的 `createHeadFinder`。
  票 03 已用 `diffs.diff`/`diffs.fileText` 等替换原来的 diff/fileText stub，合并后没有重复成员，只剩
  `markReady`/`merge`（票 07）的 honest stub。

合并后重跑全部门禁：`npm run typecheck` 干净；`npm test` **12 files, 219 tests passed**（本票 28 个 viewer 测试全绿）；
`npm run build` 干净；`npm run verify:home` `verify:home OK`；`npm run verify:viewer` 真机复查仍命中
`findByHead(feat/probe) -> #1`、`findByHead(main) -> nothing`、open authored 含 PR #1。

### 给 09/10 的风险

- **09（GUI 配置页/凭据）**：`viewer` 是否存在完全取决于 `watchRepos` 是否为空——配置页保存空列表时必须让 volatile
  更新触发替换，否则旧 provider 还会带着旧 viewer。`manual` 保存后请重读 `provider.viewer`，不要缓存首次结果。
  `lastViewerFailure()` 是逐仓库/逐 filter 的最近一次部分失败，配置页/状态灯可以据此显示"部分仓库不可读"；
  但它是模块级单例，展示前请先读一次列表再读它。
- **09**：`maxViewerItems` 已在 `apply` 校验为 1..100（一页 cnb）；GUI 若允许 0 或 >100 会直接抛错。`limit` 超过
  `maxItems` 时 provider **抛异常**而不是截断，配置页的 pageSize 控件不要超过该值。
- **10（激活卡）**：无影响；viewer 不参与 `readiness`，也没有新增启动期请求。
- **后续票据**：`src/provider.ts` 的 `findByHead` 基线实现已被 `createHeadFinder` 取代；若再有人想改 findByHead，
  改 `src/viewer.ts`，别再在 provider 里复制第二套默认分支/fork 规则。viewer 每次读都会解析 token 和 `/user`，
  若将来面板轮询发现请求过多，可在 `session()` 里加"同一 signal 内的短路"或 provider 级缓存，而不是改过滤语义。
