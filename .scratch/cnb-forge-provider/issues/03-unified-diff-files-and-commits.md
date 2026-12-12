# 03: 统一 diff、文件与提交

**What to build:** 面板能把合并请求的改动当作一段标准补丁来读：文件路径正确、每文件带增删行数与状态（新增/修改/删除/重命名/复制）、补丁是带 `a/`、`b/` 前缀的统一 diff；同时能给任意提交的文件正文、列出提交、算出合并基点。

**Blocked by:** 02

**Status:** done

- [x] 文件路径取自比较端点而不是文件列表端点（后者的文件名只有 basename），嵌套目录不丢层级
- [x] 裸 hunk 被补上统一 diff 头：新增/删除/重命名/复制各有正确头，含二进制与空补丁
- [x] 强校验：把拼出的补丁应用到 base 的检出上，结果树哈希必须等于 head 的树哈希（沙箱 PR #1）
- [x] 文件正文按接口编码解码后与仓库内容一致；提交列表含父提交；合并基点来自比较端点
- [x] 超过 `maxFiles` 时按 `too-large` 失败，不静默截断

## Resolution

### 实现内容

- `src/diff.ts` — 本票的全部读与补丁拼装：
  - **路径只来自 `compare.files[]`**：`path` 是完整路径（测试用 `src/a.txt`、`docs/GUIDE.md` 断言嵌套目录
    不丢层级）；重命名/复制的旧侧是 `previous_filename`（也是完整路径）。`/pulls/{n}/files` 完全没被使用——
    它的 `filename` 只有 basename，且在 rename 上是**旧** basename。
  - **补丁头按状态拼装**（裸 hunk 逐字节保留，只在前面补头）：
    - add：`diff --git a/<path> b/<path>` + `new file mode 100644` + `--- /dev/null` + `+++ b/<path>` + hunk
    - delete：`deleted file mode 100644` + `--- a/<path>` + `+++ /dev/null` + hunk（`mode:"0"` 归一成 100644）
    - modify：`--- a/<path>` + `+++ b/<path>` + hunk
    - rename：`rename from <old>` + `rename to <new>`；纯重命名（hunk 为空）**只有这两行，没有 `---`/`+++`**
    - copy：`copy from <old>` + `copy to <new>`；纯复制同样只有头
    - 二进制：`add`/`delete`/`modify` 且 hunk 为空 → 用 Git 的标记行代替正文
      （`Binary files /dev/null and b/<path> differ` / `a/<path> and /dev/null differ` / `a/<path> and b/<path> differ`）
    - `files:[]` → 空字符串
  - 顺序沿用 CNB 的顺序（录制里已按路径升序），不重排；文件数 > `maxFiles` 时**先**返回 `too-large`，一段都
    不拼（`compare` 走同一条路径，同样失败）。
  - `diff(ref, headSha, signal, base?)`：先一次 `pull()` 确认当前 head；不等于 `headSha` 即 `stale`（带旧/新
    sha）。随后 `compare(base ?? pull.base.sha ... headSha)`，再校验响应 `head_commit.sha` 等于 `headSha`，
    否则同样 `stale`。注册表传 `base` 时优先用它（research §8.8：head 未确认前就可能到达，但本实现仍先确认
    head，只把 `base` 用于比较起点——SPEC 允许的“最简正确”做法）。
  - `compare(ref, base, head, signal)`：同一套拼装；响应指名 head 且不等于 `head` 时 `stale`。
  - `mergeBase(ref, base, head, signal)`：只认 `merge_base_commit.sha`（没有专门的 merge-base 端点，
    `base_commit` 只是回显入参，录制 `git-compare-sha...sha.json` 里两者不同：`df95859e` vs `0da1ecd2`）；
    缺失时 `unavailable`。
  - `fileText(ref, commit, path, signal)`：走 `contents`（传输层已 base64 解码，`http.test.ts` 有解码测试）；
    空正文不返回半串，而是 `not-found`，消息点明“目录或空文件”——cnb 的目录响应没有 content，空文件也是空。
  - `commits(ref, signal)`：`pull()` 取 PR 的 `headSha`（不是列表里最新那条），`pullCommits` **读完全部分页**
    （契约承诺截断时列的是“最旧的”，而 cnb 是新到旧，只读第一页会给出最新的）；按相邻 parent 链判定方向后
    转为最旧优先（单提交/无法判定时保持 CNB 原序，不冒险反转）。每条映射 `sha`、首父（根提交 null）、
    `commit.message` 首行、`commit.author.name`（回退 `author.username`）、`commit.author.date`
    （保留录制里的 `+08:00` 偏移）。`truncated = page.truncated || (total !== null && total > items.length)`。
