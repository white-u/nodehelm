# 参与贡献

[文档索引](INDEX.md) · [开发与验证](DEVELOPMENT.md) · [安全说明](SECURITY.md)

欢迎提交问题和改进。安全漏洞请按 [安全说明](SECURITY.md) 私下报告，不要开公开 Issue。

## 提交问题

- 先确认后台和节点组件已是最新版本，并搜索已有 Issue。
- 写明版本（后台「更新」页可见）、架构、系统版本、复现步骤，以及 `sudo nodehelm-hub logs` 或 `sudo nodehelm logs` 的相关输出。
- 贴出日志前去掉域名、IP、token 和登记码。

## 提交代码

1. 较大的改动先开 Issue 讨论方向。
2. 按 [开发与验证](DEVELOPMENT.md) 构建，并运行与改动相关的检查；提交前 CI 的全部检查应能通过。
3. 每个提交只做一件事，提交信息用 `类型: 说明` 的格式，类型为 `feat`、`fix`、`refactor`、`perf`、`test`、`docs`、`ci` 之一。
4. 源码入口或模块职责变化时，同步对应目录的 `AGENTS.md` 和 [INDEX.md](INDEX.md)。

## 约定

- 后台、监控 Agent 和管理组件一同发布、一同升级，不为旧版组件的上报保留兼容代码。
- 四个业务模块各自一个文件，模块之间不互相引用，共用部分只放在公共层；新增模块的步骤见 [management/AGENTS.md](management/AGENTS.md)。
- `monitor-hub`、`node-manager-*`、`/opt/node-manager` 和 `X-Node-Manager-*` 是已部署节点依赖的内部标识，不要改名。
- 默认主题只调用主题契约中的接口，改动契约等于改动第三方主题的兼容性，见 [web-theme/README.md](web-theme/README.md)。
- 菜单、提示和界面操作保持简洁：操作只做它名称所说的事，只询问必需的输入。
- 提交中不要包含真实的 IP、域名、节点信息或个人凭据。
