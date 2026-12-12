import { useEffect, useRef, useState } from "react"
import { CalendarClock, Copy, Download, ChevronRight, Layers, Pencil, Plus, Server, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { TrafficHistory } from "@/components/TrafficHistory"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, inGroup, type Node } from "@/lib/api"
import { bytes, FOREVER, money, uptime } from "@/lib/format"
import { useDragOrder, DragHandle, copy, Command, ConfirmDialog } from "@/features/shared/controls"
import { flag, Addresses, searchNodes, useGroupFilter, GroupFilter, NodeSearch, nameText } from "@/features/nodes/NodeControls"
import { GroupDialog, CreateNode, NodeForm } from "@/features/nodes/NodeForms"
import { uninstallCommand, useRegisterWindow, RegisterDialog, InstallDialog } from "@/features/nodes/AgentInstall"
import { useSettings } from "@/features/settings/GeneralSettings"

// Traffic turns a subdued orange at the alert threshold and a subdued red once
// the allowance is used up, so the table agrees with the alerts. With alerts
// off, the threshold's default of 80 % still marks a node running short.
function trafficTone(n: Node, warnAt: number) {
  if (n.traffic_limit <= 0) return ""
  if (n.month_used >= n.traffic_limit) return "text-over"
  return n.month_used * 100 >= n.traffic_limit * warnAt ? "text-near" : ""
}