- `src/provider.ts` — 用 `createDiffReader` 接上 `diff`/`compare`/`mergeBase`/`fileText`/`commits`（`commits`
  与 `compare` 同时声明，注册表把两者一起门控）；新增 `maxFiles` 依赖（默认 3 000）；移除 03 的空 stub 与
  仅为它存在的 `notYet()`。
- `src/index.ts` — 把已存在的 `maxFiles` 配置传进 provider。
- `scripts/verify-diff.mjs` + `package.json` 的 `verify:diff` — 真机验收：读 PR #1 的 head/base，取
  `mergeBase`，取 `provider.diff` 的补丁；用 `~/.cnb/token` 的 token 克隆 `https://cnb.cool/alray-lab/dsh-lab`，
  checkout 到 merge base，`git apply --index` 补丁，再比较 `git write-tree` 与 `git rev-parse <head>^{tree}`；
  另外把真实文件的 `fileText` 与该 commit 在克隆里的内容逐字节比较。token 通过
  `GIT_CONFIG_KEY_0=http.extraHeader` 环境配置注入，不进 argv、不进 URL、不打印；临时克隆在 `finally` 删除。
  脚本不在 `npm test` 里。
- `test/diff.test.ts` — 24 个 provider 层测试（`FakeCnbApi` + 录制夹具）。覆盖：add/modify/delete/rename/
  copy 头、纯重命名无 hunk、二进制 add/delete/modify、`files:[]` 空补丁、嵌套路径、`stale`（pull 的 head 变了 /
  compare 指名的 head 不符）、`base` 入参优先、`too-large`（`maxFiles:2`，3 个文件）、compare 的同套拼装与
  `stale`/`too-large`、mergeBase 取 `merge_base_commit` 且不回显 `base_commit`、fileText 与录制 README 文本一致
  及空正文失败、fileUrl 与录制 `blob_url` 一致、commits 的父提交/标题/作者/时间偏移/最旧优先/截断/根提交无父。
- `test/fixtures/` — 新增 7 份录制（照抄 `research/fixtures`，未手改）：
  `git-compare-main...feat-probe.json`、`git-compare-delete-rename-add.json`、
  `git-compare-main...feat-probe-writes-rename-binary.json`、
  `git-compare-rename-with-edit-becomes-add-delete.json`、`git-compare-sha...sha.json`、`pull-1-commits.json`、
  `git-contents-README.md.json`。

### 命令与证据

```bash
npm run typecheck   # clean
npm test            # 9 files, 165 tests passed（test/diff.test.ts 24）
npm run build       # clean
npm run verify:home # OK（cnb provider 注册、profile 未被写入）
npm run verify:diff # OK
```

`verify:diff` 尾部（真机 PR #1）：

```
verify:diff: reading alray-lab/dsh-lab #1 from https://api.cnb.cool
verify:diff: head b7fe22b261993a2c02c0529f496f9895c86ec246 base 2048aab92a271e724c6307b1f2a720074fac6aec
verify:diff: merge base 0da1ecd21f27cda93a53c725ae4133d1d2300745; patch 241 bytes over 2 file(s)
verify:diff: clone at merge-base tree 0da1ecd21f27cda93a53c725ae4133d1d2300745
verify:diff: written tree  162ba2b1303ed85a73b2316a9c31d3aa27ff3cb4
verify:diff: head tree     162ba2b1303ed85a73b2316a9c31d3aa27ff3cb4
verify:diff: fileText src/a.txt 23 chars, clone 23 chars

verify:diff: OK — patch applies cleanly and reproduces the head tree
  merge base      0da1ecd21f27cda93a53c725ae4133d1d2300745
  head            b7fe22b261993a2c02c0529f496f9895c86ec246
  written tree    162ba2b1303ed85a73b2316a9c31d3aa27ff3cb4
  head tree       162ba2b1303ed85a73b2316a9c31d3aa27ff3cb4
  files in patch  2
```

注意 `base` 是 PR 现在的 `base.sha`（`2048aab9`，`main` 已前进），而 compare 给出的 merge base 仍是
`0da1ecd2`：三点的语义在真机再次确认，`mergeBase` 不是 `base_commit`。

另用一次性本地仓库单独验证了**纯重命名 + 删除 + 新增**的合成补丁（`git apply --index` 退出 0，写入树与 head 树
同为 `428ceb4dc05986245fd37abb51472e3f45af5ca0`），因为沙箱 PR #1 只含新增文件。

