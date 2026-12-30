# 管理界面模块

[项目说明](../AGENTS.md) · [总索引](../INDEX.md) · [后端入口](../src/AGENTS.md)

管理界面使用 React、TypeScript、Vite 和 Tailwind，页面位于 `/admin/`，业务 API 位于 `/api/`。`App.tsx` 处理身份和顶层状态，`Admin.tsx` 组合导航与业务页面；具体功能按业务放在 `features/`，通用基础组件仍放在 `components/ui/`。

## 业务文件索引

| 模块 | 文件与职责 |
| --- | --- |
| 登录 | [auth/Login.tsx](src/features/auth/Login.tsx)：密码与 GitHub 登录页面 |
| 节点 | [nodes/Nodes.tsx](src/features/nodes/Nodes.tsx)：列表与节点操作；[NodeForms.tsx](src/features/nodes/NodeForms.tsx)：新增、分组及编辑节点的基本、流量、计费页 |
| 节点控件与安装 | [nodes/NodeControls.tsx](src/features/nodes/NodeControls.tsx)：地址、筛选与节点选择；[AgentInstall.tsx](src/features/nodes/AgentInstall.tsx)：监控 Agent 安装、注册及命令辅助 |
| 延迟探测与路由任务 | [monitoring/Ping.tsx](src/features/monitoring/Ping.tsx)：探测列表、表单、节点关联与视图切换；`PING`／`ROUTE` 两种配置分别用于「延迟」和「路由」页（路由任务间隔按分钟，多一个变化通知开关） |
| 链路 | [links/Links.tsx](src/features/links/Links.tsx)：页面、编辑工具栏、「自动排列」、布局草稿与最新版本的冲突合并、保存；[LinkPanels.tsx](src/features/links/LinkPanels.tsx)：布局草稿类型与侧边面板（从空拓扑或拖拽进入连线表单，选择两端、外部目标、测量节点和实际可访问的目标 TCP 端口；节点与外部节点、「链路起点」勾选、起点连线与测量节点（代测）表单、「已忽略」连线的恢复面板）；[linkLayout.ts](src/features/links/linkLayout.ts)：`/api/links` 类型、连线文字与状态、线路推导与同端点合并、网格排列与吸附、按宽度收窄、正交连线（同一卡片入线较多时汇成一个箭头）、互不遮挡的标签位置（不含 React，由 `link-layout.test.mjs` 批量校验）；[LinkCanvas.tsx](src/features/links/LinkCanvas.tsx)：拓扑画布渲染（居中缩放、交叉跨越弧、线路选择与高亮、手机逐跳视图、异常段定位和测量详情、悬停预览、全屏）、图例、统计与链路起点卡片。`linkLayout.ts` 与 `LinkCanvas.tsx` 和默认主题的同名文件保持一致 |
| 服务总览 | [services/Management.tsx](src/features/services/Management.tsx)：左侧节点列表、右侧工作区与模块标签、复用节点分组与接入状态筛选、状态读取、选择和结果确认调度 |
| 服务配置与维护 | [services/ServiceDetail.tsx](src/features/services/ServiceDetail.tsx)：模块配置、Snell／singbox／realm 转发页内表单、实例行下展开的详情与配置文本、独立节点管理（生成一行接入命令）及顶部核心维护和操作记录 |
| 服务页交互 | [services/ServiceInteractions.tsx](src/features/services/ServiceInteractions.tsx)：页内面板与行内表单、模态操作确认、放弃草稿和节点名称确认 |
| 流量与访问控制（PM）及管理模型 | [services/PortPolicies.tsx](src/features/services/PortPolicies.tsx)：端口策略、配额进度与近 7 天用量图，新增在列表上方展开、编辑在规则卡片内展开（与其他模块一致）；[model.ts](src/features/services/model.ts)：类型、固定文案和数据辅助 |
| 常规设置 | [settings/GeneralSettings.tsx](src/features/settings/GeneralSettings.tsx)：站点设置、图标及共享设置状态逻辑 |
| 通知与主题 | [settings/Notifications.tsx](src/features/settings/Notifications.tsx)：通知配置、离线与延迟通知的节点选择；[Themes.tsx](src/features/settings/Themes.tsx)：主题安装、选择和配置 |
| 系统维护 | [settings/Maintenance.tsx](src/features/settings/Maintenance.tsx)：会话、安全、数据库及版本更新页面 |
| 共享控件 | [shared/controls.tsx](src/features/shared/controls.tsx)：现有多页面共用的表单、选择器、确认弹窗、复制和拖拽控件 |

