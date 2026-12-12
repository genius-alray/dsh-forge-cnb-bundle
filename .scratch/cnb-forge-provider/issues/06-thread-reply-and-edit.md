# 06: 线程回复与编辑

**What to build:** 能在面板里回复某条评审线程，也能编辑自己写过的评审评论；cnb 没有的能力（标记已解决、删除评论、草稿评审）一律表现为不可用而不是失败。

**Blocked by:** 04, 05

**Status:** done

- [x] 回复写入后读回，且归属于目标线程
- [x] 编辑自己的评论后读回一致；编辑他人评论返回失败
- [x] 标记已解决/取消、删除评论、加入草稿评审、提交草稿、丢弃草稿一律返回"不支持"，且不发出任何请求
- [x] 真机层：在 PR #1 的既有线程上回复并读回；编辑自己的一条评论并读回

## Resolution

`writeReview` 落在 `src/threads.ts`，由 `src/provider.ts` 接线；复用 `actions.ts` 的 `guardHead` /
`writeFailure`，没有第三份 head 校验。

**线程 id → review id。** 契约的线程 id 是根评论 id，而 cnb 的两条写路由都要求 **review id**
（`POST /pulls/{n}/reviews/{reviewId}/replies`、`PATCH /pulls/{n}/reviews/{reviewId}/comments/{commentId}`）。
只有一条评审的首个评论恰好与该评审同 id，所以不能靠 id 形态推断。实现按
`GET /pulls/{n}/reviews` 的 host 顺序读取已发布评审，再逐个读取
`GET /pulls/{n}/reviews/{reviewId}/comments`，命中的评论所在页的 review id 就是归属评审；预算与
`readReview` 相同（`maxReviewThreads` 条评论），一次写入调用内缓存已读页，找不到即
`{ok:false, code:'failed'}` 并说明是"没有该评论"还是"预算截断"，不发出写请求。

**写入。** reply 发送 `{body, reply_to_comment_id: <根评论 id>}`，edit 发送 `{body}`；
每次调用最多写一次，绝不重试。`pending:true` 的 reply 是 `unsupported`（cnb 没有 pending 评审：
列表不可见、单条读取 404），并在任何请求之前返回。resolve/delete-comment/add-pending/
submit-pending/discard-pending 同样在任何请求之前返回 `unsupported`。

**失败分类。** 写路由明确拒绝 → `failed` 并保留服务端原文；401/403（`ForgeReviewWriteResult`
没有 `unauthenticated`）→ `failed` 并保留原文；5xx、408/504、无状态码的传输失败或不可解析的
2xx → `unknown`。解析评论归属的读失败发生在写之前，所以是 `failed`（消息保留原文），不是 `unknown`。

**DOC-ONLY。** 编辑他人评论的 403 只有 fake 覆盖，**没有**真机观察过：本仓库只有一个账号，
无法制造他人评论。真机只验证了"编辑自己的评论"这一条路径。`PATCH` 响应是降级的
（`review_state:""`、`diff_hunk:null`），实现不把它喂回线程合成，读回一律走 `readReview`。

**真机验收**（`npm run verify:threads -- --live`，2026-12-12，PR #1 head
`b7fe22b261993a2c02c0529f496f9895c86ec246`，登录账号 `alray`）：

- 回复线程 `2131615522941120512`，读回新评论 `2131656647072628736` 仍在同一线程内，线程评论数 2 → 3；
- 编辑自己的根评论 `2131615522941120512`，读回正文为
  `verify:threads 2026-12-12T07:45:19.235Z — edited review-comment body from the DSH cnb provider`；
- 脚本先打印计划、`--live` 才写，且不在 `npm test` 里。

测试：`test/threads.test.ts` 21 条，覆盖回复读回、编辑读回、own/other 的 `viewerCanEdit`、
六种 unsupported 零请求、pending reply 零请求、stale 零写、未知 id、预算截断、`unknown` 不重试、
`failed` 原文保留、缺 token / 401 / 404 的映射。合并 `feat/cnb-forge-provider` 后全套
19 个测试文件 335 条通过。

**合并。** 与 `feat/cnb-forge-provider` 的冲突仅在 `src/provider.ts` 的 import 行；按 union 同时保留
`threads.js` 与 `viewer.js` 的接线。合后 `npm run typecheck`、`npm test`、`npm run build`、
`npm run verify:home` 全部通过。
