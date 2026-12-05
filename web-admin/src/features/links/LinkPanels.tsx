// The topology layout as the page edits it, and the side-panel forms that edit
// it: hops, cards, starts and ignored hops. The page itself is in Links.tsx.

import { useEffect, useId, useRef, useState } from "react"
import { ArrowDown, EyeOff, Plus, Trash2, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Field } from "@/features/shared/controls"
import { type Node } from "@/lib/api"
import { TONE } from "./LinkCanvas"
import {
  edgeNotices, handshake, latencyText, measurementName, MODULES, usesAlternateMeasurer, validTcpPort,
  type LinkEdge, type LinkNode,
} from "./linkLayout"

export type External = { id: string; name: string; host: string; label: string; country: string }
export type ManualEdge = { id: string; from: string; to: string; port: number; measurer: number }
/** A start's hop into a node, read from `measurer`'s measurement of the monitor. */
export type StartHop = { task: number; node: number; measurer: number }
export type Layout = {
  rev: number; externals: External[]; edges: ManualEdge[]; positions: Record<string, [number, number]>
  starts: number[]; ignored: string[]; start_hops: StartHop[]
}
export type StartOption = { id: number; name: string; nodes: number[] }
export type LinkGraph = { rev: number; layout: Layout; nodes: LinkNode[]; edges: LinkEdge[]; candidates: StartOption[]; ignored: LinkEdge[]; interval: number; window: number }
export type NewEdge = { from: string; to: string; port: string; measurerOverride: string; external: External }

export const NEW_EXTERNAL = "new-external"
const PORT_ERROR = "端口须为 1–65535 之间的整数。"

export const newId = () => Math.random().toString(36).slice(2, 10)
export const newExternal = (host = ""): External => ({ id: newId(), name: host.slice(0, 48), host, label: "", country: "" })

export function defaultMeasurer(from: string, monitored: Node[]) {
  const start = monitored.find((node) => `n:${node.id}` === from)
  if (start) return String(start.id)
  return monitored.length === 1 ? String(monitored[0].id) : ""
}

// ---- side panel ----

function PortField({ value, services, showRequired = false, onChange }: {
  value: string
  services: LinkNode["services"]
  showRequired?: boolean
  onChange: (port: string) => void
}) {
  const hint = useId()
  const error = useId()
  const [touched, setTouched] = useState(false)
  const invalid = (showRequired || touched || value !== "") && !validTcpPort(Number(value))
  return (
    <Field label="目标 TCP 端口">
      <Input aria-label="目标 TCP 端口" aria-invalid={invalid} aria-describedby={invalid ? `${hint} ${error}` : hint}
        type="number" inputMode="numeric" required min={1} max={65535} step={1} placeholder="输入已监听的端口"
        value={value} onBlur={() => setTouched(true)} onChange={(event) => onChange(event.target.value)} />
      {invalid && <p id={error} role="alert" className="text-xs text-destructive">{value === "" ? "请填写目标 TCP 端口。" : PORT_ERROR}</p>}
      {services.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {services.map((service) => (
            <Button key={`${service.module}:${service.port}`} type="button" variant="outline" size="sm"
              aria-pressed={Number(value) === service.port} onClick={() => onChange(String(service.port))}>
              {MODULES[service.module] ?? service.module} {service.port}
            </Button>
          ))}
        </div>
      )}
      <p id={hint} className="text-xs leading-relaxed text-muted-foreground">
        填写终点已有服务（如 SSH）的对外 TCP 端口。{services.length > 0 && "快捷项为本机监听端口，有 NAT 映射时请填对外端口。"}
      </p>
    </Field>
  )
}

function MeasurerField({ value, monitored, onChange, reset, about = "由该节点连接终点的 TCP 端口。" }: {
  value: string
  monitored: Node[]
  onChange: (id: string) => void
  reset?: () => void
  about?: string
}) {
  const hint = useId()
  const offline = monitored.find((n) => String(n.id) === value)?.online === false
  return (
    <Field label="测量节点">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger aria-label="测量节点" aria-describedby={hint} className="min-w-36 flex-1"><SelectValue placeholder="选择监控节点" /></SelectTrigger>
          <SelectContent>
            {monitored.map((n) => <SelectItem key={n.id} value={String(n.id)}>{n.name}</SelectItem>)}
          </SelectContent>
        </Select>
        {reset && <Button type="button" size="sm" variant="ghost" onClick={reset}>跟随起点</Button>}
      </div>
      <p id={hint} aria-live="polite" className="text-xs leading-relaxed text-muted-foreground">
        {offline ? "所选节点离线，上线后开始测量。" : about}
      </p>
    </Field>
  )
}