相近的页面、表单和操作保留在同一文件；业务模块通过共享控件及请求层组合，不引用导航入口 `Admin.tsx`。

## 入口与配置索引

| 文件或目录 | 职责 |
| --- | --- |
| [index.html](index.html)、[src/main.tsx](src/main.tsx) | HTML 入口与 React 挂载 |
| [src/App.tsx](src/App.tsx)、[src/components/Admin.tsx](src/components/Admin.tsx) | 身份、主题、路径切换及后台导航组合 |
| [src/components/TrafficHistory.tsx](src/components/TrafficHistory.tsx) | 分时流量历史展示 |
| [src/components/ui/](src/components/ui/) | Button、Dialog、Input 等基础组件 |
| [src/lib/api.ts](src/lib/api.ts) | API、数据类型、监控帧订阅及安装辅助逻辑 |
| [src/lib/format.ts](src/lib/format.ts)、[src/lib/utils.ts](src/lib/utils.ts)、[src/index.css](src/index.css) | 格式化、样式辅助及主题样式 |
| [vite.config.ts](vite.config.ts) | `/admin/` 基路径、`@` 别名与开发代理 |
| [package.json](package.json)、[package-lock.json](package-lock.json) | 前端依赖、脚本和依赖锁定 |
| [tsconfig.json](tsconfig.json)、[tsconfig.app.json](tsconfig.app.json)、[tsconfig.node.json](tsconfig.node.json) | TypeScript 入口、应用和工具配置 |
| [components.json](components.json)、[.oxlintrc.json](.oxlintrc.json)、[public/](public/) | UI 组件、代码规则与静态资源 |
| [tests/](tests/)、[src/lib/api.test.ts](src/lib/api.test.ts)、[services/model.test.ts](src/features/services/model.test.ts) | 浏览器流程、请求辅助及服务表单数据的回归脚本 |

## 服务管理页面定位

状态读取、目标选择及结果确认调度由 `Management.tsx` 负责；配置区、节点管理和客户端配置在 `ServiceDetail.tsx`；流量统计表单和用量逻辑在 `PortPolicies.tsx`；类型、文案与数据辅助在 `model.ts`。

**节点列表与工作区（`Management.tsx`）**

- 左右主从布局：左侧节点列表每行含状态圆点、名称、分组和节点页同样的生效地址（搜索也用它），右侧工作区显示所选节点的名称、状态、四个模块标签和“节点管理”标签。节点栏可收起，收起后在工作区标题行用下拉切换节点。窄屏先显示列表，选中节点后进入工作区，“← 节点”返回列表。
- 首屏在用户选择前显示当前筛选列表中的第一个节点。未接入节点只有“接入管理”标签，工作区不显示模块配置；点击未接入节点直接打开节点管理。
- 列表按“已接入／未接入／全部”筛选，默认已接入，用户未手动选择且尚无已接入节点时显示全部；在“未接入”下完成接入并收到首次上报后切到“已接入”；未读到状态的节点只在全部中显示。搜索不隐藏当前所选节点；切换到不包含该节点的筛选时改选该列表的第一个节点，有保留的草稿时先确认，取消则不切换；接入命令等待运行期间保留节点管理。
- 切换节点或模块时有保留的草稿先确认。“节点管理”标签与模块标签互斥，面板“收起”回到模块；撤销绑定或确认节点失效成功后自动收起。
- 进行中的模块操作只在模块标签显示“执行中”，节点名称旁只显示整节点卸载状态。

