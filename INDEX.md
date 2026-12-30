# NodeHelm 项目与文件索引

本项目从 monitor Hub 派生，包含 Rust 后端、React 管理界面、可选 Python 节点执行器及部署工具。项目定位与调用关系见 [AGENTS.md](AGENTS.md)。

## 项目与模块文档

| 阅读范围 | 入口 | 文件索引内容 |
| --- | --- | --- |
| 全项目 | [AGENTS.md](AGENTS.md) | 项目定位、模块分工及根目录配置 |
| Rust 后端 | [src/AGENTS.md](src/AGENTS.md) | 监控、登录、数据库、分时流量与服务管理 API |
| VPS 管理执行器 | [management/AGENTS.md](management/AGENTS.md) | Agent、事务、节点生命周期与四个业务模块 |
| 管理界面 | [web-admin/AGENTS.md](web-admin/AGENTS.md) | 登录、节点、探测、链路、服务、设置及共享组件 |
| 默认主题 | [web-theme/README.md](web-theme/README.md) | 公开状态页、主题包格式与主题契约 |
| 部署工具 | [scripts/AGENTS.md](scripts/AGENTS.md) | 安装维护、离线打包与工作流 |
| 监控 Agent | [agent/README.md](agent/README.md) | 指标采集、上报参数、构建与发布 |

主要源码和配置的逐文件职责统一列在各模块文档中。

## 功能与使用文档

| 阅读目的 | 入口 |
| --- | --- |
| 功能概览与安装入口 | [README.md](README.md) |
| 四步快速部署 | [QUICK_START.md](QUICK_START.md) |
| 从零部署：安装、反代、接入、更新、卸载与常见问题 | [DEPLOY.md](DEPLOY.md) |
| 服务管理详解：页面行为、四个模块的规则、升级卸载与中断恢复（随离线包分发） | [NODE_MANAGEMENT_DEPLOY.md](NODE_MANAGEMENT_DEPLOY.md) |
| 运维速查：服务位置、维护命令、路由档位、通知事件与延迟通知规则、备份与故障定位 | [OPERATIONS.md](OPERATIONS.md) |
| 源码构建、联调、测试与发行 | [DEVELOPMENT.md](DEVELOPMENT.md) |
| 各版本的变化 | [CHANGELOG.md](CHANGELOG.md) |
| 信任边界、部署安全建议与漏洞报告 | [SECURITY.md](SECURITY.md) |
| 提交问题与代码的约定 | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 常用任务入口

| 任务 | 定位 |
| --- | --- |
| 改动一处时还要同步哪些模块 | [跨模块联动](AGENTS.md#跨模块联动) |
| 登录、监控、数据库与分时流量 | [后端功能定位](src/AGENTS.md#按功能定位) |
| 下载监控 Agent、手动提供二进制 | [监控 Agent 下载](DEPLOY.md#监控-agent-下载) |
| 路由监控（TCP traceroute、线路评级与变化通知） | [route/](src/route/mod.rs)、[agent route.rs](agent/src/route.rs)、[Routes.tsx](web-theme/src/components/Routes.tsx) |
| 公开页节点卡片（延迟条）与节点详情 | [NodeCard.tsx](web-theme/src/components/NodeCard.tsx)、[NodeDetail.tsx](web-theme/src/components/NodeDetail.tsx)、[延迟总览接口](src/api/metrics.rs) |
| 链路拓扑、Realm 关联提醒与逐段 TCP 延迟 | [links/](src/management/links/mod.rs)、[Links.tsx](web-admin/src/features/links/Links.tsx) |
| 前端业务目录与导航组合 | [业务文件索引](web-admin/AGENTS.md#业务文件索引) |
| Snell／singbox／realm 转发／流量与访问控制配置及驱动 | [四个业务模块入口](management/AGENTS.md#四个业务模块入口) |
| 端口来源 IP 段 | [允许的来源 IP 段](NODE_MANAGEMENT_DEPLOY.md#允许的来源-ip-段)、[计量规则表](management/pm.py) |
| 节点省级白名单 | [省级访问白名单](NODE_MANAGEMENT_DEPLOY.md#省级访问白名单)、[入站规则](management/pm_access.py)、[节点归属库](management/pm_geo.py) |
| 节点列表与工作区、页内表单与模态确认、实例详情与客户端配置、独立节点管理及顶部核心维护、卸载进度与历史 | [服务管理页面定位](web-admin/AGENTS.md#服务管理页面定位) |
| 服务管理后端接口、模型与生命周期 | [management/](src/management/) |
| 后台安装维护、组件维护与发行打包 | [部署工具索引](scripts/AGENTS.md)、[组件安装维护](management/install.py) |
| 本机菜单：后台 `nodehelm-hub`、节点 `nodehelm` | [nodehelm.sh](nodehelm.sh)、[menu.py](management/menu.py) |

## 相关项目

基础探针与监控后台同步自 `monitor-probe/monitor` v1.6.0（MIT）。[监控 Agent](agent/README.md) 与[默认主题](web-theme/README.md) 分别源自 `monitor-probe/agent` 和 `monitor-probe/monitor-theme-default`（MIT），均嵌入后台并随 NodeHelm 发布。流量历史、服务管理、链路、路由及默认主题改动由本项目维护。当前版本见 [Hub 包配置](Cargo.toml)、[Agent 包配置](agent/Cargo.toml) 和[主题清单](web-theme/theme.json)。

新增或移动文件时维护对应模块索引；本页维护导航，使用说明放在上表对应文档中。
