# 04: 评审线程读取

**What to build:** 面板显示一个合并请求的评审线程：根评论与其回复、所在文件与行号区间、左右侧、原始差异块、作者与时间，以及当前用户能否回复。无法支持的能力（标记已解决）必须表现为不可用，而不是给一个点了会报错的按钮。

**Blocked by:** 02

**Status:** done

- [x] 回复按父子关系归入根评论所在线程，顺序为时间升序
- [x] 已解决状态恒为未解决；评论所用提交与 head 不同时，当前位置为空（如实标为过期），相同时给出当前定位
- [x] 原始定位取自评论自身记录的提交与行号；差异块由接口返回的行数组重建为文本
- [x] 自己的合并请求只提供"评论"一项评审决定；他人的提供评论/通过/请求修改
- [x] 超过 `maxReviewThreads` 时标记截断
- [x] 离线层：PR #1 录制回放（含 pending 孤儿与已发布评审各自的评论）

## Resolution

实现提交：`47599c2 feat: implement review thread read`（本分支 `ticket/04-review`）。

**改动文件**

- `src/review.ts`（新）：`createReviewReader` / `readReview`。先 `pull()` 校验 head，再 `user()`、`reviews()`
  与逐 review `reviewComments()`，最后合成线程。
- `src/provider.ts`：装配 `readReview`；`writeReview` 按本票要求不实现（ticket 06）。
- `src/snapshot.ts`：导出 `isThreadRoot`，ticket 02 的计数与 04 的合成共用同一条"根评论 =
  `reply_to_comment_id` 空或 `0`"规则（快照测试保持全绿）。
- `test/review.test.ts`（新，16 个 provider 级测试）、`test/fixtures/review-comments-synthetic.json`（新）。
- `scripts/verify-review.mjs`（新）+ `package.json` 的 `verify:review`，真机只读验收，不进 `npm test`。

**线程合成规则（实现处均有注释）**

1. head 优先：`pull()` 得到 `head.sha` 与请求 `headSha` 不同即返回 `{code:'stale'}`，不读 reviews/评论，
   也不合成任何 anchor。比较为十六进制大小写不敏感，回显请求的 `headSha`。
2. 根 = `reply_to_comment_id` 为空、`""` 或 `"0"`；回复沿父链上溯到第一个根。父链离开已读集合（分页截断）
   或成环时，该回复**自成一个线程根**（id 即回复自身 id），不静默丢弃。评论 id 之间比较，绝不与 review id
   比较（CNB 的"review 首条评论 id = review id"只是巧合）。
3. 线程顺序 = 根评论的 host 顺序（review 按接口顺序、评论按接口顺序）；线程内评论按 `created_at` 升序，
   同刻保持原顺序。测试用"回复先于根返回"的合成夹具锁住这两点。
4. 线程字段取自根：`path`；`side` = `end_side` 优先、否则 `start_side`，`left→L`、`right→R`，两者皆空
   （CNB 的 file 评论）时为 `R`；`subject` = `subject_type:"file"` 为 `file`，其余（含 reply）为 `line`。
5. `original` = 根评论自己的 `commit_hash` + `start_line`/`end_line`；缺提交或缺可用行号时为 null。
   `current` 仅在 `commit_hash === headSha` 时给出，提交即 `headSha`；否则 null（outdated）。
   `file` 线程按契约给 `original:null, current:null`（见偏差 1）。
6. `diffHunk`：逐行取 `prefix`（非空则原样），空则按 `type` 补 `+`/`-`/空格，`\n` 连接；空数组/null → null。
7. 恒 `resolved:false`、`viewerCanResolve:false`（cnb 无 resolve）、`viewerCanDelete:false`、`pending:false`、
   `url:null`；`viewerCanReply:true`；`viewerCanEdit` 仅当评论作者 login 与 `user().username` 相同
   （大小写不敏感）。`author.avatarUrl` 空串 → null，`bot` = `is_npc`。
8. `pendingReview:null` 恒真：pending 评审不在 `GET /reviews` 里，单条读 404（research §0/§7），不凭探针
   日志里出现过一次就编造。`viewerCanReview:true`；`reviewEvents`：viewer 是 PR 作者 → `['comment']`
   （cnb 自审 403），否则三项。
9. 截断：与 ticket 02 共用 `maxReviewThreads` 条评论预算（读之前无法区分根/回复，线程数预算不能先于评论读
   施加）；review 页本身也以同一预算封顶。命中评论预算、review 数上限或任一页 `total>items` 都置
   `truncated:true`，已读线程保持完整。

