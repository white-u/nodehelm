import { useEffect, useMemo, useRef, useState } from "react"
import { Globe, X } from "lucide-react"

import {
  autoPositions, Canvas, chains, edgeNotices, fromVantage, handshake, latencyText, measurementName, Monitor, MODULES, placeVantage, region,
  RouteDetail, routeKey, routeNames, routeTitle,
  Stats, through, TONE, usesAlternateMeasurer, vantagePoints, type LinkEdge, type LinkNode, type MeasuringNode,
} from "@/components/LinkCanvas"
import { FLAGS } from "@/components/NodeCard"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { api, ApiError } from "@/lib/api"

// The hub's `GET /api/links`, which answers signed-in callers only. Read-only
// here, and without addresses; the panel edits the topology.

type LinkGraph = {
  layout: { positions: Record<string, [number, number]>; points?: number[] }
  nodes: LinkNode[]
  edges: LinkEdge[]
  interval: number
  window: number
}

function flag(country: string) {
  const url = country && FLAGS[country]
  return url
    ? <img src={url} alt="" className="h-3.5 w-[21px] shrink-0 rounded-[2px] object-cover ring-1 ring-slate-400/40" />
    : <Globe className="size-3.5 shrink-0 text-slate-500" />
}

function Facts({ rows }: { rows: [string, React.ReactNode, string?][] }) {
  return (
    <dl className="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-1.5 text-sm">
      {rows.map(([k, v, tone]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className={`tabular-nums ${tone ?? ""}`}>{v}</dd></div>)}
    </dl>
  )
}

type Shown = { nodes: LinkNode[]; edges: LinkEdge[] }

function Detail({ graph, selected, measurers }: { graph: Shown; selected: string; measurers: readonly MeasuringNode[] }) {
  const name = (key: string) => graph.nodes.find((n) => n.key === key)?.name ?? key
  const edge = graph.edges.find((e) => e.key === selected)
  if (edge) {
    const source = measurers.find((n) => n.id === edge.measurer) ?? graph.nodes.find((n) => n.id === edge.measurer)
    const delegated = usesAlternateMeasurer(edge)
    const status = handshake(edge, source)
    const rows: [string, React.ReactNode, string?][] = [
      ["类型", edge.auto ? "realm 转发" : edge.ping ? `延迟探测「${edge.name}」` : "手动测量"],
      ["目标端口", String(edge.port)],
      ["测量节点", `${measurementName(edge, source)}${delegated ? "（代测）" : ""}`],
      ["测量结果", status.text, TONE[status.state]],
      ["延迟中位数", `${latencyText(edge)}${edge.baseline !== null ? `（平时 ${edge.baseline} ms）` : ""}`],
      ["握手失败率", edge.loss === null ? "—" : `${edge.loss}%`],
    ]
    if (edge.listen !== undefined) rows.splice(1, 0, ["监听端口", String(edge.listen)])
    return (
      <>
        <h3 className="pr-8 font-medium wrap-anywhere">{name(edge.from)} → {name(edge.to)}</h3>
        <Facts rows={rows} />
        {delegated && <p className="text-xs text-muted-foreground">实际起点的 TCP 可达性待确认。</p>}
        {edgeNotices(edge).map((notice) => <p key={notice} className="text-sm text-amber-700 dark:text-amber-400">{notice}</p>)}
      </>
    )
  }
  const node = graph.nodes.find((n) => n.key === selected)
  if (!node) return null
  const rows: [string, React.ReactNode, string?][] = []
  if (node.online !== undefined) rows.push(["状态", node.online ? "在线" : "离线"])
  if (node.country) rows.push(["地区", region(node.country)])
  if (node.label) rows.push(["标签", node.label])
  if (node.services.length) {
    rows.push(["服务", node.services.map((s) => (
      <div key={`${s.module}${s.port}`} className={s.running === false ? "text-red-600" : ""}>
        {MODULES[s.module] ?? s.module} {s.port}{s.running === false ? "（未运行）" : ""}
      </div>
    ))])
  }
  return (
    <>
      <h3 className="flex items-center gap-2 pr-8 font-medium wrap-anywhere">{flag(node.country)}{node.name}</h3>
      {rows.length > 0 && <Facts rows={rows} />}
    </>
  )
}

export function Links({ onSessionExpired, measurers = [] }: { onSessionExpired: () => void; measurers?: readonly MeasuringNode[] }) {
  const detail = useRef<HTMLDivElement>(null)
  const [graph, setGraph] = useState<LinkGraph | null>(null)
  const [error, setError] = useState("")
  const [selected, setSelected] = useState<string | null>(null)
  const [point, setPoint] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const next = await api<LinkGraph>("/links")
        if (!live) return
        setGraph(next)
        setError("")
      } catch (err) {
        if (!live) return
        if (err instanceof ApiError && err.status === 401) {
          setGraph(null)
          setSelected(null)
          onSessionExpired()
        }
        setError((err as Error).message)
      }
      timer = setTimeout(load, 30_000)
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [onSessionExpired])
  const points = useMemo(() => (graph ? vantagePoints(graph.nodes, graph.edges, graph.layout.points ?? []) : []), [graph])
  const chosenPoint = points.find((n) => n.key === point)?.key ?? points[0]?.key ?? ""
  // Test points fold into 我, seen from one of them at a time.
  const view = useMemo(() => (graph ? fromVantage(graph.nodes, graph.edges, points, chosenPoint) : null), [graph, points, chosenPoint])
  const positions = useMemo(
    () => (graph && view ? placeVantage({ ...autoPositions(view.nodes, view.edges), ...graph.layout.positions }, view.nodes, view.edges) : {}),
    [graph, view],
  )
  const paths = useMemo(() => (view ? chains(view.edges) : []), [view])

  if (!graph || !view) return error ? <p className="py-16 text-center text-sm text-destructive">{error}</p> : <Skeleton className="h-96" />
  if (graph.nodes.length === 0) return <p className="py-16 text-center text-sm text-muted-foreground">还没有链路</p>

  // A selection the last refresh dropped closes its panel.
  const route = paths.find((p) => routeKey(p) === selected)
  const shown = selected && (route || view.edges.some((e) => e.key === selected) || view.nodes.some((n) => n.key === selected)) ? selected : null
  const names = routeNames(view.nodes, points)

  return (
    <div className="space-y-4">
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div title={`每段由测量节点做 TCP 握手，每 ${graph.interval} 秒一次，取近 ${graph.window / 60} 分钟中位数`}>
        <Stats edges={view.edges} paths={paths} />
      </div>
      <div className="flex flex-col gap-4 lg:flex-row">
        <div className="min-w-0 flex-1">
          <Canvas nodes={view.nodes} edges={view.edges} positions={positions} flag={flag} measurers={measurers}
            vantage={{ points, point: chosenPoint, onChange: setPoint }} selected={shown} onSelect={setSelected} />
        </div>
        {shown && (
          <Card ref={detail} tabIndex={-1} role="region" aria-label="拓扑详情" className="relative w-full shrink-0 gap-4 p-4 lg:w-80">
            <Button variant="ghost" size="icon" className="absolute top-2 right-2" onClick={() => setSelected(null)} aria-label="关闭"><X /></Button>
            {route ? <>
              <h3 className="pr-8 font-medium wrap-anywhere">{routeTitle(route, names)}</h3>
              <RouteDetail path={route} names={names} nodes={view.nodes} measurers={measurers} vantage={{ points, edges: graph.edges }} onSelect={setSelected} />
            </> : <Detail graph={view} selected={shown} measurers={measurers} />}
          </Card>
        )}
      </div>
      <Monitor paths={shown && !route ? through(paths, view.edges, shown).paths : paths} names={names} selected={shown}
        narrowed={!!shown && !route}
        onClear={() => setSelected(null)} onSelect={(key) => {
          setSelected(key)
          requestAnimationFrame(() => detail.current?.focus())
        }} />
    </div>
  )
}