export function AddEdgePanel({ value, monitored, externals, services, onChange, onConnect, onClose }: {
  value: NewEdge
  monitored: Node[]
  externals: External[]
  services: LinkNode["services"]
  onChange: (next: NewEdge) => void
  onConnect: () => void
  onClose: () => void
}) {
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => { form.current?.focus() }, [])
  const { from, to, port, measurerOverride, external } = value
  const suggested = defaultMeasurer(from, monitored)
  const measurer = measurerOverride || suggested
  const choices = [
    ...monitored.map((n) => ({ key: `n:${n.id}`, name: n.name })),
    ...externals.map((x) => ({ key: `x:${x.id}`, name: x.name })),
  ]
  const endpoint = (side: "from" | "to", label: string, other: string) => (
    <Field label={label} className="min-w-0">
      <Select value={value[side]} onValueChange={(key) => {
        if (side === "from") {
          onChange({ ...value, from: key })
        } else {
          onChange({ ...value, to: key, port: "" })
        }
      }}>
        <SelectTrigger aria-label={label} className="w-full"><SelectValue placeholder="选择节点" /></SelectTrigger>
        <SelectContent>
          {choices.map((n) => <SelectItem key={n.key} value={n.key} disabled={n.key === other}>{n.name}</SelectItem>)}
          {side === "to" && <SelectItem value={NEW_EXTERNAL}>添加外部目标</SelectItem>}
        </SelectContent>
      </Select>
    </Field>
  )
  const externalTarget = to === NEW_EXTERNAL
  const ready = choices.some((n) => n.key === from)
    && (externalTarget ? !!(external.name.trim() && external.host.trim()) : choices.some((n) => n.key === to))
    && from !== to
    && validTcpPort(Number(port))
    && monitored.some((n) => String(n.id) === measurer)

  return (
    <form ref={form} tabIndex={-1} aria-label="添加连线" className="@container space-y-4 outline-none"
      onSubmit={(event) => { event.preventDefault(); if (ready) onConnect() }}>
      <PanelTitle title="添加连线" onClose={onClose} />
      <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
        <div className="grid items-start gap-1.5 @sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @sm:gap-2.5">
          {endpoint("from", "起点", to)}
          <ArrowDown aria-hidden="true" className="mx-2 size-4 shrink-0 text-muted-foreground @sm:mx-0 @sm:mt-9 @sm:-rotate-90" />
          {endpoint("to", "终点", from)}
        </div>
        {externalTarget && <ExternalFields value={external} showDetails={false} onChange={(patch) => onChange({ ...value, external: { ...external, ...patch } })} />}
      </div>
      <PortField value={port} services={services} onChange={(next) => onChange({ ...value, port: next })} />
      <MeasurerField value={measurer} monitored={monitored}
        reset={from.startsWith("n:") && suggested && measurerOverride
          ? () => onChange({ ...value, measurerOverride: "" })
          : undefined}
        onChange={(key) => onChange({ ...value, measurerOverride: key === suggested ? "" : key })} />
      <Button type="submit" disabled={!ready}>连接</Button>
    </form>
  )
}

/** One hop, or the parallel hops drawn as its line, such as two forwards from A to B. */
/** What a start hop can be read from: the nodes running its monitor. */
const START_MEASURER = "该节点测到的延迟代表这个地区到终点的延迟。终点只放行白名单时，可选同地区、同服务商的节点代测。"

