# 11: 描述与活动流

**What to build:** 面板显示合并请求的描述、标签与活动流：会话评论、已发布的评审、被推入的提交，按时间顺序排列，并如实标出被截断的部分。

**Blocked by:** 02

**Status:** done

- [x] 描述正文、标签、创建时间正确；私有图片不生成免鉴权地址（图片映射为空）
- [x] 活动流由会话评论、已发布评审、提交拼装，时间升序，末尾为最新
- [x] cnb 不提供的状态变更类事件不伪造；截断标记如实
- [x] 真机层：PR #1 的描述、标签与活动项与网页一致

## Notes

- 新模块 `src/description.ts`，在 `src/provider.ts` 的 WIRING 处接入
  `readDescription` / `readActivity` / `reviewerCandidates`；`src/api/` 未改动。
- 描述：`body` 原样返回 Markdown 源码（不转义、不渲染）；`labels` 取单 PR 对象里的
  `name`/`color`，`color` 仅在为不带 `#` 的六位十六进制时保留，否则 null；空名字的标签跳过。
  CNB 在 PR 对象内联返回标签、没有总数信号，故 `labelsTruncated` 恒为 false。
  `images` 恒为空映射、`imagesExpireAt` 恒为 null：cnb 私有图片地址需要网页会话，provider
  不凭空生成免鉴权地址（SPEC 明确决定）。
- 创建时间：单 PR 对象没有 `created_at`/`updated_at`，用 `pull-in-batch` 的同号条目补
  `createdAt`；批量端点静默丢弃找不到的编号，因此拿不到创建时间时返回 `unavailable`，
  不编造时间（测试用 `pull-2.json` + 只含 #1 的批量记录覆盖）。
- 活动流：会话评论 + 已发布评审 + PR 提交三个来源合并，按各自上报时间的瞬时值升序排序；
  评审 `created_at` 缺失时回退 `updated_at`；状态映射
  `approved/changes_requested/commented/dismissed`，未知状态不生成条目（不误标 verdict）。
  评审的 `comments` 只在宿主上报 `comment_count` 时使用，否则 0（cnb 已记录响应都没有该字段，
  不为它额外花评审评论读）。提交取 `commit.author.date`（缺失回退 committer date）与
  message 首行，作者账户缺失时 `actor:null`。只产生 `comment`/`review`/`commit` 三种 kind：
  cnb 不报状态变更/重命名/force-push，一律不伪造。`viewerCanComment:true`。
- 活动截断：上界 `MAX_ACTIVITY_ITEMS = 100`（cnb 单页上限）。先读每个来源第一页；来源溢出时
  按 `x-cnb-total` 从末页回读并与首页合并（无论宿主用哪种顺序，最新的 100 条都不会被隐藏），
  排序后从旧到新切掉、置 `truncated:true`。该端点无显式排序参数，模块注释记录了"列表为旧→新"
  的实测假设。
- 评审人候选：cnb 没有用户搜索。读 `/{repo}/-/members` 一页（100 个），在 `username`/`nickname`
  上做大小写不敏感包含匹配，映射 `{login, name: nickname|null, avatarUrl: avatar|null,
  suggested:false}`，取前 `MAX_REVIEWER_CANDIDATES = 20`。空查询返回首批成员。未向宿主传
  `search=`：其匹配语义没有实测记录，客户端过滤才能保证不丢候选；成员页之外的人不会出现，
  也绝不编造候选。
- 真机验收：新增 `npm run verify:activity`（`scripts/verify-activity.mjs`，真实 `CnbApi`，
  token 来自 `~/.cnb/token`，不启动 DSH home，不在 `npm test` 内）。2026-12-12 实跑 PR #1：
  描述首行 `Sandbox PR for API probing.`、无标签、`createdAt 2026-12-12T05:01:40Z`、
  images 0；活动 7 项（提交/评审/评论按时间升序，含后续 ticket 真机验收写入的评论与评审）、
  `truncated=false`；候选查询 `alray` 返回 1 人（`suggested=false`）。
- 真机结论与录制 fixture 的字段一致；"与网页一致"按同一 PR 的 API/录制数据核对，未做浏览器
  逐像素比对（网页需要登录会话，本 ticket 不引入浏览器依赖）。
- 测试：新增 `test/description.test.ts` 10 个用例；全仓 `npm test` 151 个用例通过。
  新增录制 fixture `pull-1-comments.json`/`pull-1-commits.json`/`members.json`/`pull-2.json`/
  `pull-in-batch-n-1-n-3-n-99.json`；复用既有的 `pull-1.json`/`pull-1-reviews.json`/
  `pull-in-batch-n-1-n-99.json`。

## Resolution

实现、测试与真机验收均完成。`npm run typecheck`、`npm test`（151 passed）、`npm run build`、
`npm run verify:home`、`npm run verify:activity` 全绿。合并 `feat/cnb-forge-provider` 时若出现
冲突，按并集处理并重跑以上门禁。
