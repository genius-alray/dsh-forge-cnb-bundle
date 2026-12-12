# dsh-forge-cnb-bundle

CNB（cnb.cool）的 DeepSeek Harness forge provider。它把 cnb 的 REST OpenAPI 适配成 DSH 的
`ForgeProvider` 契约，让会话面板能读取、评审并合并 cnb 上的合并请求。

- 设计决策与范围：[SPEC.md](./SPEC.md)
- API 实测记录：[../cnb-api-probe-log.md](../cnb-api-probe-log.md)

## 状态

骨架阶段：包结构、TypeScript 配置与 bundle patch 已就位，provider 实现从 P1（读路径）开始。