export function EdgePanel({ edges, nodes, monitored, candidates, editing, draft, setDraft, onClose }: {
  edges: LinkEdge[]
  nodes: LinkNode[]
  monitored: Node[]
  candidates: StartOption[]
  editing: boolean
  draft: Layout
  setDraft: (d: Layout) => void
  onClose: () => void
}) {
  const [edge] = edges
  const name = (key: string) => nodes.find((n) => n.key === key)?.name ?? key
  const manual = !edge.auto ? draft.edges.find((e) => `m:${e.id}` === edge.key) : undefined
  const update = (patch: Partial<ManualEdge>) =>
    manual && setDraft({ ...draft, edges: draft.edges.map((e) => (e.id === manual.id ? { ...e, ...patch } : e)) })
  const services = nodes.find((n) => n.key === edge.to)?.services.filter((service) => service.running === true) ?? []
  // A start hop is read from any node running its monitor; the entry itself needs no record.
  const task = edge.ping?.task, entry = Number(edge.to.slice(2))
  const runs = edge.ping ? candidates.find((c) => c.id === task)?.nodes ?? [] : []
  const others = draft.start_hops.filter((h) => !(h.task === task && h.node === entry))
  const measureStart = (measurer: number) => setDraft({
    ...draft,
    start_hops: edge.ping?.linked || measurer !== entry ? [...others, { task: task!, node: entry, measurer }] : others,
  })
  return (
    <div className="space-y-4">
      <PanelTitle title={`${name(edge.from)} → ${name(edge.to)}`} onClose={onClose} />
      {editing && manual ? (
        <div className="space-y-3">
          <PortField key={manual.id} showRequired value={manual.port === 0 ? "" : String(manual.port)} services={services}
            onChange={(port) => update({ port: Number(port) })} />
          <MeasurerField value={String(manual.measurer)} monitored={monitored}
            onChange={(measurer) => update({ measurer: Number(measurer) })} />
          <Button variant="ghost" className="text-destructive" onClick={() => setDraft({ ...draft, edges: draft.edges.filter((e) => e.id !== manual.id) })}>
            <Trash2 /> 删除连线
          </Button>
        </div>
      ) : editing && edge.ping ? (
        <div className="space-y-3">
          <MeasurerField value={String(edge.measurer)} monitored={monitored.filter((n) => runs.includes(n.id))} about={START_MEASURER}
            onChange={(measurer) => measureStart(Number(measurer))} />
          {edge.ping.linked ? (
            <Button variant="ghost" className="text-destructive" onClick={() => { setDraft({ ...draft, start_hops: others }); onClose() }}>
              <Trash2 /> 删除连线
            </Button>
          ) : (
            <Button variant="outline" onClick={() => { setDraft({ ...draft, ignored: [...draft.ignored, edge.key] }); onClose() }}>
              <EyeOff /> 忽略此连线
            </Button>
          )}
        </div>
      ) : editing && (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">由 realm 转发规则生成，修改规则后自动更新。忽略后不再显示、测量和告警。</p>
          <Button variant="outline" onClick={() => { setDraft({ ...draft, ignored: [...draft.ignored, edge.key] }); onClose() }}>
            <EyeOff /> 忽略此连线
          </Button>
        </div>
      )}
      {edges.map((e) => <HopFacts key={e.key} edge={e} nodes={nodes} monitored={monitored} titled={edges.length > 1} />)}
    </div>
  )
}

