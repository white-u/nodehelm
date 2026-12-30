# Rust 后端模块

[项目说明](../AGENTS.md) · [总索引](../INDEX.md)

本目录负责 Hub 启动、HTTP／WebSocket、登录、监控、流量记账、通知、页面资源及服务管理接口。管理界面位于 [web-admin](../web-admin/AGENTS.md)，节点执行器位于 [management](../management/AGENTS.md)。

## 文件索引

| 文件 | 职责 |
| --- | --- |
| [main.rs](main.rs) | 启动参数、共享 `App`、路由组合、内嵌监控 Agent 的分发（`/agent/{arch}`、`/install.sh`）、定时维护与进程生命周期 |
| [auth.rs](auth.rs) | 密码、GitHub OAuth、Cookie 会话、登录节流和来源解析 |
| [api/](api/mod.rs) | 面板与公开页 HTTP 接口：`mod.rs` 管理员校验、同源写保护与错误响应；`nodes.rs` 节点读写与自动注册；`metrics.rs` 指标、分时流量、实时推送、探测任务与公开页卡片的延迟总览；`themes.rs` 主题安装、更新与 GitHub 发布读取；`system.rs` 数据库维护、版本信息、会话与设置；`tests.rs` 测试 |
| [agent_ws.rs](agent_ws.rs) | 监控 Agent（[agent/](../agent/README.md)）的 WebSocket／JSON-RPC、连接和读数处理 |
| [db/](db/mod.rs) | SQLite：`mod.rs` 结构、连接、锁、设置与会话；`migrate.rs` 迁移；`nodes.rs` 节点；`metrics.rs` 流量累计、指标及小时层、探测记录；`backup.rs` 数据库文件、备份、压缩与恢复；`tests.rs` 测试 |
| [traffic_period.rs](traffic_period.rs) | 四时段归类、扩展表、历史读取与裁剪 |
| [zone.rs](zone.rs) | Hub 与商家 IANA 时区、夏令时边界换算 |
| [recurring.rs](recurring.rs) | 持续失败的日志节流与恢复记录 |
| [management/mod.rs](management/mod.rs) | 管理开关、加密与身份、设置、端口流量与单实例配置导出、各模块快照位置（`module_state`）、路由组合 |
| [management/enroll.rs](management/enroll.rs) | 登记绑定（核对执行机器与监控 Agent 的 boot ID）、解绑与放弃、组件文件分发 `FILES` 及生成的一行接入脚本 `enroll.sh` |
| [management/tasks.rs](management/tasks.rs) | 状态读取、面板提交的普通任务（含两步操作中由后台排入的第二步）、组件轮询与回执、快照事件组合（模块事件由各模块提供）、组件静默与操作记录清理 |
| [management/lifecycle.rs](management/lifecycle.rs) | 节点模块／全部卸载任务、进度、继续操作及最终确认 |
| [management/models.rs](management/models.rs) | singbox／realm 转发／流量与访问控制字段校验（每个模块一个函数）、核心元数据、业务快照模型、singbox 分享链接生成 |
| [management/links/](management/links/mod.rs) | 链路拓扑：由 realm 转发规则推导链路，为删除、卸载和白名单变更提供只读来源提醒（含布局忽略的转发），合并手动添加的外部节点与连线，由测量节点的监控 Agent 以负数任务编号执行 TCP 握手（`link_probe`／`link_record`，保留 7 天），状态接口与链路通知；布局 `ignored` 中的转发与起点连线不显示、不探测、不告警；目标地址先归属网卡或手动固定该地址的节点，再归属仅从连接来源看到它的节点；布局 `starts` 勾选的延迟监控作为链路起点，连到运行它的入口，`start_hops` 手动连到其他节点并指定运行该监控的测量节点（代测），状态读 `ping_record`，窗口取 5 分钟与 5 个采样间隔的较长者。`mod.rs` 布局保存与校验、构建（与探测同一事务）和接口；`graph.rs` 读管理快照，推导转发链路、手动连线与起点；`watch.rs` 探测同步、结果入库、状态与基线、链路通知；`tests.rs` 测试 |
| [management/pm.rs](management/pm.rs) | 后台的流量与访问控制逻辑：受管端口小时流量（由相邻两次上报算出增量，保留 7 天，卸载恢复后只清除确认已删除端口的历史），读取失败时保留上次读数供下次比较，以及上报引起的到期、配额阈值和 IP 告警事件。IP 告警使用同次上报的离线归属地 |
| [notify.rs](notify.rs) | 通知模板、队列及 Telegram／Webhook 发送 |
| [route/](route/mod.rs) | 路由监控：每节点最多 16 个任务，间隔 10–1440 分钟；监控 Agent 用无特权 TCP traceroute 上报 `route.result`，改目标时清除旧记录并按修订号拒收旧回执，探测与变化保留 7 天。`mod.rs` 表结构、手动检测与接口；`tasks.rs` 任务、节点分配与下发列表；`records.rs` 回执校验入库、清理与读取；`asn.rs` iptoasn 前缀归属（有任务时每周更新）；`geo.rs` ip2region IPv4 归属地（有任务时每月更新，IPv6 用登记国家），按延迟跳变去掉与机房所在国矛盾的登记地，运营商骨干路由器只标上海、广州，并用其中的运营商为未宣告的路由器命名（只用于显示）；`lines.rs` 读取时逐跳命名、分段（起点、国际、国内、目标），境外到大陆目标推断入境线路与档位；`watch.rs` 线路档位变化的确认（连续 2 次，上次变化 1 小时内 3 次）与降级／恢复通知 |
| [latency.rs](latency.rs) | 延迟通知：按所选节点的探测对比自身基线（近 7 天中位数与同时段取高），持续高延迟或丢包过半时提醒并配对恢复 |
| [frontend.rs](frontend.rs) | 管理静态资源及其安全头（CSP、禁止嵌入）、公开主题、主题包与图标 |
| [testdata/](testdata/) | 旧数据库 schema 和分时流量回归材料 |

