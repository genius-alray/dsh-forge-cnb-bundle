# 01: Provider 身份与 readiness

**What to build:** 装好插件后，面板认得 cnb 仓库：远端地址被正确归一为仓库身份，合并请求地址能双向映射，当前凭据状态以 `ready` / `unauthenticated` 呈现，未登录时给出可直接复制的登录命令、登录后显示当前用户。这一票同时立起唯一的外部接缝（CNB API 端口）与录制夹具。

**Blocked by:** 00

**Status:** ready-for-agent

- [ ] `https://cnb.cool/alray-lab/dsh-lab`、`.../dsh-lab.git`、嵌套组路径都归一为 `forge=cnb`、`host=cnb.cool`、完整命名空间 owner、仓库名
- [ ] 合并请求地址与其反向构造往返一致；不在 `hosts` 内的地址不被认领
- [ ] 无 token → `unauthenticated` 且带可复制的登录命令；有 token → `ready` 且 viewer 为用户登录名；401 → `unauthenticated`；连不上 → `unavailable`
- [ ] token 解析顺序为 credentials → 配置指定的环境变量 → `~/.cnb/token`，三者皆无时不得抛出启动异常
- [ ] 离线层：URL 表驱动测试与 readiness 映射测试；录制 `user` 与 `repository` 两份夹具
- [ ] 真机层：在隔离 home 中注册成功，且 `cnb.cool` 不与 github/gitlab 的 host 冲突到被注册表拒绝