**配置区（`ServiceDetail.tsx`）**

- 不另加外框；标题行显示模块名、核心版本与可升级版本、读取时间、刷新和“模块维护”（展开回退和卸载），位于实例列表上方。未安装时可直接安装。
- 新增在列表上方展开表单，编辑在所在实例行内展开（按钮切换为“收起编辑”），编辑时可改监听端口（以 `new_port` 提交，原端口仍作标识），该端口有流量统计规则时只读；Snell／singbox 编辑时可勾选“更换密钥”，只发送 `rotate` 标记，新密钥由节点生成。表单底部只有“取消”，Esc 同样关闭；有未保存修改时先确认放弃，请求在节点执行期间表单冻结、不能关闭。保留未保存修改、版本过期和重新载入保护；离开服务页时同样确认保留的草稿，刷新或关闭页面使用浏览器离页提示。
- Snell 只填写可选名称和监听端口；singbox 将协议及 Reality 的 SNI／VLESS TLS 的证书域名放在普通表单中；客户端端口默认跟随监听端口，在“客户端地址与端口”折叠项中修改访问地址和 NAT 映射端口，并显示“访问地址:客户端端口 → 监听端口”。Snell／singbox 名称留空时在提交前使用端口号，保留现有节点协议、已保存的访问地址、模式及密钥保留语义；节点地址变化不会自动覆盖已有实例，用户可明确采用当前节点地址。
- 实例行展示名称、运行状态和端口（NAT 映射时显示“公网 客户端端口 → 监听端口”）；删除为弱化按钮；数字输入框限宽。
- Realm 转发可按已有管理快照从运行中的 Snell／singbox 实例一次填入目标。只列其他节点，使用实例访问地址与访问端口，多个节点共用同一端点时合并显示，填入后可手改，不保存实例引用。
- realm 转发的目标 TCP 测试在对应规则反馈，历史记录保留监听端口；修改转发目标后不沿用旧目标结果。
- 实例行的“详情”在该行下展开（按钮切换为“收起详情”），展示端口等摘要，以及 Snell 配置文本或 singbox 的 vless／ss 分享链接和复制按钮。
- 提交配置后保留并冻结表单，节点确认成功后收起，执行失败时保留输入供修改重试；查看已生效配置不丢弃编辑草稿。表单打开时结果显示在表单内，否则显示在页面上；结果只显示一条文字，成功提示数秒后自动消失，失败保留到下一次操作或手动刷新；手动刷新读取成功后清除刷新前已结束的结果和错误文字，并重新读取已展开的用量详情，未确认的操作继续显示；“刷新全部”只清除当前所选节点的已结束结果，其他节点的两步操作结果保留到被查看；操作记录默认折叠。提示与操作记录的颜色由 `model.ts` 的 `serviceFeedbackClass` 统一，先看结果再看动作。
- 服务操作、草稿放弃和名称确认使用模态对话框（`ServiceInteractions.tsx`，测试标识 `service-confirmation`），不使用原生确认框；普通任务与卸载提交响应不确定时按节点保留原请求并核实；继续卸载按尝试次数确认，未确认前锁住原操作入口；“按原请求重试”先查询，再沿用原编号和参数，不自动重提或持久化请求正文。
- 删除实例、卸载业务模块或整节点，以及启用或调整省级白名单时，确认框按当前实例范围读取 Realm 转发关联，标注旧快照和归属歧义。关联提示包含在拓扑中忽略的转发，白名单提示包括跨节点来源与本机非回环目标，避免遗漏公网映射回流。

**节点管理（`ServiceDetail.tsx` 的 `NodeManagement`）**