服务管理集中在 `management/`：`mod.rs` 组合路由并放共用部分，`enroll.rs`、`tasks.rs`、`models.rs`、`lifecycle.rs`、`links/` 和 `pm.rs` 为其内部子模块，测试在 `tests.rs` 与 `lifecycle_tests.rs`。顶层模块由 `main.rs` 组合，服务管理路由由 `main.rs` 与 `management/mod.rs` 共同挂载。

## 按功能定位

| 功能 | 关联入口 |
| --- | --- |
| 登录与后台导航 | `auth.rs` → [Login.tsx](../web-admin/src/features/auth/Login.tsx)／[App.tsx](../web-admin/src/App.tsx) |
| 监控展示 | `agent_ws.rs` → `db/`／`api/nodes.rs`、`api/metrics.rs` → [Nodes.tsx](../web-admin/src/features/nodes/Nodes.tsx) |
| 分时流量 | `agent_ws.rs` → `db/metrics.rs` → `traffic_period.rs` → `api/metrics.rs` → [TrafficHistory.tsx](../web-admin/src/components/TrafficHistory.tsx) |
| 服务配置 | [Management.tsx](../web-admin/src/features/services/Management.tsx) → `management/tasks.rs`／`management/models.rs` → [agent.py](../management/agent.py) |
| 节点卸载 | `management/lifecycle.rs` ↔ [lifecycle.py](../management/lifecycle.py) |
| 路由监控 | [Ping.tsx](../web-admin/src/features/monitoring/Ping.tsx)（`ROUTE`）→ `route/` → `agent_ws.rs`（`route.tasks`／`route.run`／`route.result`）→ 公开主题节点详情「路由」 |
| 链路拓扑 | 管理快照／手动布局 → `management/links/` → `agent_ws.rs`（`ping.tasks` 负数编号）→ [Links.tsx](../web-admin/src/features/links/Links.tsx)、公开主题 `/links` |

模块字段、动作、状态和错误提示的定义分布在 Rust、Python 模型和管理页面；修改时按[跨模块联动](../AGENTS.md#跨模块联动)逐项核对。
