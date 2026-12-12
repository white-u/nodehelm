import { useCallback, useEffect, useRef, useState } from "react"
import { Pencil, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, inGroup, type Node, type PingTask } from "@/lib/api"
import { useDragOrder, DragHandle, Picker, Field, OptionRow, ConfirmDialog } from "@/features/shared/controls"
import { searchNodes, useGroupFilter, GroupFilter, NodeSearch, NodePicker, nameText } from "@/features/nodes/NodeControls"

// Latency probes and route tasks are managed alike: a target, an interval and
// the nodes that run it. A route task also says whether its changes notify.
type Task = PingTask & { notify?: boolean }

export type Kind = {
  path: "ping-tasks" | "route-tasks"
  noun: string
  title: string
  // The interval is stored in seconds and entered in `scale` seconds.
  scale: number
  unit: string
  min: number
  max: number
  fallback: number
  notify: boolean
  empty: string
  deleted: string
}

export const PING: Kind = {
  path: "ping-tasks", noun: "监控", title: "延迟监控", scale: 1, unit: "s", min: 5, max: 3600, fallback: 60,
  notify: false, empty: "还没有延迟监控。每个节点独立 TCP 连接目标端口并上报耗时。",
  deleted: "该监控及其历史延迟记录一并删除，不可恢复。",
}

export const ROUTE: Kind = {
  path: "route-tasks", noun: "任务", title: "路由任务", scale: 60, unit: " 分钟", min: 10, max: 1440, fallback: 1800,
  notify: true, empty: "还没有路由任务。节点按间隔对目标做 TCP 路由追踪，结果在节点详情的「路由」中查看。",
  deleted: "该任务及其 7 天内的路由记录一并删除，不可恢复。",
}

const every = (k: Kind, t: { interval: number }) => `${t.interval / k.scale}${k.unit}`

// One probe per row, with the target and interval that tell two of a name apart.
function ProbePicker({ kind, tasks, chosen, onPick }: {
  kind: Kind
  tasks: Task[]
  chosen: Set<number>
  onPick: (list: Task[], on: boolean) => void
}) {
  const [query, setQuery] = useState("")
  const needle = query.trim().toLowerCase()
  return (
    <Picker
      visible={needle ? tasks.filter((t) => `${t.name} ${t.target}`.toLowerCase().includes(needle)) : tasks}
      chosen={chosen}
      onPick={onPick}
      toolbar={<NodeSearch className="min-w-0 flex-1 basis-32" value={query} onChange={setQuery} placeholder="名称/目标" label={`搜索${kind.noun}`} />}
      empty={tasks.length ? `没有匹配的${kind.noun}` : `还没有${kind.title}，先点「添加${kind.noun}」`}
      listClass="grid-cols-1"
      title={(t) => `${t.name} · ${t.target}`}
    >
      {(t) => <>
        <span className="min-w-0 flex-1 truncate">{t.name}</span>
        <span className="tnum max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">{t.target}</span>
        <span className="tnum w-14 shrink-0 text-right text-xs text-muted-foreground">{every(kind, t)}</span>
      </>}
    </Picker>
  )
}

