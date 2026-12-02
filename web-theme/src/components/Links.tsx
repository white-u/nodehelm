import { useEffect, useMemo, useRef, useState } from "react"
import { Globe, X } from "lucide-react"

import {
  autoPositions, bundleOf, Canvas, chains, drawnNodes, edgeNotices, handshake, latencyText, measurementName, MODULES, region,
  Stats, TONE, usesAlternateMeasurer, type LinkEdge, type LinkNode, type MeasuringNode,
} from "@/components/LinkCanvas"
import { FLAGS } from "@/components/NodeCard"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { api, ApiError } from "@/lib/api"

// The hub's `GET /api/links`, which answers signed-in callers only. Read-only
// here, and without addresses; the panel edits the topology.

type LinkGraph = {
  layout: { positions: Record<string, [number, number]> }
  nodes: LinkNode[]
  edges: LinkEdge[]
  ignored: LinkEdge[]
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

function HopFacts({ edge, graph, measurers, titled }: { edge: LinkEdge; graph: LinkGraph; measurers: readonly MeasuringNode[]; titled: boolean }) {
  const source = measurers.find((n) => n.id === edge.measurer) ?? graph.nodes.find((n) => n.id === edge.measurer)
  const delegated = usesAlternateMeasurer(edge)
  const status = handshake(edge, source)
  const rows: [string, React.ReactNode, string?][] = [
    ["类型", edge.auto ? "realm 转发" : edge.ping ? `延迟监控「${edge.name}」` : "手动测量"],
    ...edge.ping ? [] : [["目标端口", String(edge.port)] as [string, string]],
    ["测量节点", `${measurementName(edge, source)}${delegated ? "（代测）" : ""}`],
    ["测量结果", status.text, TONE[status.state]],
    ["延迟中位数", `${latencyText(edge)}${edge.baseline !== null ? `（平时 ${edge.baseline} ms）` : ""}`],
    ["握手失败率", edge.loss === null ? "—" : `${edge.loss}%`],
  ]
  if (edge.listen !== undefined) rows.splice(1, 0, ["监听端口", String(edge.listen)])
  return (
    <div className={titled ? "space-y-2 border-t pt-3" : "space-y-2"}>
      {titled && <h4 className="text-sm font-medium tabular-nums">{edge.auto ? `监听 ${edge.listen} → ${edge.port}` : `目标端口 ${edge.port}`}</h4>}
      <Facts rows={rows} />
      {delegated && <p className="text-xs text-muted-foreground">实际起点的 TCP 可达性待确认。</p>}
      {edgeNotices(edge).map((notice) => <p key={notice} className="text-sm text-amber-700 dark:text-amber-400">{notice}</p>)}
    </div>
  )
}

function Detail({ graph, selected, measurers }: { graph: LinkGraph; selected: string; measurers: readonly MeasuringNode[] }) {
  const name = (key: string) => graph.nodes.find((n) => n.key === key)?.name ?? key
  // Parallel hops drawn as one line, such as two forwards from A to B, show together.
  const hops = bundleOf(graph.edges, selected)
  if (hops.length) {
    return (
      <>
        <h3 className="pr-8 font-medium wrap-anywhere">{name(hops[0].from)} → {name(hops[0].to)}</h3>
        {hops.map((edge) => <HopFacts key={edge.key} edge={edge} graph={graph} measurers={measurers} titled={hops.length > 1} />)}
      </>
    )
  }
  const node = graph.nodes.find((n) => n.key === selected)
  if (!node) return null
  const rows: [string, React.ReactNode, string?][] = []
  if (node.kind === "origin") rows.push(["类型", "链路起点（延迟监控）"])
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
  const [graph, setGraph] = useState<LinkGraph | null>(null)
  const [error, setError] = useState("")
  const [selected, setSelected] = useState<string | null>(null)
  const detail = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const next = await api<LinkGraph>("/links")
        if (!live) return
        setGraph({ ...next, nodes: drawnNodes(next.nodes, next.edges, next.ignored) })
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
  const positions = useMemo(
    () => (graph ? { ...autoPositions(graph.nodes, graph.edges), ...graph.layout.positions } : {}),
    [graph],
  )
  const paths = useMemo(() => (graph ? chains(graph.edges) : []), [graph])

  if (!graph) return error ? <p className="py-16 text-center text-sm text-destructive">{error}</p> : <Skeleton className="h-96" />
  if (graph.nodes.length === 0) return <p className="py-16 text-center text-sm text-muted-foreground">还没有链路</p>

  // A selection the last refresh dropped closes its panel.
  const shown = selected && (graph.edges.some((e) => e.key === selected) || graph.nodes.some((n) => n.key === selected)) ? selected : null

  return (
    <div className="space-y-4">
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div title={`每段由测量节点做 TCP 握手，每 ${graph.interval} 秒一次，取近 ${graph.window / 60} 分钟中位数`}>
        <Stats edges={graph.edges} paths={paths} />
      </div>
      <Canvas nodes={graph.nodes} edges={graph.edges} positions={positions} flag={flag} measurers={measurers} selected={shown}
        onSelect={(key) => {
          setSelected(key)
          if (key) requestAnimationFrame(() => detail.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }))
        }} />
      {/* Under the topology, so it keeps its full width. */}
      {shown && (
        <Card ref={detail} tabIndex={-1} role="region" aria-label="拓扑详情" className="relative w-full gap-4 p-4 lg:max-w-2xl">
          <Button variant="ghost" size="icon" className="absolute top-2 right-2" onClick={() => setSelected(null)} aria-label="关闭"><X /></Button>
          <Detail graph={graph} selected={shown} measurers={measurers} />
        </Card>
      )}
    </div>
  )
}