### 与 SPEC / 工单的偏差（均为有意，代码注释里有说明）

1. **`modify`、`copy`、二进制删除/修改、`files:[]` 用合成对象测试**：`research/fixtures` 只录到
   add/delete/rename/二进制新增，没有这些形状的录制；测试里按 research §5/§6.4 的字段形状构造，并注明不是录制，
   没有伪造“录制夹具”。
2. **二进制的判定只能是“状态不是 rename/copy 且 hunk 为空”**：cnb 不给 `Binary files` 标记，也不给内容；因此
   一个**空文本文件**的新增/删除会同样被标成二进制。这是 cnb 响应里的信息缺失，无法在 provider 侧区分。
3. **二进制的补丁只能读、不能 `git apply`**：标记行没有内容（cnb 从不下发），`git apply` 会拒绝这类段。沙箱
   PR #1 无二进制文件，故真机树哈希校验不受影响；若后续票据要“把补丁应用回去”，二进制段必须先降级为
   “不可应用”，不能假装成功。
4. **纯重命名/复制不写 `similarity index`**：cnb 不给相似度，写了就是编造；Git 的 `git apply --index` 不需要它
   （上面的本地验证已证明重命名段可应用）。
5. **`commits` 读全部分页而不是一页**：契约说截断时列的是最旧的提交，而 cnb 是最新优先；只读一页会把最新的
   100 条当成“最旧的”交出去。代价是超大 PR 要读多页（每页 100），换来 `truncated` 语义诚实。
6. **`commits` 的顺序由 parent 链判定**：cnb 的 `/pulls/{n}/commits` 录制里只有一条，无法直接证明顺序；用相邻
   parent 关系判方向，判不出来就保持原序（不猜）。
7. **`fileText` 的空正文是 `not-found`**：契约没有“空正文”这个失败码；目录与空文件在 cnb 上都是空字符串，
   选 `not-found`（“这里没有可读的文件正文”），消息里明说两种可能，绝不返回 `""` 冒充空文件。
8. **`compare` 的 head 校验只“指名时才校验”**：响应没有 `head_commit` 时不能凭空判 stale，此时按补丁内容返回。
9. **`diff` 不信任 `base` 的“乐观预读”**：§8.8 允许先读 `base` 再确认 head，本实现仍先 `pull()` 确认（多一次
   读，换来“不对旧 head 拼补丁”的强保证），`base` 只作为 compare 的起点。

### 合并

`git merge feat/cnb-forge-provider --no-edit` 的结果见提交历史；冲突按 union 解决（本票只新增
`src/diff.ts`/`scripts/verify-diff.mjs`/`test/diff.test.ts`/夹具，并改 `src/provider.ts`、`src/index.ts`、
`package.json`、`test/registration.test.ts` 中 03 的 stub 断言）。

### 给 04–11 的风险

- **04（评审线程）**：`readReview` 仍未实现；`diffHunk` 重建可参考本票“hunk 逐字节保留”的做法，但线程的
  `diffHunk` 来自评论对象的数组，不要与补丁拼装混用。`diff` 的 `stale` 语义（head 变了）与评审读一致，
  04 应复用同一“先确认 head”的节奏。
- **05/06（写与回复）**：`fileText` 现在可用于评论前确认上下文；注意空文件/目录会得到 `not-found` 而不是 `""`。
- **07（合并/状态）**：`merge` 的预读比对可复用 `diff` 的 head 确认方式；`markReady` 仍为 `failed`。
- **08（viewer/成员）**：无影响；`maxFiles` 已真正生效，viewer 的预算需要自己的上限。
- **09/10（GUI/配置）**：`maxFiles`（默认 3 000）现在真的会被使用——调小会让大 PR 的 diff 直接 `too-large`；
  配置页若显示默认值请用 3 000。
- **11（描述/活动）**：`commits` 现在可复用（活动时间线不必再读一遍提交）；`fileUrl` 的格式已由录制
  `blob_url` 锁定（`https://cnb.cool/{owner}/{name}/-/blob/{commit}/{path}`），指向 GUI 时不要另拼域名。
- **所有后续票据**：真机 PR #1 的 `baseSha` 已随 `main` 前进（`2048aab9`），录制 `pull-1.json` 仍是
  `0da1ecd`；夹具是录制时刻的真相。二进制段不可 `git apply`，任何“补丁可应用”的承诺都必须排除二进制。