export function Nodes({ nodes, refresh, site, refusal }: { nodes: Node[]; refresh: () => void; site: string; refusal: string }) {
  const warnAt = Number(useSettings().s?.notify_traffic) || 80
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<Node | null>(null)
  const [billing, setBilling] = useState<Node | null>(null)
  const [trafficHistory, setTrafficHistory] = useState<Node | null>(null)
  const [installing, setInstalling] = useState<Node | null>(null)
  const [registering, setRegistering] = useState(false)
  const reg = useRegisterWindow()
  const [deleting, setDeleting] = useState<Node | null>(null)
  const [removing, setRemoving] = useState(false)
  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  const [grouping, setGrouping] = useState(false)
  // A new node lands last, a hundred rows down on a large fleet, so it is
  // brought into view once the list carries it. A filter hiding it cancels the
  // scroll rather than leaving one to fire when the filter is cleared.
  const added = useRef<number | null>(null)
  const drag = useDragOrder(nodes, "nodes", refresh)
  const visible = inGroup(searchNodes(drag.order, query), group)
  useEffect(() => {
    if (added.current === null || !nodes.some((n) => n.id === added.current)) return
    document.querySelector(`tbody tr[data-id="${added.current}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" })
    added.current = null
  })
  const searching = query.trim() !== "" || group !== "all"
  const uninstall = refusal ? "" : uninstallCommand(site)

  async function remove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/nodes/${deleting.id}`, { method: "DELETE" })
      toast.success("已删除")
      setDeleting(null)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">节点</h1>
      {refusal && <p className="text-sm text-muted-foreground">{refusal}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2 max-[360px]:[&>button]:gap-1 max-[360px]:[&>button]:px-2">
        <div className="mr-auto flex w-full gap-2 sm:w-auto">
          <NodeSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none" value={query} onChange={setQuery} />
          <GroupFilter nodes={nodes} value={group} onChange={setGroup} className="w-32" />
        </div>
        <Button variant="outline" disabled={!nodes.length} onClick={() => setGrouping(true)}>
          <Layers /> 分组
        </Button>
        {/* An open window is visible from the list itself, so nobody has to
            remember they left one open. */}
        <Button variant="outline" disabled={!!refusal} onClick={() => { reg.sync(); setRegistering(true) }}>
          <Server /> 批量添加{reg.left > 0 && ` · ${Math.ceil(reg.left / 60)} 分`}
        </Button>
        <Button disabled={!!refusal} onClick={() => setCreating(true)}>
          <Plus /> 添加节点
        </Button>
      </div>

      <Card className="overflow-hidden p-0">
        <Table role="table" className="max-lg:block max-lg:[&_tbody]:block">
          <TableHeader role="rowgroup" className="max-lg:sr-only">
            <TableRow role="row">
              <TableHead className="w-[24%] pl-4">名称</TableHead>
              <TableHead className="w-[19%]">IP 地址</TableHead>
              <TableHead className="w-[10%]">状态</TableHead>
              <TableHead className="w-[19%]">本期流量</TableHead>
              <TableHead>价格 / 到期</TableHead>
              <TableHead className="pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody role="rowgroup">
            {visible.map((n) => {
              const row = drag.row(n.id)
              const tone = trafficTone(n, warnAt)
              return (
                <TableRow role="row" key={n.id} {...row} className={`${row.className} max-lg:grid max-lg:grid-cols-12 max-lg:items-center max-lg:gap-x-2 max-lg:gap-y-2 max-lg:p-3 max-lg:[&>td]:p-0 lg:[&>td]:py-3`}>
                  <TableCell role="cell" className="pl-4 whitespace-normal wrap-anywhere max-lg:col-span-8">
                    <div className="flex items-center gap-2">
                      <DragHandle {...drag.handle(n.id)} name={n.name} disabled={searching}
                        title={searching ? "清空搜索和分组筛选后可拖动排序" : undefined} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-semibold">
                          {n.country && <span className="shrink-0" title={n.country_pin ? `${n.country} · 手动指定` : n.country} role="img" aria-label={n.country}>{flag(n.country)}</span>}
                          <span className="min-w-0">{nameText(n.name)}</span>
                        </div>
                        {n.group && <div className="mt-0.5 text-xs text-muted-foreground">{n.group}</div>}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell role="cell" className="max-lg:col-span-full max-lg:row-start-2">
                    <Addresses list={n.addresses ?? []} />
                  </TableCell>
                  <TableCell role="cell" className="text-xs whitespace-normal max-lg:col-span-4 max-lg:col-start-9 max-lg:row-start-1 max-lg:text-right">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={`size-1.5 rounded-full ${n.online ? "bg-ok" : "bg-muted-foreground"}`} />
                      {n.online ? "在线" : "离线"}
                    </span>
                    {!n.public && <div className="text-muted-foreground">不公开</div>}
                    {!n.online && n.last_seen_ago !== null && n.last_seen_ago >= 60 && (
                      <div className="tnum text-muted-foreground">{uptime(n.last_seen_ago)}</div>
                    )}
                  </TableCell>
                  <TableCell role="cell" className="tnum whitespace-normal max-lg:col-span-full">
                    <button type="button" aria-label="历史" aria-describedby={`usage-${n.id}`} title="查看流量历史" onClick={() => setTrafficHistory(n)}
                      className="group flex min-h-11 w-full items-center gap-2 rounded text-left text-[13px]">
                      <span className="min-w-0 flex-1">
                        <span id={`usage-${n.id}`} className="group-hover:underline">
                          <span className={`whitespace-nowrap ${tone}`}>{bytes(n.month_used, undefined, n.traffic_base)}</span>{" "}
                          <span className="whitespace-nowrap text-xs text-muted-foreground">/ {n.traffic_limit > 0 ? bytes(n.traffic_limit, undefined, n.traffic_base) : FOREVER}</span>
                        </span>
                        {n.traffic_limit > 0 && (
                          <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-muted">
                            <span className={`block h-full rounded-full bg-current ${tone}`} style={{ width: `${Math.min(100, n.month_used / n.traffic_limit * 100)}%` }} />
                          </span>
                        )}
                      </span>
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                  </TableCell>
                  <TableCell role="cell" className="tnum whitespace-normal wrap-anywhere max-lg:col-span-4">
                    {n.price > 0 ? money(n.price, n.currency) : "免费"}
                    <div className="text-xs text-muted-foreground">{n.expires_at || FOREVER}</div>
                  </TableCell>
                  <TableCell role="cell" className="text-right whitespace-nowrap max-lg:col-span-8 max-lg:[&_button]:size-11 max-[360px]:[&_button]:size-10!">
                    <Button variant="ghost" size="icon" disabled={!!refusal} onClick={() => setInstalling(n)} title="安装 Agent" aria-label="安装 Agent">
                      <Download />
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => setEditing(n)} title="编辑节点" aria-label="编辑节点">
                      <Pencil />
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => setBilling(n)} title="续费设置" aria-label="续费设置">
                      <CalendarClock />
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => setDeleting(n)} title="删除节点" aria-label="删除节点">
                      <Trash2 className="text-destructive" />
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
            {nodes.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  还没有节点，请点击「添加节点」
                </TableCell>
              </TableRow>
            )}
            {searching && nodes.length > 0 && !visible.length && (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  没有匹配的节点
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      {creating && (
        <CreateNode
          onClose={() => setCreating(false)}
          onSaved={(id) => { added.current = id; refresh() }}
        />
      )}
      {editing && (
        <NodeForm
          node={editing}
          nodes={nodes}
          onClose={() => setEditing(null)}
          onSaved={refresh}
        />
      )}
      {grouping && <GroupDialog nodes={drag.order} onClose={() => setGrouping(false)} onSaved={refresh} />}
      {billing && (
        <NodeForm node={billing} nodes={nodes} initialTab="billing" onClose={() => setBilling(null)} onSaved={refresh} />
      )}
      {trafficHistory && <TrafficHistory node={trafficHistory} onClose={() => setTrafficHistory(null)} />}
      {registering && <RegisterDialog site={site} reg={reg} onClose={() => { setRegistering(false); refresh() }} />}

      {installing && (
        <InstallDialog
          node={installing}
          site={site}
          onClose={() => setInstalling(null)}
          onRotated={refresh}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`删除节点「${deleting.name}」？`}
          description="历史指标、流量记录和凭证一并删除，不可恢复。"
          confirmLabel="删除节点"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        >
          {/* Deleting the node leaves the agent running on the machine, retrying
              with a token the hub no longer accepts. */}
          {uninstall && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-sm font-medium">卸载 agent</Label>
                <Button variant="ghost" size="sm" onClick={() => copy(uninstall)}>
                  <Copy className="size-4" /> 复制
                </Button>
              </div>
              <Command>{uninstall}</Command>
              <p className="text-xs text-muted-foreground">
                在这台机器上以 root 执行，停止 agent，删除二进制、env 文件和服务文件。
              </p>
            </div>
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
