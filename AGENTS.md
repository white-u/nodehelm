# NodeHelm 项目说明

本文件提供项目定位、模块分工和源码导航。进入子目录时继续阅读对应的 `AGENTS.md`；完整文档入口见 [INDEX.md](INDEX.md)。

## 项目定位

NodeHelm 是基于 monitor Hub 派生的独立节点管理项目，包含监控、分时流量和 Snell／singbox／realm 转发／流量与访问控制服务管理。后台按节点组织服务模块；代理订阅功能已取消。

基础探针、常规指标采集与上报来自上游。流量历史、服务管理、链路、路由及默认主题改动由 NodeHelm 维护。按功能区分来源，同步上游时保留这些扩展，包括监控 Agent 中的链路测量与路由探测。

当前 Rust 包名与可执行文件名仍为 `monitor-hub`；`node-manager-*` 服务名、`/opt/node-manager` 等路径和 `X-Node-Manager-*` 请求头是已部署节点依赖的内部标识，改名时不要更动。服务端使用 Rust／axum／SQLite，管理界面与默认公开主题使用 React／TypeScript，VPS 上的可选管理执行器使用 Python。`agent/` 中的 Rust `monitor-agent` 负责监控上报，随后台发布并嵌入后台；本项目的 Python Agent 负责服务管理。

## 设计原则

**安全、极简、高效。** 优先复用已有实现，保留必要的权限校验、数据一致性保护和故障恢复能力。新实现或重构对正确性、性能、可维护性和用户体验的综合收益明确超过改造成本与回归风险时，主动实施。按实际使用和验证结果判断，避免重复机制和无依据的抽象。

## 模块文档索引

| 模块 | 目录 | 模块说明 |
| --- | --- | --- |
| 后端与监控数据 | `src/` | [src/AGENTS.md](src/AGENTS.md) |
| VPS 管理执行器与业务模块 | `management/` | [management/AGENTS.md](management/AGENTS.md) |
| 管理界面 | `web-admin/` | [web-admin/AGENTS.md](web-admin/AGENTS.md) |
| 默认公开主题 | `web-theme/` | [web-theme/README.md](web-theme/README.md) |
| 部署、维护与打包工具 | `scripts/` | [scripts/AGENTS.md](scripts/AGENTS.md) |
| 监控 Agent | `agent/` | [源码与构建](agent/README.md)、[发布与下载](DEPLOY.md#监控-agent-下载) |

## 主要调用关系

- 监控：monitor-agent（`agent/`，由后台 `/agent/{arch}` 分发）→ WebSocket → Rust Hub → SQLite／实时状态 → 管理后台与公开主题。
- 服务管理：管理界面 → 管理 API → 节点任务 → Python Agent 主动 HTTPS 轮询 → Controller → 业务驱动 → 结果回执。
- 节点卸载：后台生命周期任务 → 节点持久步骤 → 模块清理 → 全部卸载时由独立执行器清理管理组件并确认结果。
- 页面资源：管理界面与默认主题（`web-theme/`）的构建产物由 Hub 嵌入并提供；业务模块文件由管理分发接口提供。

## 跨模块联动

改动左列时，同一次提交内改完中列。标「自动」的漏改会被测试拦下，其余需要人工核对。

| 改动 | 需要一起改的位置 | 核对 |
| --- | --- | --- |
| 服务模块的字段、取值范围或动作 | 组件模块文件（`management/`）→ [models.rs](src/management/models.rs)、[tasks.rs](src/management/tasks.rs) 的 `validate_request` → 页面 [model.ts](web-admin/src/features/services/model.ts) 与表单 → 样例 [operations.json](management/tests/operations.json) | 组件与后台按样例自动；页面人工 |
| 组件上报的快照字段 | 组件 `snapshot` → 后台 `Snapshot`／`ModuleSnapshot`／`PmUsage`（拒绝未知字段，漏改会使整份上报失败）→ `model.ts` 类型 | 人工 |
| 端口计费方向的换算（双向 ×2） | `pm.py` 的 `quota_bytes` → [pm.rs](src/management/pm.rs) 的 `threshold` → `model.ts` 的 `pmUsed` | 人工 |
| 组件的拒绝代码 | `tasks.rs` 的提示文字 | 自动 |
| 组件文件增删、省份名单 | [enroll.rs](src/management/enroll.rs) 的 `FILES`；`pm_geo.py`、`models.rs`、`model.ts` 三份名单 | 自动 |
| 组件与后台的协议或 `X-Node-Manager-*` 请求头 | `protocol.py` 与 `src/management/mod.rs` 的 `PROTOCOL`；`agent.py`、`install.py`、`lifecycle.py` 与 `src/management/` | 协议号和请求头名称自动；含义人工 |
| 监听端口的修改或实例删除 | 流量统计规则（`agent.py`）、已忽略的链路（`links/` 的 `follow_port`）、其他节点指向它的 Realm 目标（只提示，不自动改） | 人工 |
| 链路接口字段或状态判断 | `links/graph.rs`、`links/watch.rs` → `linkLayout.ts`（`sampling` 与 `watch::status` 使用同一时段规则） | 问题代码自动；其余人工 |
| `linkLayout.ts`、`LinkCanvas.tsx` | 管理界面与默认主题各一份，内容相同 | 自动 |
| 监控上报字段 | `agent/src/` → [agent_ws.rs](src/agent_ws.rs) → `api/nodes.rs` 的 `PUBLIC_METRICS` → 两个前端的 `lib/api.ts` | 前两段由 `e2e.sh` 自动；前端人工 |
| 公开接口 | 主题契约（[web-theme/README.md](web-theme/README.md)），第三方主题也依赖 | 人工 |
| 通知事件 | [OPERATIONS.md](OPERATIONS.md#通知) 的事件表；开关和范围另改「通知」页 | 事件名自动；开关人工 |
| 默认主题 | `theme.json`、`package.json`、`package-lock.json` 的版本号 | 三处一致自动；是否升版人工 |

## 根目录文件索引

| 文件 | 内容 |
| --- | --- |
| [Cargo.toml](Cargo.toml)、[Cargo.lock](Cargo.lock) | Rust 包信息与依赖 |
| [build.rs](build.rs)、[Cross.toml](Cross.toml) | 准备嵌入的监控 Agent；发布构建的环境透传 |
| [nodehelm.sh](nodehelm.sh)、[install-hub.sh](install-hub.sh)、[update-hub.sh](update-hub.sh)、[install.sh](install.sh) | 后台一键入口与本机 `nodehelm-hub` 菜单、包内安装与更新、监控 Agent 的安装入口 |
| [Dockerfile](Dockerfile)、[工作流目录](.github/workflows/)、[Issue 模板](.github/ISSUE_TEMPLATE/) | 容器、自动化流程与 Issue／PR 模板 |
| [CHANGELOG.md](CHANGELOG.md)、[SECURITY.md](SECURITY.md)、[CONTRIBUTING.md](CONTRIBUTING.md) | 更新记录、安全说明、贡献约定；发布新版本时在 CHANGELOG 顶部补一节 |
| [.gitignore](.gitignore)、[rustfmt.toml](rustfmt.toml)、[LICENSE](LICENSE) | 忽略规则、Rust 格式配置与许可证 |

## 文档维护

源码入口、目录或模块职责变化时，同步对应模块 `AGENTS.md` 和根 [INDEX.md](INDEX.md)。模块说明保持为简洁的定位入口，规划、设计和测试记录不进入仓库。 代码按业务或主要职责成组组织，相近表单、操作和状态逻辑放在同一文件；不按单个按钮、动作或 Hook 拆文件。