**离线测试覆盖（16 个新测试，全部走 provider 公共成员）**

- PR #1 录制回放：1 条线程、根+回复、作者/时间/正文、`current==original==head:3-3`、
  `diffHunk="+alpha\n+beta\n+gamma"`、viewer=alray、`pendingReview:null`、`viewerCanReview:true`、
  自审 `reviewEvents=['comment']`、自己的评论 `viewerCanEdit:true`。
- 合成夹具：回复先于根返回仍归组并按时间排序；父不存在的回复自成一线程；left→L / right→R / file→file；
  head 提交给 current、旧提交 current:null 而 original 保留旧 sha；空 prefix 按 type 重建（含 context 前导空格、
  非空 prefix 原样）；他人评论 `viewerCanEdit:false`、`is_npc` 为 bot；他人 PR 的 `reviewEvents` 三项。
- 多条已发布 review 逐条读评论；review 页超过预算时截断且不再读后续 review。
- head 变化 → `stale`，且 `reviews`/`reviewComments`/`user` 均未被调用。
- 评论预算截断（3 根 + 预算 2）与恰好不截断（3 根 + 预算 3）。
- 评论页失败 → 透传 `rate-limited`；`writeReview` 仍未声明。

**真机验收 `npm run verify:review`**（PR #1，head `b7fe22b261993a2c02c0529f496f9895c86ec246`）。
首次运行（本票刚实现、PR 上只有录制的 1 条线程）输出如下；合入门禁期间的再次运行读到 4 条线程——同一沙箱
PR 被其他票的 `verify:write` 追加了 3 条行内评论（"probe: zero-width review body" 与两条
"verify:write … inline review comment"），脚本把新评论也正确合成成了独立线程，说明它不依赖录制条数：

```
headSha=b7fe22b261993a2c02c0529f496f9895c86ec246 viewer=alray viewerCanReview=true pendingReview=null truncated=false threads=1
reviewEvents=[comment]

thread 2131615522941120512
  path=src/a.txt side=R subject=line comments=2 resolved=false viewerCanReply=true viewerCanResolve=false
  original=b7fe22b:3-3 current=b7fe22b:3-3
  diffHunk="+alpha\n+beta\n+gamma"
  first=@alray: published inline
  viewerCanEdit: 2131615522941120512:true, 2131615775522107392:true
```

合入后复跑（live head 未变，线程数因其他票的真机写入变为 4）：

```
headSha=b7fe22b261993a2c02c0529f496f9895c86ec246 viewer=alray viewerCanReview=true pendingReview=null truncated=false threads=4
reviewEvents=[comment]

thread 2131615522941120512
  path=src/a.txt side=R subject=line comments=2 ...
  original=b7fe22b:3-3 current=b7fe22b:3-3
  diffHunk="+alpha\n+beta\n+gamma"
  first=@alray: published inline
thread 2131649652936491008
  path=src/a.txt side=R subject=line comments=1 ...
  original=b7fe22b:1-1 current=b7fe22b:1-1
  first=@alray: probe: zero-width review body
thread 2131649764127485952
  path=src/a.txt side=R subject=line comments=1 ...
  original=b7fe22b:1-2 current=b7fe22b:1-2
  first=@alray: verify:write ... — inline review comment from the DSH cnb provider
thread 2131650359026597888
  path=src/a.txt side=R subject=line comments=1 ...
  original=b7fe22b:1-2 current=b7fe22b:1-2
  first=@alray: verify:write ... — inline review comment from the DSH cnb provider
```

**门禁**：`npm run typecheck`、`npm test`（9 文件 / 157 测试）、`npm run build`、`npm run verify:home` 全绿。

**与 SPEC / 票面的偏差（均为有意）**

1. **file 线程的两个 anchor 都是 null**。票面字面"original 取自评论自身提交与行号"会让 file 评论得到
   `0:0`，但契约对 `ForgeReviewThread` 明写 `current`/`original` "null for a file thread"；按契约执行，
   测试锁住。
2. **孤儿回复自成一线程根**（票面允许的二选一），id 用回复自身 id，`subject` 为 line、两个 anchor 为 null
   ——CNB 给回复存的是 `0/0`，比编造 0:0 诚实。
3. **截断单位是评论条数，与 ticket 02 相同**；因为"根/回复"要读到评论才知道，纯粹按线程数限额无法在读前
   施加。默认 500 条评论；review 页也用同一数值封顶并在被切时置截断。
