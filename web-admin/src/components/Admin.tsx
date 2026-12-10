import { Management } from "@/features/services/Management"
import { ArrowUpCircle, Bell, Database, Network, Palette, Radio, Route, Server, Settings, Shield } from "lucide-react"

import { behind, outdatedAgents, type Node } from "@/lib/api"
import { Nodes } from "@/features/nodes/Nodes"
import { Ping, ROUTE } from "@/features/monitoring/Ping"
import { Links } from "@/features/links/Links"
import { Themes } from "@/features/settings/Themes"
import { SettingsTab } from "@/features/settings/GeneralSettings"
import { Notify } from "@/features/settings/Notifications"
import { useVersions, Security, Data, Update } from "@/features/settings/Maintenance"

// Each area is its own route rather than a tab, so a page can be linked to and a
// reload returns to the same section.
const ADMIN_SECTIONS = [
  { path: "/admin/nodes", label: "节点", icon: Server },
  { path: "/admin/manage", label: "服务管理", icon: Server },
  { path: "/admin/ping", label: "延迟", icon: Radio },
  { path: "/admin/route", label: "路由", icon: Route },
  { path: "/admin/links", label: "链路", icon: Network },
  { path: "/admin/notify", label: "通知", icon: Bell },
  { path: "/admin/data", label: "数据", icon: Database },
  { path: "/admin/themes", label: "主题", icon: Palette },
  { path: "/admin/security", label: "安全", icon: Shield },
  { path: "/admin/settings", label: "设置", icon: Settings },
  { path: "/admin/update", label: "更新", icon: ArrowUpCircle },
] as const

export function Admin({
  path,
  go,
  registerLeaveGuard,
  nodes,
  refresh,
  site,
  refusal,
  reloadMe,
}: {
  path: string
  go: (to: string) => void
  registerLeaveGuard: (guard: () => Promise<boolean>) => () => void
  nodes: Node[]
  refresh: () => void
  site: string
  refusal: string
  reloadMe: () => void
}) {
  const { versions, reload } = useVersions()
  // One dot for both; the page separates them. Absent when switched off on that
  // page, or when the lookup failed and the page has nothing to say.
  const updates =
    !!versions?.notice
    && (behind(versions.hub, versions.hub_latest) || outdatedAgents(nodes, versions.agent_latest).length > 0)
  return (
    <div className="flex flex-col gap-6 md:flex-row">
      <nav className="flex gap-1 overflow-x-auto pb-1 md:w-44 md:shrink-0 md:flex-col md:overflow-visible md:pb-0">
        {ADMIN_SECTIONS.map(({ path: to, label, icon: Icon }) => {
          const active = path === to
          return (
            <button
              key={to}
              onClick={() => go(to)}
              aria-current={active ? "page" : undefined}
              className={`flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-all ${
                active ? "bg-primary/10 font-medium text-primary shadow-xs ring-1 ring-primary/20" : "text-muted-foreground hover:bg-card hover:text-foreground"
              }`}
            >
              <Icon className="size-4" />
              {label}
              {to === "/admin/update" && updates && (
                <span className="ml-1 size-1.5 shrink-0 rounded-full bg-primary md:ml-auto" title="有新版本" />
              )}
            </button>
          )
        })}
      </nav>

      <div className="min-w-0 flex-1">
        {path === "/admin/manage" ? (
          <Management nodes={nodes} registerLeaveGuard={registerLeaveGuard} />
        ) : path === "/admin/ping" ? (
          <Ping key="ping" nodes={nodes} />
        ) : path === "/admin/route" ? (
          <Ping key="route" nodes={nodes} kind={ROUTE} />
        ) : path === "/admin/links" ? (
          <Links nodes={nodes} registerLeaveGuard={registerLeaveGuard} />
        ) : path === "/admin/notify" ? (
          <Notify nodes={nodes} refresh={refresh} />
        ) : path === "/admin/data" ? (
          <Data />
        ) : path === "/admin/themes" ? (
          <Themes />
        ) : path === "/admin/security" ? (
          <Security site={site} />
        ) : path === "/admin/settings" ? (
          <SettingsTab onSaved={reloadMe} />
        ) : path === "/admin/update" ? (
          <Update versions={versions} reload={reload} nodes={nodes} site={site} refusal={refusal} />
        ) : (
          <Nodes nodes={nodes} refresh={refresh} site={site} refusal={refusal} />
        )}
      </div>
    </div>
  )
}
