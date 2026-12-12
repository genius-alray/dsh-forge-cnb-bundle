# 00: 隔离 DSH_HOME 验证夹具

**What to build:** 一条命令就能在一次性 `DSH_HOME` 里启动真正的 dsh（headless 模板），装入 forge-bundle 与本包，由 probe 插件在真 loader 与真注册表中取到 `cnb` provider 的元数据与一份契约输出，打印后退出。全程不读写用户真实的 `~/.dsh`，不占用端口，不调用模型。这是后续每张票的验证地基。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `npm run verify:home` 在一次性 `DSH_HOME` 中从 headless 模板建 profile，装 `@deepseek-ai/dsh-experimental-forge-bundle` 与本包，`--dump-config` 的输出含 `forge-cnb`
- [ ] 同一条命令里 probe 插件在真 dsh 启动过程中拿到 provider 元数据并打印，进程以 0 退出
- [ ] 副作用可断言：命令结束后用户真实 `~/.dsh` 的 profile 目录未被写入
- [ ] 夹具纪律：沙箱仓库的 PR #1 保持 open，任何写测只允许创建/使用 PR #2
- [ ] 失败可诊断：退出非 0 时说明失败阶段（建 profile / 装包 / 合成校验 / 启动 / 断言），并打印实际值与期望值
