import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDown, Globe, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { ConfirmDialog, Field } from "@/features/shared/controls"
import { api, ApiError, type Node } from "@/lib/api"
import {
  autoPositions, Canvas, chains, edgeNotices, fromVantage, handshake, latencyText, measurementName, Monitor, MODULES, placeVantage,
  RouteDetail, routeKey, routeNames, routeTitle, Stats, through, TONE, usesAlternateMeasurer, validTcpPort, vantagePoints,
  type LinkEdge, type LinkNode,
} from "./LinkCanvas"

// Fetched on first use, as in the default theme; see vite.config.ts.
const FLAGS = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>("/node_modules/country-flag-icons/3x2/*.svg", { query: "?url", import: "default", eager: true }),
  ).map(([path, url]) => [path.match(/([\w-]+)\.svg$/)![1], url]),
)
function flag(country: string) {
  const url = country && FLAGS[country]
  return url
    ? <img src={url} alt="" className="h-3.5 w-[21px] shrink-0 rounded-[2px] object-cover ring-1 ring-slate-400/40" />
    : <Globe className="size-3.5 shrink-0 text-slate-500" />
}


type External = { id: string; name: string; host: string; label: string; country: string }
type ManualEdge = { id: string; from: string; to: string; port: number; measurer: number }
type Layout = { rev: number; externals: External[]; edges: ManualEdge[]; positions: Record<string, [number, number]>; points: number[] }
type LinkGraph = { rev: number; layout: Layout; nodes: LinkNode[]; edges: LinkEdge[]; candidates: number[]; interval: number; window: number }
type NewEdge = { from: string; to: string; port: string; measurerOverride: string; external: External }

type ConflictChoice = "draft" | "latest"
type ConflictOption = { label: string; description: string }
type LayoutConflict = { key: string; label: string; draft?: ConflictOption; latest: ConflictOption }
type LayoutReview = { latest: LinkGraph; choices: Record<string, ConflictChoice> }

function sameLayoutData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameLayoutData(left[key], right[key]))
}

function compareLayouts(base: Layout, draft: Layout, latest: Layout,
  choices: Record<string, ConflictChoice>, nodeKeys: ReadonlySet<string>, names: (key: string) => string) {
  const conflicts: LayoutConflict[] = []
  const describeEdge = (edge: ManualEdge) =>
    `${names(edge.from)} → ${names(edge.to)}:${edge.port}，由 ${names(`n:${edge.measurer}`)} 测量`
  function reconcile<T>(kind: string, before: Map<string, T>, ours: Map<string, T>, theirs: Map<string, T>,
    describe: (key: string, value: T) => string) {
    const result = new Map<string, T>()
    for (const id of new Set([...theirs.keys(), ...ours.keys(), ...before.keys()])) {
      const original = before.get(id), local = ours.get(id), remote = theirs.get(id)
      let value = remote
      if (!sameLayoutData(original, local) && !sameLayoutData(local, remote)) {
        if (sameLayoutData(original, remote)) value = local
        else {
          const key = `${kind}:${id}`
          conflicts.push({
            key,
            label: kind,
            draft: { label: "我的草稿", description: local === undefined ? "已删除" : describe(id, local) },
            latest: { label: "最新版本", description: remote === undefined ? "已删除" : describe(id, remote) },
          })
          if (choices[key] === "draft") value = local
        }
      }
      if (value !== undefined) result.set(id, value)
    }
    return result
  }
  function indexed<T extends { id: string }>(items: T[]) {
    return new Map(items.map((item) => [item.id, item]))
  }
  const externals = reconcile("外部节点", indexed(base.externals), indexed(draft.externals), indexed(latest.externals),
    (_, node) => [`${node.name}（${node.host}）`, node.label, node.country].filter(Boolean).join(" · "))
  const edges = reconcile("连线", indexed(base.edges), indexed(draft.edges), indexed(latest.edges),
    (_, edge) => describeEdge(edge))
  const positions = reconcile("卡片位置", new Map(Object.entries(base.positions)), new Map(Object.entries(draft.positions)),
    new Map(Object.entries(latest.positions)), (key, [x, y]) => `${names(key)}（横向 ${x}，纵向 ${y}）`)

  // A merge can remove a card while keeping a new or edited edge in the other version.
  const missingExternals = new Map<string, ManualEdge[]>()
  for (const [id, edge] of edges) {
    const missingNodes = [edge.from, edge.to, `n:${edge.measurer}`].filter((key) => key.startsWith("n:") && !nodeKeys.has(key))
    if (missingNodes.length > 0) {
      const key = `失效连线:${id}`
      conflicts.push({
        key, label: `${[...new Set(missingNodes)].map(names).join("、")} 已不存在`,
        latest: { label: "移除此连线", description: describeEdge(edge) },
      })
      if (choices[key] === "latest") edges.delete(id)
      continue
    }
    for (const key of [edge.from, edge.to]) {
      const externalId = key.slice(2)
      if (key.startsWith("x:") && !externals.has(externalId)) {
        const affected = missingExternals.get(externalId) ?? []
        affected.push(edge)
        missingExternals.set(externalId, affected)
      }
    }
  }
  for (const [id, references] of missingExternals) {
    const affected = references.filter((edge) => edges.has(edge.id))
    if (affected.length === 0) continue
    const key = `失效外部节点:${id}:${affected.map((edge) => edge.id).sort().join(",")}`
    const candidate = draft.externals.find((node) => node.id === id) ?? latest.externals.find((node) => node.id === id)
    const restore = candidate && ![...externals.values()].some((node) => node.host.toLowerCase() === candidate.host.toLowerCase())
    conflicts.push({
      key,
      label: `外部节点 ${candidate?.name ?? names(`x:${id}`)} 已删除，仍有连线引用该节点`,
      draft: restore ? { label: "恢复外部节点并保留连线", description: candidate.host } : undefined,
      latest: { label: "移除引用此节点的连线", description: affected.map(describeEdge).join("，") },
    })
    if (restore && choices[key] === "draft") externals.set(id, candidate)
    if (choices[key] === "latest") for (const edge of affected) edges.delete(edge.id)
  }
  // The test points go as one choice: the draft's where it changed them.
  const points = sameLayoutData(base.points, draft.points) ? latest.points : draft.points
  return {
    conflicts,
    layout: { rev: latest.rev, externals: [...externals.values()], edges: [...edges.values()], positions: Object.fromEntries(positions), points },
  }
}

