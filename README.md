# dsh-forge-cnb-bundle

CNB（cnb.cool）的 DeepSeek Harness forge provider。它把 cnb 的 REST OpenAPI 适配成 DSH 的
`ForgeProvider` 契约，让会话面板能读取、评审并合并 cnb 上的合并请求。

- 设计决策与范围：[SPEC.md](./SPEC.md)
- API 实测记录：[../cnb-api-probe-log.md](../cnb-api-probe-log.md)

## 状态

P1 基础已就位：`ForgeProvider` 身份（远端/合并请求 URL）与 readiness 已实现，完整的 CNB OpenAPI 传输层
（`src/api/`）一次交付；快照、diff、评审、写路径与 GUI 由后续票据补齐。

## 验证夹具：`npm run verify:home`

一条命令在一次性 `DSH_HOME`（默认仓库内 `.home/verify-home`，已 gitignore）里跑通真实 dsh：

1. `create-profile`：用 headless 模板离线建 `verify` profile；
2. `install`：编译本包，把 `@deepseek-ai/dsh-experimental-forge-bundle`（由 dsh 安装目录解析，无需联网）与本包
   （`file:` 依赖 + `node_modules/@local` 符号链接）加进 profile；
3. `compose-check`：`--dump-config` 必须同时出现 forge bundle 的条目与 `forge-cnb`；
4. `boot`：用 `--patch` 覆盖层禁用 `headless-runner`（物理上不可能发起模型调用）并挂载 `probe/`；probe 在真
   loader 与真注册表里读取 provider 元数据（`forge`/`label`/`changeRequestNoun`，hosts 由
   `repositoryFromRemote` 的映射结果证明）和一份契约输出，打印 `PROBE` 行后自己指定退出码；
5. `assert`：断言 probe 的 `PROBE` 标记而不是 dsh 的退出码（插件 import 失败时 dsh 仍 exit 0），并断言真实
   `~/.dsh/profiles` 与开跑前的快照逐字节一致。

```bash
npm run verify:home   # 要求 cnb provider 及其契约输出，缺失即失败
```

失败时退出非 0，并在 stderr 打印失败阶段（`create-profile` / `install` / `compose-check` / `boot` / `assert`）
与期望值/实际值。夹具不占端口、不调模型、不联网，只写一次性 home 与（gitignore 的）`lib/` 构建产物。
`probe/` 不在 `package.json` 的 `files` 里，不会随包发布。