4. **`viewerCanReview:true` / `viewerCanReply:true` 在 `writeReview` 尚未实现时就为 true**，按本票指示；
   面板的 `writes` 对象由 review 数据构造（`ChangesTab.tsx`）而非由 provider 成员是否存在决定，所以 06
   落地前面板可能出现回复/待提交控件并在点击时得到注册表的"provider cannot write reviews"失败。最终集成
   顺序里 06 紧随其后，故保留 true 以匹配最终契约。
5. **`viewer` 为 null 时 `reviewEvents` 给三项**（无法判定作者）。cnb 对已认证账号总给 `username`，此为
   不可达兜底；代码注释写明。
6. **side 的优先级是 `end_side` → `start_side` → 默认 `R`**。CNB 的 file 评论两侧都为空，契约又要求
   `'L'|'R'`，只能选一侧；选 R 与"评论针对新内容"的通用语义一致。

**单账号观测不到的（如实记录）**

- PR #1 的作者就是 viewer（alray），所以真机只能看到 `reviewEvents=['comment']`。"他人 PR 给三项"由
  cnb 自审 403 的原文与作者比较推导，没有第二账号实测 200 路径。
- PR #1 的评审评论全部由 alray 写，真机 `viewerCanEdit` 只能看到 true；false 路径靠合成夹具。
- `approved` / `changes_requested` / `dismissed` 的 review state 未实测（自审 403，需第二账号）。
- pending 评审：探针日志曾出现过孤儿 pending review，但它现在不在 `GET /reviews` 中、单条读 404；因此
  `pendingReview` 恒 null 是按"不可发现"实现，而非未实现。
- PR #1 没有 file subject 线程；file 的 0/0 形状来自 research §3.1 的真机 round-trip，本票只用合成夹具锁
  映射。孤儿回复与非空 hunk prefix 同样只有合成覆盖（录制里 prefix 恒空）。
- 分页把父评论切掉从而产生孤儿回复，是构造出来的情形；真机 PR #1 评论太少，未触发。
- **pending 孤儿的评论无法回放**：探针曾用 `event:"pending"` 造出孤儿评审并证明"知道 id 时
  `GET /reviews/{id}/comments` 能读到"，但 `GET /reviews` 不列出它，仓库里也没有对应的评论 fixture。
  因此本票的离线覆盖是"已发布评审的评论被合成"+"reviews 列表不含 pending 时 `pendingReview` 仍为 null、
  且不会去读任何未列出的 review"，而不是回放 pending 评论本身。README/票面的这句按此理解。

**合并**

`git merge feat/cnb-forge-provider --no-edit` → `已经是最新的`（`feat/cnb-forge-provider` 仍停在
`6adbf51`，是本分支祖先），无冲突可按 union 解决。合并后重跑四道门禁，全绿。

**给 05–11 的风险**

- **05/06（会话评论与评审提交、回复/编辑）**：本票不声明 `writeReview`，`viewerCanReply:true` 与
  `viewerCanReview:true` 已经为 06 预留；06 实现 `writeReview` 时不要改 `readReview` 的权限字段，
  只需补成员。回复要用的 `thread.id` 就是根评论 id（孤儿线程则是回复自身 id），这与 05 提交评审时的
  `review_id`（根评论的 review id）不是一个东西：`replyToReviewComment(reviewId, replyToCommentId)` 的
  第一个参数是 review id，第二个才是本票的 thread id，不要混用。
- **06**：孤儿线程的 thread id 是回复 id，`reply_to_comment_id` 指向一个本票没读到的根；06 若直接拿它做
  回复目标，cnb 可能接受但线程在服务端仍挂在原根下。真机上分页截断才会出现，建议 06 对孤儿线程只读不写，
  或在回复前确认父评论仍存在。
- **05/06 的 stale**：注册表把 `readReview` 的 `stale` 变成立即重拉（research §8.5）；写路径也必须自己
  比对 head，不能依赖本票的校验。
- **所有写票**：`viewerCanDelete:false` 与 `resolved:false` 是恒值，06/07 不要因为实现写路径就把它们改成
  true；cnb 没有删除评论/解决线程的端点。
- **08/11**：本票按需调用 `user()` 一次（不依赖 readiness 缓存）；08 的 viewer 扇出与 11 的 activity 不要
  复用本票的线程计数预算，`maxReviewThreads` 只约束评审线程读取。