function HopFacts({ edge, nodes, monitored, titled }: { edge: LinkEdge; nodes: LinkNode[]; monitored: Node[]; titled: boolean }) {
  const measurement = monitored.find((n) => n.id === edge.measurer) ?? nodes.find((n) => n.id === edge.measurer)
  const measurerOnline = edge.measurer_online ?? measurement?.online
  const delegated = usesAlternateMeasurer(edge)
  const status = handshake(edge, measurement)
  return (
    <div className={titled ? "space-y-3 border-t pt-3" : "space-y-4"}>
      {titled && <h4 className="text-sm font-medium tnum">{edge.auto ? `监听 ${edge.listen} → ${edge.port}` : `目标端口 ${edge.port}`}</h4>}
      <dl className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1.5 text-sm">
        {edge.auto && <><dt className="text-muted-foreground">转发规则</dt><dd>{edge.name || "—"}（监听 {edge.listen}）</dd></>}
        {edge.ping && <><dt className="text-muted-foreground">来源</dt><dd className="wrap-anywhere">延迟监控「{edge.name}」</dd></>}
        <dt className="text-muted-foreground">目标</dt><dd className="tnum break-all">{edge.target || "—"}</dd>
        {edge.service && <><dt className="text-muted-foreground">目标服务</dt><dd>{edge.service}</dd></>}
        <dt className="text-muted-foreground">测量节点</dt>
        <dd className="wrap-anywhere">{measurementName(edge, measurement)}{delegated && "（代测）"}</dd>
        {!edge.pending && <>
          <dt className="text-muted-foreground">测量结果</dt><dd className={TONE[status.state]}>{status.text}</dd>
          <dt className="text-muted-foreground">延迟中位数</dt>
          <dd className="tnum">{latencyText(edge)}{edge.baseline !== null && <span className="text-muted-foreground">（平时 {edge.baseline} ms）</span>}</dd>
          <dt className="text-muted-foreground">握手失败率</dt><dd className="tnum">{edge.loss === null ? "—" : `${edge.loss}%`}</dd>
        </>}
      </dl>
      {delegated && !edge.pending && <p className="text-xs text-muted-foreground">实际起点的 TCP 可达性待确认。</p>}
      {edgeNotices(edge).map((notice) => <p key={notice} className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">{notice}</p>)}
      {edge.pending && (
        <p className="text-xs text-muted-foreground">
          {measurerOnline === false ? "保存拓扑后，测量节点上线时开始测量。" : "保存拓扑后开始测量。"}
        </p>
      )}
    </div>
  )
}

export function NodePanel({ node, editing, draft, setDraft, onClose, onSelect, onConnectFrom }: {
  node: LinkNode
  editing: boolean
  draft: Layout
  setDraft: (d: Layout) => void
  onClose: () => void
  onSelect: (key: string) => void
  onConnectFrom?: (key: string) => void
}) {
  const external = node.kind === "external" ? draft.externals.find((x) => `x:${x.id}` === node.key) : undefined
  const update = (patch: Partial<External>) =>
    external && setDraft({ ...draft, externals: draft.externals.map((x) => (x.id === external.id ? { ...x, ...patch } : x)) })
  function remove() {
    if (!external) return
    const key = `x:${external.id}`
    const positions = { ...draft.positions }
    delete positions[key]
    setDraft({
      ...draft,
      externals: draft.externals.filter((x) => x.id !== external.id),
      edges: draft.edges.filter((e) => e.from !== key && e.to !== key),
      positions,
    })
    onClose()
  }
  function name() {
    const external = newExternal(node.address)
    setDraft({ ...draft, externals: [...draft.externals, external] })
    onSelect(`x:${external.id}`)
  }
  return (
    <div className="space-y-4">
      <PanelTitle title={node.name} onClose={onClose} />
      {editing && external ? (
        <ExternalFields value={external} onChange={update} onRemove={remove} />
      ) : (
        <dl className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">类型</dt>
          <dd>{node.kind === "node" ? (node.managed ? "已接入管理的节点" : "监控节点") : node.kind === "external" ? "外部节点" : node.kind === "origin" ? "链路起点（延迟监控）" : "转发目标地址"}</dd>
          <dt className="text-muted-foreground">{node.kind === "origin" ? "测试地址" : "地址"}</dt><dd className="tnum break-all">{node.address || "—"}</dd>
          {node.label && <><dt className="text-muted-foreground">标签</dt><dd>{node.label}</dd></>}
          {node.services.length > 0 && <>
            <dt className="text-muted-foreground">服务</dt>
            <dd className="space-y-0.5">
              {node.services.map((s) => (
                <div key={`${s.module}${s.port}`} className={s.running === false ? "text-red-600" : ""}>
                  {MODULES[s.module] ?? s.module} {s.port}{s.name && s.name !== String(s.port) ? ` · ${s.name}` : ""}{s.running === false ? "（未运行）" : ""}
                </div>
              ))}
            </dd>
          </>}
        </dl>
      )}
      {node.kind === "target" && (
        editing
          ? <Button variant="outline" onClick={name}><Plus /> 命名为外部节点</Button>
          : <p className="text-xs text-muted-foreground">在编辑拓扑中命名后，可以从它继续连线。</p>
      )}
      {node.kind === "origin" && editing && <p className="text-xs text-muted-foreground">从卡片右侧圆点拖到节点可添加连线；在「链路起点」中取消勾选即可移除。</p>}
      {node.kind !== "target" && node.kind !== "origin" && onConnectFrom && (
        <Button variant="outline" onClick={() => onConnectFrom(node.key)}><Plus /> 从此节点连线</Button>
      )}
    </div>
  )
}

export function ExternalFields({ value, showDetails = true, onChange, onRemove }: {
  value: External
  showDetails?: boolean
  onChange: (patch: Partial<External>) => void
  onRemove?: () => void
}) {
  return (
    <div className="space-y-3">
      <Field label="名称"><Input aria-label="名称" maxLength={48} value={value.name} placeholder="例如：香港合租落地" onChange={(e) => onChange({ name: e.target.value })} /></Field>
      <Field label="IP 或域名"><Input aria-label="IP 或域名" value={value.host} placeholder="例如：1.2.3.4" onChange={(e) => onChange({ host: e.target.value.trim() })} /></Field>
      {showDetails && (
        <div className="grid grid-cols-[1fr_6rem] gap-3">
          <Field label="标签"><Input aria-label="标签" maxLength={24} value={value.label} placeholder="可选，如 合租" onChange={(e) => onChange({ label: e.target.value })} /></Field>
          <Field label="国家/地区"><Input aria-label="国家/地区" maxLength={2} value={value.country} placeholder="HK" onChange={(e) => onChange({ country: e.target.value.replace(/[^a-z]/gi, "").toUpperCase() })} /></Field>
        </div>
      )}
      {onRemove && <Button type="button" variant="ghost" className="text-destructive" onClick={onRemove}><Trash2 /> 删除外部节点</Button>}
    </div>
  )
}

/** Which latency monitors start chains: the ones some entry runs. */
/** Links a start to a node, read from a node running its monitor. */
export function LinkStartPanel({ value, title, monitored, runs, onChange, onConnect, onClose }: {
  value: StartHop
  title: string
  monitored: Node[]
  runs: number[]
  onChange: (value: StartHop) => void
  onConnect: () => void
  onClose: () => void
}) {
  return (
    <form aria-label="添加起点连线" className="space-y-4" onSubmit={(e) => { e.preventDefault(); onConnect() }}>
      <PanelTitle title={title} onClose={onClose} />
      <MeasurerField value={String(value.measurer)} monitored={monitored.filter((n) => runs.includes(n.id))} about={START_MEASURER}
        onChange={(measurer) => onChange({ ...value, measurer: Number(measurer) })} />
      <Button type="submit" disabled={!runs.includes(value.measurer)}>添加连线</Button>
    </form>
  )
}

export function StartsPanel({ draft, candidates, setDraft, onClose }: {
  draft: Layout
  candidates: LinkGraph["candidates"]
  setDraft: (d: Layout) => void
  onClose: () => void
}) {
  const toggle = (id: number, on: boolean) => setDraft({
    ...draft,
    starts: on ? [...draft.starts, id] : draft.starts.filter((p) => p !== id),
    start_hops: on ? draft.start_hops : draft.start_hops.filter((h) => h.task !== id),
  })
  return (
    <div className="space-y-4">
      <PanelTitle title="链路起点" onClose={onClose} />
      <p className="text-xs text-muted-foreground">「延迟」页的监控代表一个地区，线路首个节点测到它的延迟即该地区用户到该节点的延迟。勾选后会自动连到运行它的首个节点；也可以从起点卡片右侧圆点拖到其他节点，选择由哪个节点代测。</p>
      {candidates.length ? (
        <ul className="space-y-2 text-sm">
          {candidates.map((c) => (
            <li key={c.id}>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="accent-primary" checked={draft.starts.includes(c.id)} onChange={(e) => toggle(c.id, e.target.checked)} />
                <span className="wrap-anywhere">{c.name}</span>
              </label>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">还没有节点运行「延迟」页的监控。</p>}
    </div>
  )
}

/** Hops left out of the topology, to restore. */
export function IgnoredPanel({ graph, draft, setDraft, onClose }: {
  graph: LinkGraph
  draft: Layout
  setDraft: (d: Layout) => void
  onClose: () => void
}) {
  const known = new Map([...graph.edges, ...graph.ignored].map((e) => [e.key, e]))
  const name = (key: string) => graph.nodes.find((n) => n.key === key)?.name ?? key
  return (
    <div className="space-y-4">
      <PanelTitle title="已忽略的连线" onClose={onClose} />
      {draft.ignored.length ? (
        <ul className="space-y-2 text-sm">
          {draft.ignored.map((key) => {
            const e = known.get(key)
            return (
              <li key={key} className="flex items-center justify-between gap-2">
                <span className="min-w-0 wrap-anywhere">
                  {e ? `${name(e.from)} → ${name(e.to)} · ${e.ping ? "延迟监控" : `监听 ${e.listen}`}` : key}
                </span>
                <Button size="sm" variant="outline" onClick={() => setDraft({ ...draft, ignored: draft.ignored.filter((k) => k !== key) })}>恢复</Button>
              </li>
            )
          })}
        </ul>
      ) : <p className="text-sm text-muted-foreground">没有忽略的连线。</p>}
    </div>
  )
}

export function PanelTitle({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <h3 className="font-medium break-all">{title}</h3>
      <Button type="button" variant="ghost" size="icon" className="-mt-1 -mr-2 shrink-0" onClick={onClose} aria-label="关闭"><X /></Button>
    </div>
  )
}
