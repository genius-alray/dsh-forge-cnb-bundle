# 00: 隔离 DSH_HOME 验证夹具

**What to build:** 一条命令就能在一次性 `DSH_HOME` 里启动真正的 dsh（headless 模板），装入 forge-bundle 与本包，由 probe 插件在真 loader 与真注册表中取到 `cnb` provider 的元数据与一份契约输出，打印后退出。全程不读写用户真实的 `~/.dsh`，不占用端口，不调用模型。这是后续每张票的验证地基。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `npm run verify:home` 在一次性 `DSH_HOME` 中从 headless 模板建 profile，装 `@deepseek-ai/dsh-experimental-forge-bundle` 与本包，`--dump-config` 的输出含 `forge-cnb`
- [x] 同一条命令里 probe 插件在真 dsh 启动过程中拿到 provider 元数据并打印，进程以 0 退出
      （ticket 00 尚未注册 cnb，打印的是 `PROBE cnb=null` 与对照组 `github` 的元数据；cnb 元数据要 ticket 01 才出现，
      同一行 probe 会自动打印出来。探针退出码由断言决定，实测 0）
- [x] 副作用可断言：命令结束后用户真实 `~/.dsh` 的 profile 目录未被写入
- [ ] 夹具纪律：沙箱仓库的 PR #1 保持 open，任何写测只允许创建/使用 PR #2
      —— 本夹具不发任何网络请求、不写沙箱仓库，ticket 00 没有写测，因此没有创建或使用任何 PR；该纪律留给后续写路径票据。
- [x] 失败可诊断：退出非 0 时说明失败阶段（建 profile / 装包 / 合成校验 / 启动 / 断言），并打印实际值与期望值
      （用 `PROBE_REQUIRE_CNB=1` 实测了 `FAIL stage=assert expected=provider cnb registered (PROBE_REQUIRE_CNB=1) actual=cnb=null`）

## Resolution

**实现**

- `scripts/verify-home.mjs`：唯一的编排入口（`npm run verify:home`），纯 ESM、无新依赖。五个阶段
  `create-profile` / `install` / `compose-check` / `boot` / `assert` 各自产出
  `{ok, stage, expected, actual, message}`；失败即退出 1，stderr 打印失败阶段与期望值/实际值。
- `scripts/lib/verify-home.mjs`：可单测的纯逻辑（manifest 合成、dump 标记校验、隔离路径校验、probe 断言、
  真实 home 快照差异、失败格式化）。
- `probe/index.mjs` + `probe/contract.mjs` + `probe/package.json`：启动期探针。由 `--patch` overlay 以绝对路径挂载，
  `headless-runner` 置 `disabled: true`，物理上不可能发起模型调用；probe 在真 loader/注册表里读
  `ctx.forge.describe()` 与 `repositoryFromRemote()`，打印固定顺序的 `PROBE key=<JSON>` 行，再通过
  `ctx.get('appExit')(code)` 决定退出码。`probe/` 不在 `files` 里，不随包发布。
- `test/verify-home.test.ts`：38 个测试覆盖纯逻辑，包括快照真的能发现目录写入（避免副作用断言变成恒真）、
  `PROBE` 行的序列化/解析往返、以及 `PROBE_REQUIRE_CNB=1` 的失败分支。
- `README.md` 增补夹具说明与开关用法。

**怎么跑**

```bash
npm run verify:home                      # ticket 00：provider 尚未注册，cnb=absent 也算通过（exit 0）
PROBE_REQUIRE_CNB=1 npm run verify:home  # ticket 01+：要求 cnb provider 及其契约输出，缺失即 exit 1
```

可选环境变量：`DSH_BIN`（缺省 `dsh`）、`DSH_VERIFY_HOME`（缺省 `.home/verify-home`）、
`DSH_VERIFY_KEEP=1`（保留一次性 home 便于排查）、`DSH_VERIFY_TIMEOUT_MS`（缺省 90000）。

**证据**

`npm run verify:home` 在本 worktree 中 exit 0，stdout 尾部：

```text
PROBE probe="verify-home"
PROBE require-cnb=false
PROBE mounted=true
PROBE cnb=null
PROBE github={"forge":"github","label":"GitHub","changeRequestNoun":"pull-request","hosts":["github.com"]}
PROBE cnb-remote=null
PROBE github-remote={"forge":"github","host":"github.com","owner":"alray-lab","name":"dsh-lab"}
PROBE exit=0
verify:home OK
```

stderr 的阶段行（去掉 UNDICI 警告）：

```text
verify:home create-profile: ok - profile verify created from the headless template
verify:home install: ok - built this package and linked it as @local/dsh-forge-cnb-bundle
verify:home compose-check: ok - --dump-config composed 5 expected markers
verify:home boot: ok - dsh booted the probe against the real loader and registry
verify:home assert: ok - registry live and forge-cnb mounted; cnb absent as expected before ticket 01
verify:home assert: ok - /var/home/alray/.dsh/profiles unchanged (sha256 50b5fdc0…)
```

真实 `~/.dsh` 未写入的验证方式：脚本在阶段 1 之前对 `$DSH_HOME/profiles`（继承环境里的真实 `DSH_HOME`，
即 `~/.dsh`）做 `path + kind + size + mtime` 的 sha256 快照，boot 之后再快照一次，两次必须相等；不等时打印
具体 added/removed/changed 路径。失败路径也实测过：
`PROBE_REQUIRE_CNB=1 npm run verify:home` → exit 1，
`FAIL stage=assert / expected=provider cnb registered (PROBE_REQUIRE_CNB=1) / actual=cnb=null`。

`npm test`（42 tests）与 `npm run typecheck` 均通过。
