# NodeHelm 部署文档

[文档索引](INDEX.md) · [服务管理与恢复](NODE_MANAGEMENT_DEPLOY.md) · [运维速查](OPERATIONS.md)

本文按顺序给出从零部署 NodeHelm 的步骤。下文域名统一写作 `https://hub.example.com`，请换成你自己的。

## 1. 部署前准备

| 项目 | 要求 |
| --- | --- |
| 后台主机 | Linux + systemd，root；已验证 Debian 13 amd64 |
| 架构 | x86_64 已实机验证；aarch64 有构建产物，先在测试机试用 |
| 软件 | `python3`（3.10+）、`curl`、`sha256sum`、`tar` |
| 域名与证书 | 一个 HTTPS 域名，证书由公共 CA 签发；不支持 IP 或明文 HTTP 接入节点 |
| 节点 VPS | Linux + systemd，root，Python 3.10+，能用 HTTPS 访问后台域名 |
| 节点「流量与访问控制」 | 另需 `nftables`（Debian：`apt-get install nftables`） |

没有证书时，可用 Cloudflare Tunnel 或 Caddy 自动处理，见第 3 节。只想先看界面，可用 SSH 隧道 `ssh -L 9911:127.0.0.1:9911 root@服务器` 后打开 `http://127.0.0.1:9911/admin/`，但节点无法这样接入。

## 2. 安装后台

在后台主机以 root 运行：

```sh
curl -fsSL https://github.com/white-u/nodehelm/releases/latest/download/nodehelm.sh | sudo sh
```

以 root 登录且系统没有 `sudo` 时（常见于精简版 Debian），把本文命令中的 `sudo` 去掉即可，例如 `curl -fsSL … | sh`。

脚本识别架构，下载并校验最新发布包，只问两件事：后台 HTTPS 地址和本机端口（回车用默认 9911）。装完显示管理入口、应急密码（只显示这一次，不留在日志里）和反向代理要求。

不想交互时，用参数直接运行：

```sh
curl -fsSL https://github.com/white-u/nodehelm/releases/latest/download/nodehelm.sh | sudo sh -s -- --site https://hub.example.com --yes
```

| 参数 | 作用 |
| --- | --- |
| `--site` | 对外 HTTPS 地址，节点和登录回调都用它 |
| `--port` | 本机监听端口，默认 9911 |
| `--yes` | 不询问，按参数和默认值执行；无终端时必须提供 |
| `--version vX.Y.Z` | 指定版本，默认最新 |
| `--package 文件` | 使用已下载的本地发布包（离线） |

首次安装中断时，再次运行同一命令会按原记录继续。

| 项目 | 路径或值 |
| --- | --- |
| 服务 | `node-manager-hub.service`（非 root 动态用户运行） |
| 程序 | `/opt/node-manager-hub/monitor-hub` |
| 数据库 | `/var/lib/node-manager-hub/hub.db` |
| 监听 | `127.0.0.1:9911`，只对本机开放 |
| 管理入口 | `https://hub.example.com/admin/` |

安装后本机多出 `nodehelm-hub` 命令，以后运行 `sudo nodehelm-hub` 即可打开菜单进行更新和维护，卸载时一并删除。安装不会改动同机的原 monitor 服务。

### 离线或手动安装