const LOSS = { some: "#f59e0b", most: "#ef4444" }
const NEW_EXTERNAL = "new-external"
const PORT_ERROR = "端口须为 1–65535 之间的整数。"

const newId = () => Math.random().toString(36).slice(2, 10)
const newExternal = (host = ""): External => ({ id: newId(), name: host.slice(0, 48), host, label: "", country: "" })

function defaultMeasurer(from: string, monitored: Node[]) {
  const start = monitored.find((node) => `n:${node.id}` === from)
  if (start) return String(start.id)
  return monitored.length === 1 ? String(monitored[0].id) : ""
}

function draftTarget(edge: ManualEdge, host: string) {
  if (!host || !validTcpPort(edge.port)) return ""
  return `${host.includes(":") ? `[${host}]` : host}:${edge.port}`
}

/**
 * What the canvas shows while editing: the saved graph with the draft's
 * externals and manual hops in place of the saved ones. A manual hop keeps its
 * figures while unchanged; a new or changed one waits for the save.
 */
function merged(graph: LinkGraph, draft: Layout, monitored: Node[]): { nodes: LinkNode[]; edges: LinkEdge[] } {
  const savedNodes = new Map(graph.nodes.map((n) => [n.key, n]))
  const nodes = new Map(graph.nodes.filter((n) => n.kind === "node").map((n) => [n.key, n]))
  const externalByHost = new Map<string, string>()
  for (const x of draft.externals) {
    const key = `x:${x.id}`
    externalByHost.set(x.host.toLowerCase(), key)
    nodes.set(key, { key, kind: "external", name: x.name, address: x.host, label: x.label, country: x.country, managed: false, services: [] })
  }
  // Realm keeps forwarding to its configured host while names and external addresses are edited.
  const edges = graph.edges.filter((e) => e.auto || e.ping).map((e) => {
    const target = savedNodes.get(e.to)
    if (!target || target.kind === "node") return e
    const host = target.address.toLowerCase()
    const to = externalByHost.get(host) ?? `h:${host}`
    if (!nodes.has(to)) {
      nodes.set(to, { key: to, kind: "target", name: host, address: host, label: "", country: "", managed: false, services: [] })
    }
    return { ...e, to }
  })
  const saved = new Map(graph.layout.edges.map((e) => [e.id, e]))
  for (const m of draft.edges) {
    for (const key of [m.from, m.to]) {
      const id = Number(key.slice(2))
      const n = key.startsWith("n:") && monitored.find((n) => n.id === id)
      if (n && !nodes.has(key)) {
        nodes.set(key, { key, kind: "node", id, name: n.name, address: n.addresses?.[0]?.address ?? "", label: n.group ?? "", country: n.country, online: n.online, managed: false, services: [] })
      }
    }
    const host = nodes.get(m.to)?.address ?? ""
    const savedHost = savedNodes.get(m.to)?.address ?? ""
    const before = saved.get(m.id)
    const same = before && before.from === m.from && before.to === m.to && host === savedHost
      && before.port === m.port && before.measurer === m.measurer
    const known = same ? graph.edges.find((e) => e.key === `m:${m.id}`) : undefined
    edges.push(known ?? {
      key: `m:${m.id}`, auto: false, from: m.from, to: m.to, port: m.port,
      name: "", target: draftTarget(m, host), measurer: m.measurer,
      service: null, issue: null, probe: null, last: null, latency: null, loss: null, baseline: null, state: "unknown", pending: true,
    })
  }
  // Match the Hub's key order so opening the editor preserves automatic card positions.
  const ordered = [...nodes.keys()].sort().map((key) => nodes.get(key)!)
  return { nodes: ordered, edges: edges.filter((e) => nodes.has(e.from) && nodes.has(e.to)) }
}