function PingForm({ kind, task, nodes, onClose, onSaved }: {
  kind: Kind
  task: Partial<Task>
  nodes: Node[]
  onClose: () => void
  onSaved: () => void
}) {
  const [form, setForm] = useState(task)
  // Text until saved, so the box can be emptied and retyped.
  const [every, setEvery] = useState(String((task.interval ?? kind.fallback) / kind.scale))
  const [saving, setSaving] = useState(false)
  // The assignments as the hub holds them, as far as this dialog can tell: those
  // loaded, plus any node that registers while it is open, which an auto_join
  // probe takes at once. Shown ticked, so unticking one removes it.
  const base = useRef(task.nodes ?? [])
  const seen = useRef(new Set(nodes.map((n) => n.id)))
  useEffect(() => {
    const fresh = nodes.filter((n) => !seen.current.has(n.id)).map((n) => n.id)
    for (const id of fresh) seen.current.add(id)
    if (!task.auto_join || !fresh.length) return
    base.current = [...base.current, ...fresh]
    setForm((f) => ({ ...f, nodes: [...(f.nodes ?? []), ...fresh] }))
  }, [nodes, task.auto_join])
  const chosen = new Set(form.nodes)
  // Counted against the live list: `form.nodes` can still name a node deleted
  // since the probes were loaded.
  const chosenCount = nodes.filter((n) => chosen.has(n.id)).length

  const pick = (list: Node[], on: boolean) =>
    setForm((f) => {
      const next = new Set(f.nodes)
      for (const n of list) {
        if (on) next.add(n.id)
        else next.delete(n.id)
      }
      return { ...f, nodes: [...next] }
    })

  async function save() {
    if (!form.name?.trim() || !form.target?.trim()) return toast.error("请填写名称和目标")
    const entered = Number(every)
    if (!Number.isInteger(entered) || entered < kind.min || entered > kind.max)
      return toast.error(`间隔要填 ${kind.min}–${kind.max} 之间的整数${kind.scale === 1 ? "秒" : "分钟"}`)
    const interval = entered * kind.scale
    setSaving(true)
    try {
      // `base` limits the save to what was ticked or unticked here; a node that
      // joined through auto_join while the dialog was open keeps its assignment.
      const body = { ...form, interval, ...(task.id ? { base: base.current } : {}) }
      await api(`/${kind.path}`, { method: "POST", body: JSON.stringify(body) })
      toast.success("已保存，正在下发")
      onClose()
      onSaved()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{task.id ? `编辑${kind.noun}` : `添加${kind.noun}`}</DialogTitle>
        </DialogHeader>
        <form noValidate className="contents" onSubmit={(e) => { e.preventDefault(); save() }}>
          <div className="space-y-6">
            {/* On a phone the name takes the first row and the target shares the
                second with the interval, so the tab order matches the screen. */}
            <section className="grid grid-cols-[1fr_6rem] gap-4 sm:grid-cols-[1fr_1.4fr_6rem]">
              <Field label="名称" className="col-span-full sm:col-span-1">
                {/* A new monitor starts empty, so the cursor belongs here;
                    editing an existing one starts with nothing selected. */}
                <Input autoFocus={!task.id} maxLength={64} value={form.name ?? ""} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Cloudflare" />
              </Field>
              <Field label="目标地址" hint="host:port，每个节点各自 TCP 连接">
                <Input value={form.target ?? ""} onChange={(e) => setForm({ ...form, target: e.target.value })} placeholder="1.1.1.1:443" />
              </Field>
              <Field label={kind.scale === 1 ? "间隔（秒）" : "间隔（分钟）"} hint={`${kind.min}–${kind.max}`}>
                <Input type="number" min={kind.min} max={kind.max} value={every} onChange={(e) => setEvery(e.target.value)} />
              </Field>
            </section>
            <section className="space-y-3 border-t pt-5">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-medium">运行节点</h3>
                <span className="tnum text-xs text-muted-foreground">已选 {chosenCount} / {nodes.length}</span>
              </div>
              <NodePicker nodes={nodes} chosen={chosen} onPick={pick} />
              <OptionRow title="新节点自动加入" hint={`以后添加的节点自动运行此${kind.noun}`} toggle>
                <Switch checked={!!form.auto_join} onCheckedChange={(v) => setForm({ ...form, auto_join: v })} />
              </OptionRow>
              {kind.notify && (
                <OptionRow title="变化通知" hint="线路降级或恢复时发送通知" toggle>
                  <Switch checked={!!form.notify} onCheckedChange={(v) => setForm({ ...form, notify: v })} />
                </OptionRow>
              )}
            </section>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" disabled={saving}>保存</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// One node's probes, ticked from the node's side. Saves only what changed from
// the list it opened with, as PingForm does for a probe's nodes.
function NodeProbesForm({ kind, node, tasks, onClose, onSaved }: {
  kind: Kind
  node: Node
  tasks: Task[]
  onClose: () => void
  onSaved: () => void
}) {
  const [base] = useState(() => tasks.filter((t) => t.nodes.includes(node.id)).map((t) => t.id))
  const [chosen, setChosen] = useState(() => new Set(base))
  const [saving, setSaving] = useState(false)
  // Taken from the live list: `chosen` can still hold a probe deleted since the
  // dialog opened, which the list no longer shows to untick.
  const ticked = tasks.filter((t) => chosen.has(t.id)).map((t) => t.id)

  const pick = (list: Task[], on: boolean) =>
    setChosen((c) => {
      const next = new Set(c)
      for (const t of list) {
        if (on) next.add(t.id)
        else next.delete(t.id)
      }
      return next
    })

  async function save() {
    setSaving(true)
    try {
      await api(`/nodes/${node.id}/${kind.path}`, { method: "PUT", body: JSON.stringify({ tasks: ticked, base }) })
      toast.success("已保存，正在下发")
      onClose()
      onSaved()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="break-all">「{node.name}」的{kind.title}</DialogTitle>
        </DialogHeader>
        <form noValidate className="contents" onSubmit={(e) => { e.preventDefault(); save() }}>
          {/* min-w-0: as a grid item the list would otherwise grow to its
              widest target and push the dialog past a phone's edge. */}
          <section className="min-w-0 space-y-3">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-medium">运行的{kind.noun}</h3>
              <span className="tnum text-xs text-muted-foreground">已选 {ticked.length} / {tasks.length}</span>
            </div>
            <ProbePicker kind={kind} tasks={tasks} chosen={chosen} onPick={pick} />
          </section>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" disabled={saving}>保存</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// The probes seen from the nodes: one row per node, so a machine's whole set is
// read and edited in one place.
function PingByNode({ kind, nodes, tasks, reload }: { kind: Kind; nodes: Node[]; tasks: Task[]; reload: () => void }) {
  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  const [editing, setEditing] = useState<Node | null>(null)
  const visible = inGroup(searchNodes(nodes, query), group)
  const owned = new Map(nodes.map((n) => [n.id, [] as Task[]]))
  for (const t of tasks) for (const id of t.nodes) owned.get(id)?.push(t)

  return (
    <>
      <div className="flex gap-2">
        <NodeSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none" value={query} onChange={setQuery} />
        <GroupFilter nodes={nodes} value={group} onChange={setGroup} className="w-32" />
      </div>
      <Card className="overflow-hidden p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-[30%]">节点</TableHead>
              <TableHead>{kind.noun}</TableHead>
              <TableHead className="w-0 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((n) => {
              const mine = owned.get(n.id) ?? []
              const names = mine.map((t) => t.name).join("、")
              return (
                <TableRow key={n.id}>
                  <TableCell className="whitespace-normal">
                    <div className="font-medium wrap-anywhere">{nameText(n.name)}</div>
                    {n.group && <div className="text-xs text-balance text-muted-foreground">{n.group}</div>}
                  </TableCell>
                  {/* max-w-0 lets the cell take what is left and no more, so a
                      long list truncates instead of widening the table. */}
                  <TableCell className="max-w-0 text-sm">
                    {mine.length ? (
                      <div className="truncate" title={names}>
                        <span className="tnum">{mine.length} 个</span>
                        <span className="text-muted-foreground"> · {names}</span>
                      </div>
                    ) : (
                      <span className="text-muted-foreground">未配置</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button variant="ghost" size="icon" onClick={() => setEditing(n)} title={`选择${kind.noun}`} aria-label={`选择${kind.noun}`}><Pencil /></Button>
                  </TableCell>
                </TableRow>
              )
            })}
            {!visible.length && (
              <TableRow>
                <TableCell colSpan={3} className="py-10 text-center text-sm text-muted-foreground">
                  {nodes.length ? "没有匹配的节点" : "还没有节点"}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      {editing && <NodeProbesForm kind={kind} node={editing} tasks={tasks} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  )
}

export function Ping({ nodes, kind = PING }: { nodes: Node[]; kind?: Kind }) {
  // null until loaded, so the empty state does not flash before the list.
  const [tasks, setTasks] = useState<Task[] | null>(null)
  const [editing, setEditing] = useState<Partial<Task> | null>(null)
  const [deleting, setDeleting] = useState<Task | null>(null)
  const [removing, setRemoving] = useState(false)
  const [view, setView] = useState<"task" | "node">("task")

  // A failed first load draws the page empty, keeping 添加监控 in reach.
  const request = useRef<symbol | null>(null)
  const load = useCallback(() => {
    const id = Symbol()
    request.current = id
    return api<{ tasks: Task[] }>(`/${kind.path}`)
      .then((d) => { if (id === request.current) setTasks(d.tasks) })
      .catch((e: Error) => {
        if (id !== request.current) return
        toast.error(e.message)
        setTasks((tasks) => tasks ?? [])
      })
  }, [kind.path])
  // A node added or removed changes assignments on the hub: auto_join adds, a
  // deletion cascades.
  useEffect(() => {
    void load()
    return () => { request.current = null }
  }, [nodes.length, load])
  // Unfiltered, so the handles are never disabled.
  const drag = useDragOrder(tasks ?? [], kind.path, load)

  async function remove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/${kind.path}/${deleting.id}`, { method: "DELETE" })
      toast.success(`${kind.noun}已删除`)
      setDeleting(null)
      load()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  if (!tasks) return null
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="视图" className="inline-flex rounded-lg bg-muted p-1">
          {(["task", "node"] as const).map((v) => (
            <button
              key={v}
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={`rounded-md px-2.5 py-1.5 text-sm transition-colors sm:px-3 ${view === v ? "bg-card font-medium shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
            >
              {v === "task" ? `按${kind.noun}` : "按节点"}
            </button>
          ))}
        </div>
        <Button onClick={() => setEditing({ name: "", target: "", interval: kind.fallback, nodes: nodes.map((n) => n.id), auto_join: true, notify: kind.notify })}>
          <Plus /> 添加{kind.noun}
        </Button>
      </div>

      {view === "node" ? <PingByNode kind={kind} nodes={nodes} tasks={tasks} reload={load} /> : <Card className="overflow-hidden p-0">
        <Table className="max-md:block max-md:[&_tbody]:block">
          <TableHeader className="max-md:sr-only">
            <TableRow>
              <TableHead className="w-[22%]">名称</TableHead>
              <TableHead className="w-[34%]">目标</TableHead>
              <TableHead className="w-[10%]">间隔</TableHead>
              <TableHead className="w-[22%]">节点</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {drag.order.map((t) => {
              const row = drag.row(t.id)
              return (
                <TableRow key={t.id} {...row}
                  className={`${row.className} max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:items-center max-md:gap-y-1 max-md:p-3 max-md:[&>td]:p-0`}
                >
                  <TableCell className="font-semibold whitespace-normal wrap-anywhere">
                    <div className="flex items-center gap-2">
                      <DragHandle {...drag.handle(t.id)} name={t.name} />
                      {t.name}
                    </div>
                  </TableCell>
                  <TableCell className="tnum text-sm whitespace-normal wrap-anywhere max-md:col-span-2 max-md:row-start-2 max-md:text-muted-foreground">{t.target}</TableCell>
                  <TableCell className="tnum text-sm whitespace-nowrap max-md:col-start-2 max-md:row-start-3 max-md:text-right max-md:text-xs"><span className="md:hidden">间隔 </span>{every(kind, t)}</TableCell>
                  <TableCell className="text-sm whitespace-normal text-muted-foreground max-md:text-xs">
                    {t.nodes.length > 0 && t.nodes.length === nodes.length ? "全部" : `${t.nodes.length} 个`}
                    <span className="md:hidden">节点</span>
                    {t.auto_join && <Badge variant="outline" className="ml-2 font-normal">自动加入</Badge>}
                    {kind.notify && t.notify && <Badge variant="outline" className="ml-2 font-normal">通知</Badge>}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap max-md:col-start-2 max-md:row-start-1 max-md:[&_button]:size-11">
                    <Button variant="ghost" size="icon" onClick={() => setEditing(t)} title={`编辑${kind.noun}`} aria-label={`编辑${kind.noun}`}><Pencil /></Button>
                    <Button variant="ghost" size="icon" onClick={() => setDeleting(t)} title={`删除${kind.noun}`} aria-label={`删除${kind.noun}`}>
                      <Trash2 className="text-destructive" />
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
            {tasks.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-10 text-center text-sm text-muted-foreground">
                  {kind.empty}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>}

      {editing && <PingForm kind={kind} task={editing} nodes={nodes} onClose={() => setEditing(null)} onSaved={load} />}
      {deleting && (
        <ConfirmDialog
          title={`删除${kind.noun}「${deleting.name}」？`}
          description={kind.deleted}
          confirmLabel={`删除${kind.noun}`}
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        />
      )}
    </div>
  )
}