连不上 GitHub 时，把 [GitHub Releases](https://github.com/white-u/nodehelm/releases) 中对应架构的 `node-manager-*.tar.gz` 和 `nodehelm.sh` 传到服务器，运行 `sudo sh nodehelm.sh --package node-manager-x86_64-unknown-linux-musl.tar.gz`。

也可以不用入口脚本，解压后直接调用安装器（这样不会安装 `nodehelm-hub` 命令，之后运行一次 `nodehelm.sh update` 即可补上），`--binary` 必须是绝对路径：

```sh
tar xzf node-manager-$(uname -m)-unknown-linux-musl.tar.gz
cd node-manager
sha256sum --check sha256sums.txt
sudo sh install-hub.sh --binary "$PWD/monitor-hub" \
  --sha256 "$(sha256sum monitor-hub | cut -d' ' -f1)" \
  --site https://hub.example.com
```

在线下载时脚本按发布的 `sha256sums.txt` 校验发布包，解压后再校验包内文件。校验文件与程序来自同一发布，只能发现下载损坏；需要防篡改时，另行核对发布来源。

## 3. 配置 HTTPS 反向代理

后台只监听本机，由你自己的反向代理提供 HTTPS，把 `https://hub.example.com` 转发到 `http://127.0.0.1:9911`。无论用哪种代理，都要满足下面五项：

| 要求 | 不满足时的现象 |
| --- | --- |
| 转发 WebSocket（`Upgrade`、`Connection` 头），读写超时不低于 150 秒，关闭缓冲与缓存 | 实时数据不刷新、节点周期性掉线，握手返回 400 |
| 请求体上限不低于 8 MiB | 备份导入、主题上传返回 413（Nginx 默认只有 1 MB） |
| 设置 `X-Forwarded-Proto: https`，并用真实对端地址覆盖 `X-Forwarded-For`，不能透传用户自填的值 | 登录 Cookie 缺少安全标记；登录限流把所有访客算作同一来源 |
| 放行 GET、POST、PUT、DELETE | 后台只能读不能写 |
| 不记录 Authorization、Cookie 和请求体，不缓存 `/api/` | 凭据泄露到日志，或页面数据错乱 |

常见选择：

- **Caddy**：自动申请证书，WebSocket 和转发头默认正确，配置最简单。
- **Nginx / 宝塔**：需要自行补齐上表各项，特别是请求体上限和 `X-Forwarded-Proto`。
- **Cloudflare Tunnel**：不用开放入站端口，也不用自备证书，域名须托管在 Cloudflare。启用 WAF 或 Access 时，节点访问的 `/api/management-agent/`、`/api/agent/`、`/agent/`、`/management-files/` 和 `/install.sh` 须放行；SSL/TLS 使用 Full (strict)。节点请求的客户端标识是 `NodeManager/1`，若被拦截返回 403，在安全事件里放行。

节点只接受公共 CA 签发的有效证书，不支持跳过校验。配好后，浏览器能打开 `https://hub.example.com/admin/` 即表示链路已通。

## 4. 首次登录与启用服务管理

1. 打开 `https://hub.example.com/admin/`，用安装时显示的应急密码登录。
2. 在 GitHub 创建 OAuth App，回调地址填 `https://hub.example.com/api/auth/github/callback`。
3. 在后台设置中填入 Client ID、Client Secret 和允许登录的 GitHub 账号，退出后验证 GitHub 登录。
4. 进入「服务管理」，点击顶部「启用服务管理」，只需一次。

应急入口保留，不要删除；密码不要贴到聊天或工单里。遗失时在后台主机重置，新密码只显示在当前终端，所有已登录会话退出：

```sh
sudo nodehelm-hub reset-password
```

## 5. 接入节点

每台 VPS 先装监控 Agent 成为节点，再装服务管理组件。两条命令都由后台生成，在 VPS 上以 root 执行。

1. 后台添加节点，复制监控 Agent 安装命令到 VPS 执行，等待节点在线。
2. 「服务管理」→ 在左侧列表选择该节点（「未接入」筛选下）→「接入管理」→「安装并接入此节点」，复制命令到 VPS 执行。
3. 命令返回成功后，点「刷新此节点」，确认管理在线。
4. 按需安装 Snell、singbox、realm 转发核心或启用流量与访问控制，再新增实例或规则。

多台机器可用节点页的「批量添加」：同一条命令在窗口期内发给所有机器执行（例如 `for h in node1 node2; do ssh root@$h '命令'; done`），每台自动换取自己的令牌。

接入命令形如 `curl -fsS https://你的域名/management-files/enroll.sh | sh -s -- <登记码>`：后台生成的脚本写入本后台地址和 `install.py` 的校验值，下载后先校验再执行，校验不符即停止；登记码作为参数传入，不出现在网址和代理日志中。登记码一次性使用，10 分钟内有效，过期后在同一节点重新生成即可。登记码由页面自动填入，后台凭它确定节点；后台核对执行命令的机器与该节点监控 Agent 所在机器的开机标识（boot ID）是否一致，不一致即拒绝并说明命令所属节点，防止把 A 节点的命令误装到 B 机器；该节点监控 Agent 不在线时跳过这项核对。被拒绝后改用正确的命令直接重试即可。在终端执行时，后台更新包、监控 Agent 和组件文件的下载会显示进度。组件安装在 `/opt/node-manager`，服务名 `node-manager-agent`；节点主动通过 HTTPS 轮询后台，不开放入站端口。

接入后节点上多出 `nodehelm` 命令。`sudo nodehelm` 打开节点菜单：升级、日志（含管理组件与监控 Agent 运行状态）、换绑、卸载；操作中断后再运行一次 `sudo nodehelm` 会先自动完成。

换绑（`sudo nodehelm rebind`）先输入后台地址。地址属于本节点当前的后台时（后台换了域名），只改地址，监控 Agent 一并改到新地址；否则再输入后台为该节点生成的接入码，接入成功后才替换原绑定。实例和配置都保留。

### 监控 Agent 下载

[GitHub Releases](https://github.com/white-u/nodehelm/releases) 的后台二进制内嵌了 x86_64 和 aarch64 两种 Linux 监控 Agent。后台离线包也包含同样的二进制。执行面板生成的命令时，安装器按节点架构从你的后台下载 `/agent/x86_64` 或 `/agent/aarch64`，节点只需能访问后台。

如果节点下载二进制不稳定，可先在能访问后台的机器上下载对应架构的文件，传到节点，再给面板生成的安装或升级命令加上 `--binary /path/to/monitor-agent`。如果下载返回 404 并提示后台构建未包含 Agent，请使用正式发布的后台，或按[开发文档](DEVELOPMENT.md#监控-agent)准备嵌入产物。

## 6. 更新与回退

所有更新都由人在机器上执行命令，后台不会向节点推送程序。先更新后台，再更新节点组件；业务核心在页面内单独升级。更新后台或组件不会重启节点上的业务实例。

| 层 | 更新方式 | 失败时 |
| --- | --- | --- |
| 后台 | 后台主机上 `sudo nodehelm-hub update` | 自动回退到原程序 |
| 节点管理组件和监控 Agent | 节点上 `sudo nodehelm upgrade` | 组件自动回退；Agent 保留原版本 |
| 业务核心 | 服务管理 → 选择模块 → 实例列表上方「升级核心」 | 自动恢复原核心；模块维护可显式回退 |

后台更新后，「更新」页的 agent 一栏列出需要升级的节点。未接入服务管理的节点可直接使用该栏给出的升级命令。[监控 Agent 下载](#监控-agent-下载)

更新后台：先核对发布的校验清单，已是最新会直接退出，不下载发布包；否则先做更新前备份，再切换并检查新程序，失败自动回退；完成后删除这份备份。还没有 `nodehelm-hub` 命令时，用安装时的同一条命令，已安装时它显示菜单。后台「更新」页提供命令的复制按钮。

更新节点：后台「更新」页的「管理组件」一栏列出组件与后台不一致的节点，在这些节点上执行 `sudo nodehelm upgrade`。更新后台后应立即升级全部节点：后台不保证兼容旧版组件的上报，旧组件可能拒绝新配置或无法上报状态。

多台节点可在源码仓库中用 `scripts/upgrade-nodes.sh root@node1 root@node2` 逐台 SSH 执行，遇到失败即停。组件升级同样在完成后删除升级前备份。

后台与节点协议版本不一致时，节点仍显示在线，但页面提示不兼容并暂停下发操作；升级该节点组件即可恢复。

## 7. 后台维护与卸载

在后台主机运行 `sudo nodehelm-hub` 打开菜单，也可以直接带命令：

| 命令 | 作用 |
| --- | --- |
| `update` | 更新到最新版本 |
| `logs` | 服务状态、本机 HTTP 检查和最近 100 行日志，应急密码会被隐藏 |
| `reset-password` | 重置应急密码，所有会话退出 |
| `uninstall` | 卸载并删除全部数据：数据库、密钥、主题、维护记录、服务器上的备份和本命令；默认不卸载，需按 `y` 确认 |

更新或卸载中断后，再运行一次 `sudo nodehelm-hub` 会先自动完成，不要手工删除恢复记录。

备份与恢复在后台「数据」页进行，下载的文件离开服务器才算灾备。恢复保留节点的服务管理绑定：节点在下一次轮询（约 5 秒）自动重连并重新上报配置，不需要重新接入；节点上的实例和流量统计规则不受后台恢复影响。网页备份不含服务管理密钥，这不影响重连。

恢复会替换当前数据，先做一次现状备份。恢复后需要重新登录；服务管理的操作记录、端口每小时流量历史和未使用的接入码被清除。以下节点仍需重新接入：备份之后重新接入过的节点（凭据已更换），以及备份时正处于卸载中的节点。

迁移到新服务器：在旧后台「数据」页下载备份，新服务器用同一域名安装后台并恢复，再把域名的反向代理指向新服务器，节点会自动连上新后台。要连同操作记录和端口每小时流量历史一起搬，可改为整库搬迁：新服务器先装同版本后台、配好反向代理和证书，再停掉两边的 `node-manager-hub`，把旧服务器 `/var/lib/node-manager-hub/` 下的 `hub.db`、`hub.db.management.key` 和 `themes/` 原样复制过去（属主 `nobody:nogroup`），启动新后台，然后切换域名解析；旧后台保持停止，确认无误后再卸载。旧后台卸载时提示的接入节点数来自它自己的数据库，这时节点已在新后台，可直接按 `y` 确认，卸载只删除本机的后台文件。更换域名时，先在后台设置里改为新地址，再在每台节点运行 `sudo nodehelm rebind` 输入新地址。维护工具随本机安装的版本保存在 `/opt/node-manager-hub/tools`，恢复和卸载都不需要访问 GitHub。

卸载顺序：先卸载全部节点（见下一节），再卸载后台。仍有节点接入时，`uninstall` 会提示数量，并拒绝无人值守的 `--yes`。以下内容不在卸载范围内，需要时自行处理：反向代理配置与证书、你下载到本地的网页备份、同机的原 monitor 服务。

## 8. 节点卸载

| 方式 | 在哪操作 | 清理范围 |
| --- | --- | --- |
| 模块卸载 | 服务管理 → 选择节点模块 → 模块维护 | 该模块全部实例、核心和关联流量统计规则 |
| 全部卸载此节点 | 服务管理 → 节点 → 节点管理 | 全部受管实例、核心、流量统计规则与运行时、管理组件和 `nodehelm` 命令；进度保存在后台，中断可继续 |
| 节点上卸载 | 节点上 `sudo nodehelm uninstall` | 同上，不经过后台；中断后重新运行即继续。之后在后台撤销管理绑定并删除节点 |
| 紧急撤销授权 | 服务管理 → 节点 | 只撤管理凭据，业务服务继续运行 |
| 卸载监控 Agent | 节点上执行后台删除节点对话框给出的命令 | 只删监控 Agent |

完整移除一台节点：先「全部卸载此节点」，再卸载监控 Agent，最后在后台删除节点。

收尾阶段卡住时查看：

```sh
sudo systemctl status node-manager-cleanup.service
sudo journalctl -u node-manager-cleanup.service -n 50 --no-pager
```

后台无法使用时用节点上卸载。只想停止受管理、保留业务实例时，运行 `sudo python3 /opt/node-manager/agent.py unlink` 解绑，再运行 `sudo python3 /opt/node-manager/install.py uninstall` 移除轮询服务。

## 9. 后台机器同时作为节点

后台主机也可以装监控 Agent 和服务管理组件，按第 5 节正常接入即可。三者的目录、服务和本机命令互不重叠：后台用 `nodehelm-hub`，节点用 `nodehelm`。

- 业务端口不能与后台本机端口（默认 9911）和反向代理的 80/443 相同，新建实例时会提示“监听端口已被占用”。
- 本机组件经公网域名连回后台。个别云厂商不支持访问自己的公网 IP，此时用 Cloudflare 代理或 Tunnel。
- 更新后台不会重启本机的业务实例和 Agent。
- 卸载时先在网页「全部卸载此节点」，再卸载后台；顺序反了，本机组件会停在收尾阶段，需要先恢复后台。

## 10. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 打不开 `/admin/` | 运行 `sudo nodehelm-hub logs` 看服务状态和本机检查；确认代理指向本机端口、证书有效 |
| 实时数据不刷新，节点周期性掉线 | 代理未转发 WebSocket 或超时太短，见第 3 节 |
| 备份导入、主题上传返回 413 | 代理请求体上限不足 8 MiB |
| 「添加节点」不可用 | 用 IP 或明文 HTTP 打开了后台；改用 HTTPS 域名访问 |
| 节点日志提示证书无效 | 证书不是公共 CA 签发或已过期；节点不信任自签证书 |
| 节点安装时 403 | CDN 或 WAF 拦截了 `NodeManager/1` 请求，检查安全事件与放行规则 |
| 管理离线 | 节点上 `sudo nodehelm logs`，再检查 VPS 到后台的 HTTPS |
| 登记凭据过期 | 在同一节点重新生成安装命令，原待登记身份保留 |
| 页面提示组件不兼容 | 在该节点运行 `sudo nodehelm upgrade` |
| 卸载已暂停 | 先看日志处理原因，再点「继续卸载」 |
| 流量与访问控制提示受管表缺失 | 核实是否被 `flush ruleset`，再执行 `python3 /opt/node-manager/pm.py repair --confirm-checkpoint-loss` |
| 后台更新中断 | 再运行一次 `sudo nodehelm-hub` |
| 节点操作中断 | 节点上再运行一次 `sudo nodehelm` |

不要通过关闭证书校验绕过问题。更细的恢复流程见 [服务管理与恢复](NODE_MANAGEMENT_DEPLOY.md)。