// ---- history ----

type Point = { ts: number; latency: number | null; loss: number; lo: number | null; hi: number }
type HistoryData = { now: number; step: number; points: Point[] }

/** `series` is the history path under `/links`, per link probe or first hop. */
function History({ series }: { series: string }) {
  const [hours, setHours] = useState(24)
  const key = `${series}:${hours}`
  // Tagged with what they answer, so a switch shows loading rather than the last range.
  const [loaded, setLoaded] = useState<{ key: string; data?: HistoryData; error?: string } | null>(null)
  const [retry, setRetry] = useState(0)
  const shown = loaded?.key === key ? loaded : null
  const points = shown?.data?.points ?? []
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const data = await api<HistoryData>(`/links/${series}/history?hours=${hours}`)
        if (live) setLoaded({ key, data })
      } catch (err) {
        if (live) setLoaded({ key, error: (err as Error).message })
      }
      if (live) timer = setTimeout(read, 30_000)
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [series, hours, key, retry])
  const W = 280, H = 96
  const answered = points.filter((p) => p.latency !== null)
  const top = Math.max(10, ...answered.map((p) => p.latency!)) * 1.15
  const span = hours * 3600
  // On the hub's clock, which stamped the samples, not this browser's.
  const x = (ts: number) => Math.max(1, ((ts - ((shown?.data?.now ?? 0) - span)) / span) * (W - 2))
  const y = (latency: number) => H - (latency / top) * H
  const segments: { ts: number; latency: number }[][] = []
  for (const p of points) {
    if (p.latency === null) continue
    const last = segments.at(-1)
    const dot = { ts: p.ts, latency: p.latency }
    if (last && p.ts - last[last.length - 1].ts === shown?.data?.step) last.push(dot)
    else segments.push([dot])
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">TCP 延迟历史</span>
        <div className="inline-flex rounded-md bg-muted p-0.5 text-xs">
          {[1, 24, 168].map((h) => (
            <button key={h} aria-pressed={hours === h} onClick={() => setHours(h)}
              className={`rounded px-2 py-0.5 ${hours === h ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}>
              {h === 168 ? "7 天" : `${h} 小时`}
            </button>
          ))}
        </div>
      </div>
      {shown?.error ? (
        <div role="alert" className="space-y-1 text-sm">
          <p className="text-destructive">历史读取失败 · {shown.error}</p>
          <Button size="sm" variant="outline" onClick={() => { setLoaded(null); setRetry((r) => r + 1) }}>重试</Button>
        </div>
      ) : !shown?.data ? (
        <div aria-label="正在读取历史" className="h-24 animate-pulse rounded bg-muted" />
      ) : points.length === 0 ? (
        <p className="rounded-md bg-muted/50 px-3 py-5 text-sm text-muted-foreground">所选时段暂无测量记录。</p>
      ) : !answered.length ? (
        <p className="rounded-md bg-muted/50 px-3 py-4 text-sm">所选时段的 TCP 握手均失败，请检查目标端口是否监听、是否允许测量节点连接。</p>
      ) : (
        <>
        <svg viewBox={`0 0 ${W} ${H + 8}`} className="w-full" role="img" aria-label="延迟历史">
          <text x={0} y={9} className="fill-muted-foreground text-[9px]">{Math.round(top)} ms</text>
          {points.filter((p) => p.loss > 0).map((p) => (
            <rect key={p.ts} x={x(p.ts) - 1} y={H + 2} width={2} height={6} fill={p.loss >= 50 ? LOSS.most : LOSS.some} />
          ))}
          {segments.map((dots) => dots.length === 1
            ? <circle key={dots[0].ts} cx={x(dots[0].ts)} cy={y(dots[0].latency)} r={2} fill="currentColor" />
            : <polyline key={dots[0].ts} points={dots.map((p) => `${x(p.ts)},${y(p.latency)}`).join(" ")} fill="none" stroke="currentColor" strokeWidth={1.5} />)}
        </svg>
        <div className="flex justify-between text-xs text-muted-foreground"><span>{hours === 168 ? "7 天" : `${hours} 小时`}前</span><span>现在</span></div>
        </>
      )}
      {!!answered.length && points.some((p) => p.loss > 0) && (
        <p className="text-xs text-muted-foreground">底部标记握手失败的时段，红色表示失败比例达到 50%。</p>
      )}
    </div>
  )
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

function MeasurerField({ value, monitored, onChange, reset }: {
  value: string
  monitored: Node[]
  onChange: (id: string) => void
  reset?: () => void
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
        {offline ? "所选节点离线，上线后开始测量。" : "由该节点连接终点的 TCP 端口。"}
      </p>
    </Field>
  )
}

function AddEdgePanel({ value, monitored, externals, services, onChange, onConnect, onClose }: {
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

function EdgePanel({ edge, nodes, monitored, editing, draft, setDraft, onClose }: {
  edge: LinkEdge
  nodes: LinkNode[]
  monitored: Node[]
  editing: boolean
  draft: Layout
  setDraft: (d: Layout) => void
  onClose: () => void
}) {
  const name = (key: string) => nodes.find((n) => n.key === key)?.name ?? key
  const manual = !edge.auto ? draft.edges.find((e) => `m:${e.id}` === edge.key) : undefined
  const update = (patch: Partial<ManualEdge>) =>
    manual && setDraft({ ...draft, edges: draft.edges.map((e) => (e.id === manual.id ? { ...e, ...patch } : e)) })
  const measurement = monitored.find((n) => n.id === edge.measurer) ?? nodes.find((n) => n.id === edge.measurer)
  const measurerOnline = edge.measurer_online ?? measurement?.online
  const delegated = usesAlternateMeasurer(edge)
  const status = handshake(edge, measurement)
  const services = nodes.find((n) => n.key === edge.to)?.services.filter((service) => service.running === true) ?? []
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
      ) : (
        editing && <p className="text-xs text-muted-foreground">
          {edge.ping ? "来自「延迟」页的探测，在那里修改。" : "由 realm 转发规则生成，修改规则后自动更新。"}
        </p>
      )}
      <dl className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1.5 text-sm">
        {edge.auto && <><dt className="text-muted-foreground">转发规则</dt><dd>{edge.name || "—"}（监听 {edge.listen}）</dd></>}
        {edge.ping && <><dt className="text-muted-foreground">来源</dt><dd className="wrap-anywhere">延迟探测「{edge.name}」</dd></>}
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
      {edge.pending ? (
        <p className="text-xs text-muted-foreground">
          {measurerOnline === false ? "保存拓扑后，测量节点上线时开始测量。" : "保存拓扑后开始测量。"}
        </p>
      ) : edge.ping ? <History series={`pings/${edge.measurer}/${edge.ping.task}`} />
        : edge.probe !== null && <History series={`probes/${edge.probe}`} />}
    </div>
  )
}

function NodePanel({ node, editing, draft, setDraft, onClose, onSelect, onConnectFrom }: {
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
          <dd>{node.kind === "node" ? (node.managed ? "已接入管理的节点" : "监控节点") : node.kind === "external" ? "外部节点" : "转发目标地址"}</dd>
          <dt className="text-muted-foreground">地址</dt><dd className="tnum break-all">{node.address || "—"}</dd>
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
      {node.kind !== "target" && onConnectFrom && (
        <Button variant="outline" onClick={() => onConnectFrom(node.key)}><Plus /> 从此节点连线</Button>
      )}
    </div>
  )
}

function ExternalFields({ value, showDetails = true, onChange, onRemove }: {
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

/** Which monitored nodes stand for 我. */
function PointsPanel({ draft, candidates, monitored, setDraft, onClose }: {
  draft: Layout
  candidates: number[]
  monitored: Node[]
  setDraft: (d: Layout) => void
  onClose: () => void
}) {
  const shown = monitored.filter((n) => candidates.includes(n.id) || draft.points.includes(n.id))
  const toggle = (id: number, on: boolean) =>
    setDraft({ ...draft, points: on ? [...draft.points, id] : draft.points.filter((p) => p !== id) })
  return (
    <div className="space-y-4">
      <PanelTitle title="我的测试点" onClose={onClose} />
      {shown.length ? (
        <ul className="space-y-2 text-sm">
          {shown.map((n) => (
            <li key={n.id}>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="accent-primary" checked={draft.points.includes(n.id)} onChange={(e) => toggle(n.id, e.target.checked)} />
                {flag(n.country)}<span className="wrap-anywhere">{n.name}</span>
              </label>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">没有可作为测试点的节点：在「延迟」页添加指向链路入口的探测，或从监控节点连线到入口。</p>}
    </div>
  )
}

function PanelTitle({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <h3 className="font-medium break-all">{title}</h3>
      <Button type="button" variant="ghost" size="icon" className="-mt-1 -mr-2 shrink-0" onClick={onClose} aria-label="关闭"><X /></Button>
    </div>
  )
}

// ---- page ----

export function Links({ nodes: monitored, registerLeaveGuard }: {
  nodes: Node[]
  registerLeaveGuard: (guard: () => Promise<boolean>) => () => void
}) {
  const detail = useRef<HTMLDivElement>(null)
  const [graph, setGraph] = useState<LinkGraph | null>(null)
  const [loadError, setLoadError] = useState("")
  const [draft, setDraft] = useState<Layout | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [point, setPoint] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [adding, setAdding] = useState<External | null>(null)
  const [edgeForm, setEdgeForm] = useState<NewEdge | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const [review, setReview] = useState<LayoutReview | null>(null)
  const [checkedNodes, setCheckedNodes] = useState<Node[] | null>(null)
  const [leaving, setLeaving] = useState<((leave: boolean) => void) | null>(null)
  const readVersion = useRef(0)
  const editing = draft !== null
  const formOpen = adding !== null || edgeForm !== null
  const editorBusy = saving || review !== null
  const availableNodes = checkedNodes ?? monitored

  const load = useCallback(() => {
    const request = ++readVersion.current
    return api<LinkGraph>("/links")
      .then((next) => {
        if (request !== readVersion.current) return
        setGraph(next)
        setLoadError("")
      })
      .catch((e: Error) => {
        if (request === readVersion.current) setLoadError(e.message)
      })
  }, [])
  const invalidateReads = useCallback(() => { readVersion.current++ }, [])
  useEffect(() => {
    if (editing) return
    void load()
    const timer = setInterval(load, 30_000)
    return () => {
      clearInterval(timer)
      invalidateReads()
    }
  }, [editing, invalidateReads, load])

  const dirty = editing && graph !== null && !sameLayoutData(draft, graph.layout)
  const pending = dirty || formOpen
  useLayoutEffect(() => {
    if (!pending) return
    const beforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = true
    }
    addEventListener("beforeunload", beforeUnload)
    const unregister = registerLeaveGuard(() => saving ? Promise.resolve(false) : new Promise<boolean>((resolve) => setLeaving(() => resolve)))
    return () => {
      removeEventListener("beforeunload", beforeUnload)
      unregister()
    }
  }, [pending, registerLeaveGuard, saving])

  const points = useMemo(() => (graph ? vantagePoints(graph.nodes, graph.edges, graph.layout.points ?? []) : []), [graph])
  // Pickable: nodes probing an entry from the 延迟 page, or only hand-wired to entries.
  const pickable = useMemo(() => (graph ? [
    ...(graph.candidates ?? []),
    ...vantagePoints(graph.nodes, graph.edges, graph.nodes.flatMap((n) => n.id ?? [])).map((n) => n.id!),
  ] : []), [graph])
  const chosenPoint = points.find((n) => n.key === point)?.key ?? points[0]?.key ?? ""
  const view = useMemo(() => {
    if (!graph) return null
    // Test points fold into 我 outside editing; the editor shows every card.
    const shown = draft ? merged(graph, draft, availableNodes) : fromVantage(graph.nodes, graph.edges, points, chosenPoint)
    const layout = draft ?? graph.layout
    const positions = { ...autoPositions(shown.nodes, shown.edges), ...layout.positions }
    return { ...shown, positions: draft ? positions : placeVantage(positions, shown.nodes, shown.edges) }
  }, [graph, draft, availableNodes, points, chosenPoint])
  const paths = useMemo(() => (view && !draft ? chains(view.edges) : []), [view, draft])

  if (!graph || !view) return loadError ? (
    <div className="space-y-2">
      <p role="alert" className="text-sm text-destructive">{loadError}</p>
      <Button variant="outline" onClick={load}>重试</Button>
    </div>
  ) : <Skeleton className="h-64" />

  const openEditor = () => {
    invalidateReads()
    setCheckedNodes(null)
    setDraft(structuredClone(graph.layout))
  }

  const beginEdge = (from = "", to = "") => {
    if (!availableNodes.length || editorBusy || formOpen) return
    const layout = draft ?? graph.layout
    if (!draft) openEditor()
    const onlyNode = availableNodes.length === 1 ? String(availableNodes[0].id) : ""
    const source = from || (onlyNode ? `n:${onlyNode}` : "")
    const target = view.nodes.find((n) => n.key === to && n.kind === "target")
    const addExternal = target !== undefined || (!to && onlyNode !== "" && layout.externals.length === 0)
    setSelected(null)
    setEdgeForm({
      from: source,
      to: addExternal ? NEW_EXTERNAL : to,
      port: "",
      measurerOverride: "",
      external: newExternal(target?.address),
    })
  }

  function connect() {
    if (!draft || !edgeForm) return
    const { from, to, port, measurerOverride, external } = edgeForm
    const measurer = Number(measurerOverride || defaultMeasurer(from, availableNodes))
    const id = newId()
    const target = to === NEW_EXTERNAL ? `x:${external.id}` : to
    setDraft({
      ...draft,
      externals: to === NEW_EXTERNAL ? [...draft.externals, external] : draft.externals,
      edges: [...draft.edges, { id, from, to: target, port: Number(port), measurer }],
    })
    setEdgeForm(null)
    setSelected(`m:${id}`)
  }

  const nameOf = (key: string) => graph.nodes.find((node) => node.key === key)?.name
    ?? review?.latest.nodes.find((node) => node.key === key)?.name
    ?? draft?.externals.find((node) => `x:${node.id}` === key)?.name
    ?? monitored.find((node) => `n:${node.id}` === key)?.name ?? key
  const nodeKeys = new Set(availableNodes.map((node) => `n:${node.id}`))
  const comparison = review && draft ? compareLayouts(graph.layout, draft, review.latest.layout, review.choices, nodeKeys, nameOf) : null
  const unresolved = comparison?.conflicts.some(({ key, draft }) =>
    review?.choices[key] !== "latest" && !(draft && review?.choices[key] === "draft"))
  const draftKeys = new Set([...nodeKeys, ...(draft?.externals ?? []).map((node) => `x:${node.id}`)])
  const invalidReferences = checkedNodes ? draft?.edges.filter((edge) =>
    !draftKeys.has(edge.from) || !draftKeys.has(edge.to) || !nodeKeys.has(`n:${edge.measurer}`)) ?? [] : []

  function finishSave(next: LinkGraph) {
    setGraph(next)
    setDraft(null)
    setReview(null)
    setCheckedNodes(null)
    setSaveError("")
    toast.success("拓扑已保存")
  }

  async function checkLatest(base: Layout, current: Layout) {
    try {
      const [next, { nodes }] = await Promise.all([api<LinkGraph>("/links"), api<{ nodes: Node[] }>("/nodes")])
      setCheckedNodes(nodes)
      if (sameLayoutData(base, next.layout)) {
        setGraph(next)
        return
      }
      const merged = compareLayouts(base, current, next.layout, {}, new Set(nodes.map((node) => `n:${node.id}`)), nameOf)
      if (merged.conflicts.length === 0 && sameLayoutData(merged.layout, next.layout)) finishSave(next)
      else setReview({ latest: next, choices: {} })
    } catch (e) {
      setSaveError(`核对拓扑失败 · ${(e as Error).message}`)
    }
  }

  async function reviewSave() {
    if (!draft || !graph || editorBusy || formOpen) return
    setSaving(true)
    await checkLatest(graph.layout, draft)
    setSaving(false)
  }

  function applyReview() {
    if (!review || !comparison || unresolved) return
    setGraph(review.latest)
    setDraft(comparison.layout)
    setReview(null)
    setSaveError("")
  }

  async function save() {
    if (!draft || !graph || formOpen || editorBusy || invalidReferences.length > 0) return
    const invalid = draft.edges.find((edge) => !validTcpPort(edge.port))
    if (invalid) {
      setSelected(`m:${invalid.id}`)
      setSaveError("请先修正连线的目标 TCP 端口。")
      return
    }
    setSaving(true)
    setSaveError("")
    try {
      const next = await api<LinkGraph>("/links/layout", { method: "PUT", body: JSON.stringify(draft) })
      finishSave(next)
    } catch (e) {
      setSaveError((e as Error).message)
      if (e instanceof ApiError && e.status === 409) await checkLatest(graph.layout, draft)
    } finally {
      setSaving(false)
    }
  }

  function stop() {
    setDraft(null)
    setReview(null)
    setCheckedNodes(null)
    setAdding(null)
    setEdgeForm(null)
    setPicking(false)
    setSaveError("")
    setSelected(null)
  }

  const selectedEdge = view.edges.find((e) => e.key === selected)
  const selectedNode = view.nodes.find((n) => n.key === selected)
  const selectedRoute = editing ? undefined : paths.find((p) => routeKey(p) === selected)
  const names = routeNames(view.nodes, points)
  const panel = draft && picking ? (
    <PointsPanel draft={draft} candidates={pickable} monitored={availableNodes} setDraft={setDraft} onClose={() => setPicking(false)} />
  ) : draft && edgeForm ? (
    <AddEdgePanel value={edgeForm} monitored={availableNodes} externals={draft.externals}
      services={view.nodes.find((node) => node.key === edgeForm.to)?.services.filter((service) => service.running === true) ?? []}
      onChange={setEdgeForm} onConnect={connect} onClose={() => setEdgeForm(null)} />
  ) : draft && adding ? (
    <div className="space-y-4">
      <PanelTitle title="添加外部节点" onClose={() => setAdding(null)} />
      <ExternalFields value={adding} onChange={(patch) => setAdding({ ...adding, ...patch })} />
      <Button
        disabled={!adding.name.trim() || !adding.host}
        onClick={() => {
          setDraft({ ...draft, externals: [...draft.externals, adding] })
          setSelected(`x:${adding.id}`)
          setAdding(null)
        }}
      >
        添加
      </Button>
    </div>
  ) : selectedRoute ? (
    <div className="space-y-4">
      <PanelTitle title={routeTitle(selectedRoute, names)} onClose={() => setSelected(null)} />
      <RouteDetail path={selectedRoute} names={names} nodes={view.nodes} measurers={monitored}
        vantage={{ points, edges: graph.edges }} onSelect={setSelected} />
    </div>
  ) : selectedEdge ? (
    <EdgePanel edge={selectedEdge} nodes={view.nodes} monitored={availableNodes} editing={editing} draft={draft ?? graph.layout} setDraft={setDraft} onClose={() => setSelected(null)} />
  ) : selectedNode ? (
    <NodePanel node={selectedNode} editing={editing} draft={draft ?? graph.layout} setDraft={setDraft}
      onClose={() => setSelected(null)} onSelect={setSelected} onConnectFrom={editing && availableNodes.length > 0 ? beginEdge : undefined} />
  ) : null
  const passing = !editing && selected && (selectedEdge || selectedNode) ? through(paths, view.edges, selected).paths : paths
  const narrowed = !selectedRoute && !!(selectedEdge || selectedNode)
  const canvasEditing = editing && !editorBusy && !formOpen
  const nodesPage = (
    <Button asChild variant="outline"><a href="/admin/nodes">前往节点页</a></Button>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {editing ? (
          view.nodes.length > 0 && <p className="text-sm text-muted-foreground">拖动卡片调整位置；从卡片右侧圆点拖到另一张卡片连线。</p>
        ) : (
          <div title={`每段由测量节点做 TCP 握手，每 ${graph.interval} 秒一次，取近 ${graph.window / 60} 分钟中位数`}>
            {graph.nodes.length > 0 && <Stats edges={view.edges} paths={paths} />}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {editing ? (
            <>
              {view.nodes.length > 0 && (availableNodes.length > 0
                ? <Button variant="outline" disabled={editorBusy || formOpen} onClick={() => beginEdge()}><Plus /> 添加连线</Button>
                : nodesPage)}
              <Button variant="outline" disabled={editorBusy || formOpen} onClick={() => { setSelected(null); setAdding(newExternal()) }}><Plus /> 外部节点</Button>
              <Button variant="outline" disabled={editorBusy || formOpen} aria-pressed={picking} onClick={() => { setSelected(null); setPicking(!picking) }}>我的测试点</Button>
              <Button variant="ghost" onClick={stop} disabled={saving}>取消</Button>
              <Button onClick={save} disabled={editorBusy || formOpen || !dirty || invalidReferences.length > 0} aria-label="保存拓扑" aria-busy={saving}>
                {saving ? "保存拓扑中…" : "保存拓扑"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" size="icon" onClick={load} aria-label="刷新" title="刷新"><RefreshCw /></Button>
              {view.nodes.length > 0 && monitored.length === 0 && nodesPage}
              <Button variant="outline" onClick={openEditor}><Pencil /> 编辑拓扑</Button>
              {view.nodes.length > 0 && monitored.length > 0 && (
                <Button onClick={() => beginEdge()}><Plus /> 添加连线</Button>
              )}
            </>
          )}
        </div>
      </div>

      {(saveError || loadError) && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{saveError || loadError}</p>
          {editing && saveError && !review && <Button variant="outline" size="sm" disabled={saving || formOpen} onClick={reviewSave}>核对最新拓扑</Button>}
        </div>
      )}
      {review && comparison && (
        <section aria-label="核对拓扑修改" className="space-y-3 rounded-lg border p-4">
          <h3 className="text-sm font-medium">核对拓扑修改</h3>
          {comparison.conflicts.length === 0 ? (
            <p className="text-sm text-muted-foreground">两边的修改可以合并。应用后可继续编辑，再保存拓扑。</p>
          ) : comparison.conflicts.map((conflict) => (
            <fieldset key={conflict.key} className="space-y-2">
              <legend className="text-xs font-medium">{conflict.label}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(["draft", "latest"] as const).map((value) => {
                  const option = conflict[value]
                  return option && (
                    <label key={value} className="flex cursor-pointer items-start gap-2 rounded-md border p-2 text-sm">
                      <input type="radio" name={conflict.key} className="mt-1 accent-primary"
                        checked={review.choices[conflict.key] === value}
                        onChange={() => setReview({ ...review, choices: { ...review.choices, [conflict.key]: value } })} />
                      <span className="min-w-0 wrap-anywhere"><span className="block text-xs text-muted-foreground">{option.label}</span>{option.description}</span>
                    </label>
                  )
                })}
              </div>
            </fieldset>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={applyReview} disabled={unresolved}>应用合并</Button>
            <Button variant="ghost" size="sm" onClick={() => setReview(null)}>返回草稿</Button>
          </div>
        </section>
      )}
      {draft && !review && invalidReferences.length > 0 && (
        <section aria-label="失效连线" className="space-y-2 rounded-lg border p-4">
          <p role="alert" className="text-sm text-destructive">以下连线引用的端点或测量节点已不存在。请处理后保存。</p>
          <ul className="space-y-1 text-sm">
            {invalidReferences.map((edge) => (
              <li key={edge.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="wrap-anywhere">{nameOf(edge.from)} → {nameOf(edge.to)}:{edge.port}，由 {nameOf(`n:${edge.measurer}`)} 测量</span>
                <Button variant="ghost" size="sm" disabled={saving || formOpen} onClick={() => {
                  setDraft({ ...draft, edges: draft.edges.filter((item) => item.id !== edge.id) })
                  setSaveError("")
                }}>移除此连线</Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="flex flex-col gap-4 lg:flex-row">
        {view.nodes.length === 0 ? !panel && (
          <div className="min-w-0 flex-1 space-y-3 rounded-xl border px-4 py-12 text-center">
            <p className="text-sm text-muted-foreground">
              {monitored.length > 0 ? "还没有链路。" : "至少需要一个监控节点才能测量链路。"}
            </p>
            {monitored.length > 0
              ? <Button onClick={() => beginEdge()}><Plus /> 添加连线</Button>
              : nodesPage}
          </div>
        ) : (
          <div className="min-w-0 flex-1">
            <Canvas
              nodes={view.nodes}
              edges={view.edges}
              positions={view.positions}
              flag={flag}
              measurers={monitored}
              vantage={editing ? undefined : { points, point: chosenPoint, onChange: setPoint }}
              showAddress
              editing={canvasEditing}
              selected={selected}
              onSelect={editorBusy || formOpen ? undefined : (key) => { setPicking(false); setSelected(key) }}
              onMove={canvasEditing ? (key, at) => setDraft((current) => current && ({ ...current, positions: { ...current.positions, [key]: at } })) : undefined}
              onConnect={canvasEditing ? beginEdge : undefined}
            />
          </div>
        )}
        {panel && (
          <Card ref={detail} tabIndex={-1} role="region" aria-label="拓扑详情" inert={editorBusy} className={`w-full min-w-0 shrink-0 gap-4 p-4 ${view.nodes.length === 0 ? "sm:max-w-md" : "lg:w-80"} ${formOpen ? "order-first lg:order-none" : ""}`}>
            {panel}
          </Card>
        )}
      </div>

      {!editing && <Monitor paths={passing} names={names} selected={selected} narrowed={narrowed}
        onClear={() => setSelected(null)} onSelect={(key) => {
          setSelected(key)
          requestAnimationFrame(() => detail.current?.focus())
        }} />}

      {leaving && (
        <ConfirmDialog
          title="放弃未保存的拓扑修改？"
          description="离开后，本次对外部节点、连线和位置的修改都会丢失。"
          confirmLabel="放弃修改"
          onClose={() => { leaving(false); setLeaving(null) }}
          onConfirm={() => { leaving(true); setLeaving(null); stop() }}
        />
      )}
    </div>
  )
}