- 接入命令十分钟有效，过期后可重新生成；自动读取持续到绑定后的首次在线配置上报或等待截止。负责接入（生成一行接入命令）、全部卸载、紧急撤销授权、失效节点处理及卸载进度恢复。
- 尚未首次上报且没有待恢复卸载的节点不显示失效处理；可沿用撤销管理绑定。撤销响应不明时先刷新核实绑定及卸载状态，收起面板也更新节点列表。
- 首次全部卸载须输入节点名称，继续已有卸载无需重复输入；确认放在对应卸载操作下方。完整卸载进度在节点管理中查看，卸载结果默认折叠。

**流量与访问控制（`PortPolicies.tsx`）**

- 规则卡片首行为名称、端口、状态和编辑／重置用量／删除，下方始终显示策略摘要；卡片底部并排显示“用量详情”和“TCP 在线 IP”，详情在按钮下方整行展开，统计说明收在“统计口径”。“已用”按计费方向换算（双向 ×2，见 `pmUsed`），“客户端上传／下载”和图表显示实际流量。
- 在线且读取成功时显示 TCP 在线 IP（按告警／报警着色）；离线或读取失败沿原位置显示待确认，保留累计用量；IP 告警、报警、阻断阈值可分别填写（告警 ≤ 报警 ≤ 阻断，最大 4095），新规则默认 >3 告警、>5 报警、>6 阻断新增 IP，较低阈值超过较高阈值时自动抬高后者；阻断开关与阈值单独成组，开启后才显示阈值。
- 「节点省级白名单」与「端口规则」分开展示。白名单按当前节点配置，覆盖该节点全部受管 Snell、singbox、Realm 实例，包括未计量的端口。旧版省份选择要明确确认后才用于访问控制，已有的逐端口 IP／CIDR 统计豁免以只读形式显示。
- 表单分“基础／配额与周期／访问来源／IP 告警与阻断”四组，“允许的来源 IP 段”每行一项，留空时不提交 `sources`；提醒推送未启用时以琥珀色提示。新增在规则列表上方展开、编辑在规则卡片内展开，关闭与草稿规则同配置区，结果显示在面板顶部；零配额显示“无限额”，不表示其他阻断策略关闭。
- 新增时已选业务端口不可用会保留该选项和草稿，需明确改选可用端口才能保存。
- “用量详情（近 7 天）”首次展开时读取小时历史，按 UTC 与账期一致，由 `model.ts` 的 `pmTrafficBars` 分组并区分无记录／未来时段。

**实例与流量统计的联动**

- `PmFields` 同时用于新增实例时可选的“同时启用流量统计”（默认不勾选）。未安装时可在原表单启用模块并保留输入；已选端口不符合条件时保留选项和参数，需修正端口或主动取消勾选才能提交。
- 实例行在端口后提供“已统计流量／添加流量统计”入口，跳到流量与访问控制：已统计时定位到对应规则，添加时打开新增表单。
- 统计规则保留自身名称，按端口展示当前业务模块及不同的业务名称。仅 PM 计量异常时，节点须上报 `unmetered_delete` 能力且访问策略正常，才允许删除未计量的单个实例。已受理的独立删除及白名单配置继续跟踪结果，刷新后可按节点唯一的活动任务恢复跟踪。
- 删除带流量统计规则的实例时，先停止服务并删除实例，再删除统计规则及计数。
- 两步操作随第一步一起提交（请求的 `then`），后台在第一步成功后自行排入第二步，页面关闭也会完成；`Management.tsx` 依次跟踪两步结果（第二步记录的 `after` 指向第一步），期间显示进度并暂停写入；第二步未成功时保留流量统计参数供“添加流量统计”继续。

字段与动作对应 [management/tasks.rs](../src/management/tasks.rs)、[models.rs](../src/management/models.rs) 和 [Python 模型](../management/AGENTS.md)。页面功能及交互变化时，同步这些实际消费者与对应文档入口。
