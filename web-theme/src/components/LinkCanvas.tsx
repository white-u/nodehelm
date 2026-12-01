// The link topology as drawn. The same file serves the panel and the default
// theme (web-theme/src/components/LinkCanvas.tsx); keep the two copies equal.
// Each passes in how it draws a flag.

import { ChevronRight, TriangleAlert } from "lucide-react"
import { useId, useRef, useState } from "react"

// ---- what /api/links returns ----

export type LinkNode = {
  key: string
  kind: "node" | "external" | "target" | "me"
  id?: number
  name: string
  address: string
  label: string
  country: string
  online?: boolean
  managed: boolean
  services: { module: string; port: number; name: string; running: boolean | null }[]
}
export type LinkState = "ok" | "high" | "down" | "unknown"
export type LinkEdge = {
  key: string
  auto: boolean
  from: string
  to: string
  listen?: number
  port: number
  name: string
  target: string
  measurer: number
  measurer_online?: boolean
  service: string | null
  issue: string | null
  management_stale?: "source" | "target" | "both"
  probe: number | null
  probe_paused?: boolean
  /** A first hop drawn from a latency probe of the panel. */
  ping?: { task: number; interval: number; forward: boolean }
  last: number | null
  latency: number | null
  loss: number | null
  baseline: number | null
  state: LinkState
  /** Drawn from an unsaved draft. */
  pending?: boolean
  /** The test point a hop drawn from 我 starts at. */
  source?: string
}

const ISSUES: Record<string, string> = {
  forward_down: "转发规则未运行",
  no_service: "未识别到目标端口的受管服务",
  service_down: "目标服务未运行",
  loop: "转发形成环路",
  no_address: "目标节点没有可用地址",
  ambiguous_target: "目标地址对应多个节点，实际归属待确认",
}
const STALE = {
  source: "源转发规则状态待确认",
  target: "目标服务状态待确认",
  both: "源转发规则与目标服务状态待确认",
}
export const TONE: Record<LinkState, string> = {
  ok: "text-emerald-600 dark:text-emerald-400",
  high: "text-amber-600 dark:text-amber-400",
  down: "text-red-600 dark:text-red-400",
  unknown: "text-muted-foreground",
}
// On the canvas, which is dark in either page theme.
const STROKE: Record<LinkState, string> = { ok: "#6ee7b7", high: "#fcd34d", down: "#fca5a5", unknown: "#94a3b8" }
const ROLES = {
  me: { text: "测试点", color: "#f472b6" },
  monitor: { text: "监控节点", color: "#64748b" },
  entry: { text: "入口", color: "#f59e0b" },
  relay: { text: "中转", color: "#10b981" },
  landing: { text: "落地", color: "#38bdf8" },
  endpoint: { text: "入口／落地", color: "#38bdf8" },
  external: { text: "外部", color: "#a78bfa" },
  target: { text: "地址", color: "#64748b" },
}
export const MODULES: Record<string, string> = { snell: "Snell", sb: "singbox" }
const REGIONS = new Intl.DisplayNames(["zh-CN"], { type: "region", style: "short" })

export const CARD_W = 176
export const CARD_H = 44
export const COL = 352
export const ROW = 68
export const PAD = 36
const GAP = COL - CARD_W
const DIRECT_GAP = 96
/** Room per hop on a card edge, so labels of hops sharing a card stay apart. */
const LANE = 26

export function latencyText(e: Pick<LinkEdge, "latency">) {
  return e.latency === null ? "—" : `${e.latency} ms`
}

export function validTcpPort(port: number) {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function awaitingMeasurer(e: Pick<LinkEdge, "probe" | "state" | "last">, online: boolean | undefined) {
  return online === false && e.probe !== null && e.state === "unknown" && e.last === null
}

export type MeasuringNode = { id?: number; name: string; online?: boolean }

export function usesAlternateMeasurer(e: LinkEdge) {
  return (e.source ?? e.from) !== `n:${e.measurer}`
}

export function measurementName(e: LinkEdge, source?: MeasuringNode) {
  return source?.name ?? `节点 #${e.measurer}`
}

/** Reports only the result from the measuring node. */
export function handshake(e: LinkEdge, source?: MeasuringNode): { text: string; state: LinkState } {
  if (e.pending) return { text: "待保存", state: "unknown" }
  if (e.probe_paused || e.issue === "over_limit") return { text: "探测名额已满，暂停测量", state: "unknown" }
  if (awaitingMeasurer(e, e.measurer_online ?? source?.online)) return { text: "等待测量节点上线", state: "unknown" }
  if (e.state === "unknown") return { text: e.probe === null && !e.ping ? "尚未测量" : "等待采样", state: "unknown" }
  if (e.loss === 100) return { text: "TCP 握手全部失败", state: "down" }
  if (e.state === "down") return { text: "TCP 握手失败率偏高", state: "down" }
  if (e.state === "high") return { text: "TCP 延迟偏高", state: "high" }
  if (e.loss !== null && e.loss > 0) return { text: "TCP 握手部分失败", state: "high" }
  return { text: "TCP 握手正常", state: "ok" }
}

export function edgeNotices(e: LinkEdge) {
  const issue = e.issue && e.issue !== "over_limit" ? ISSUES[e.issue] ?? e.issue : ""
  const port = e.ping && !e.ping.forward ? `测的是 ${e.port} 端口，不是转发端口，不计入全程` : ""
  return [issue, port, e.management_stale ? STALE[e.management_stale] : ""].filter(Boolean)
}

function edgeLabel(e: LinkEdge) {
  return validTcpPort(e.port) ? `TCP · ${e.port}` : "TCP"
}

export function region(code: string) {
  try {
    return code ? REGIONS.of(code) ?? code : ""
  } catch {
    return code
  }
}

function canFollowForward(edge: LinkEdge) {
  return edge.issue !== "ambiguous_target" && edge.service !== "Snell" && edge.service !== "singbox"
}

/** A card's part in the chains it is on. */
function roleOf(n: LinkNode, edges: LinkEdge[]): keyof typeof ROLES {
  if (n.kind !== "node") return n.kind
  const into = edges.filter((e) => e.to === n.key)
  const out = edges.filter((e) => e.from === n.key)
  if (!into.length) return out.length ? "entry" : "monitor"
  if (!out.length) return "landing"
  return out.some((e) => e.auto && into.some((prev) => canFollowForward(prev) && prev.port === e.listen)) ? "relay" : "endpoint"
}

// ---- layout ----

/** Cards grow with the hops on their busier side. */
function heights(nodes: LinkNode[], edges: Pick<LinkEdge, "from" | "to">[]) {
  const count = (side: "from" | "to", key: string) => edges.filter((e) => e[side] === key).length
  return new Map(nodes.map((n) => [n.key, Math.max(CARD_H, LANE * (Math.max(count("from", n.key), count("to", n.key)) + 1))]))
}

/** Columns by the longest path from an entry, so a chain reads left to right. */
export function autoPositions(nodes: LinkNode[], edges: Pick<LinkEdge, "from" | "to">[]) {
  const depth = new Map(nodes.map((n) => [n.key, 0]))
  // Relaxed at most once per node, which bounds a cycle.
  for (let round = 0; round < nodes.length; round++) {
    let moved = false
    for (const e of edges) {
      if (e.from === e.to) continue
      const next = (depth.get(e.from) ?? 0) + 1
      if (depth.has(e.to) && next > depth.get(e.to)! && next < nodes.length) {
        depth.set(e.to, next)
        moved = true
      }
    }
    if (!moved) break
  }
  const tall = heights(nodes, edges)
  const next = new Map<number, number>()
  const out: Record<string, [number, number]> = {}
  for (const n of nodes) {
    const d = depth.get(n.key) ?? 0
    const y = next.get(d) ?? PAD
    next.set(d, y + tall.get(n.key)! + ROW - CARD_H)
    out[n.key] = [PAD + d * COL, y]
  }
  return out
}

/** Follow the rule listening on the port each TCP hop reaches. */
export function chains(edges: LinkEdge[]) {
  const endpoint = (node: string, port: number) => `${node}:${port}`
  const forwards = new Map<string, LinkEdge>()
  for (const edge of edges) {
    if (edge.auto && edge.listen !== undefined) {
      forwards.set(endpoint(edge.from, edge.listen), edge)
    }
  }
  // A hand-added hop can lead to a realm rule and is never a forwarding rule itself.
  const next = (edge: LinkEdge) => canFollowForward(edge) ? forwards.get(endpoint(edge.to, edge.port)) : undefined
  const incoming = new Set(edges.map(next))
  const covered = new Set<LinkEdge>()
  const found: LinkEdge[][] = []
  function walk(first: LinkEdge) {
    const path: LinkEdge[] = []
    const seen = new Set<LinkEdge>()
    for (let edge: LinkEdge | undefined = first; edge && !seen.has(edge); edge = next(edge)) {
      seen.add(edge)
      covered.add(edge)
      path.push(edge)
    }
    found.push(path)
  }
  for (const edge of edges) if (!incoming.has(edge)) walk(edge)
  // A closed loop has no entry. Show it once so its failure is visible.
  for (const edge of edges) if (!covered.has(edge)) walk(edge)
  return found
}

/** A whole route's selection key: its first hop is its own. */
export function routeKey(path: LinkEdge[]) {
  return `route:${path[0].key}`
}

/** The chains through a card, hop or route, and everything on them. */
export function through(paths: LinkEdge[][], edges: LinkEdge[], key: string) {
  const route = paths.find((p) => routeKey(p) === key)
  if (route) return { paths: [route], keys: new Set([key, ...route.flatMap((e) => [e.key, e.from, e.to])]) }
  const on = (e: LinkEdge) => e.key === key || e.from === key || e.to === key
  const found = paths.filter((p) => p.some(on))
  const keys = new Set([key])
  // A selected hop still lights its own ends when no path is available.
  for (const e of [...found.flat(), ...edges.filter(on)]) keys.add(e.key).add(e.from).add(e.to)
  return { paths: found, keys }
}

// ---- the viewer ----

/** The card standing for the viewer, measured from one test point at a time. */
export const ME = "me"

/**
 * Test points: the chosen monitored nodes that only reach entries, as a latency
 * probe or a hand-added hop does, with nothing arriving and no forwarding of
 * their own.
 */
export function vantagePoints(nodes: LinkNode[], edges: LinkEdge[], chosen: readonly number[]) {
  const leads = new Set(edges.map((e) => e.from))
  return nodes.filter((n) => {
    if (n.kind !== "node" || n.id === undefined || !chosen.includes(n.id) || edges.some((e) => e.to === n.key)) return false
    const out = edges.filter((e) => e.from === n.key)
    return out.length > 0 && out.every((e) => !e.auto && leads.has(e.to))
  })
}

/** The topology as one test point sees it: the points fold into one card. */
export function fromVantage(nodes: LinkNode[], edges: LinkEdge[], points: LinkNode[], point: string | null) {
  const chosen = points.find((n) => n.key === point) ?? points[0]
  if (!chosen) return { nodes, edges }
  const folded = new Set(points.map((n) => n.key))
  const me: LinkNode = { ...chosen, key: ME, kind: "me", name: "我", label: chosen.name, address: "", services: [] }
  return {
    nodes: [me, ...nodes.filter((n) => !folded.has(n.key))],
    edges: edges.flatMap((e) => !folded.has(e.from) ? [e] : e.from === chosen.key ? [{ ...e, from: ME, source: e.from }] : []),
  }
}

/** Keeps the viewer's card in a column of its own, left of everything else. */
export function placeVantage(positions: Record<string, [number, number]>, nodes: LinkNode[], edges: LinkEdge[]) {
  if (!nodes.some((n) => n.key === ME)) return positions
  const others = nodes.filter((n) => n.key !== ME).map((n) => positions[n.key] ?? [PAD, PAD])
  const shift = Math.max(0, PAD + COL - Math.min(...others.map(([x]) => x)))
  const out = Object.fromEntries(Object.entries(positions).map(([key, [x, y]]) => [key, [x + shift, y] as [number, number]]))
  const targets = edges.filter((e) => e.from === ME).map((e) => out[e.to]?.[1] ?? PAD)
  out[ME] = [PAD, targets.length ? Math.round(targets.reduce((a, b) => a + b, 0) / targets.length) : PAD]
  return out
}

/** A successful handshake can coexist with a stopped forwarding rule. A probe
 * run from a third node describes that node's reachability, not this hop's. */
function forwardingBlocked(e: LinkEdge) {
  return e.issue === "forward_down" || e.issue === "service_down" || e.issue === "loop"
}

function hopState(e: LinkEdge): LinkState {
  if (e.pending) return "unknown"
  if (forwardingBlocked(e)) return "down"
  if (usesAlternateMeasurer(e) || e.issue === "ambiguous_target" || e.probe_paused) return "unknown"
  if (e.state === "down") return "down"
  if ((e.auto && e.management_stale) || (e.issue && e.issue !== "no_service") || e.latency === null) return "unknown"
  return e.state
}

export function totalOf(path: LinkEdge[]): { text: string; state: LinkState; ms: number | null } {
  const states = path.map(hopState)
  if (states.includes("down")) return { text: "异常", state: "down", ms: null }
  if (states.includes("unknown")) return { text: "—", state: "unknown", ms: null }
  const ms = path.reduce((sum, e) => sum + e.latency!, 0)
  return { text: `≈ ${ms} ms`, state: states.includes("high") ? "high" : "ok", ms }
}

/**
 * Where each hop leaves and enters its cards. Hops sharing a card edge spread
 * along it, ordered by where they head, so they neither cross at the card nor
 * stack their labels.
 */
function ports(edges: LinkEdge[], at: (key: string) => [number, number], tall: Map<string, number>) {
  const spread = (side: "from" | "to", other: "from" | "to") => {
    const groups = new Map<string, LinkEdge[]>()
    for (const e of edges) groups.set(e[side], [...(groups.get(e[side]) ?? []), e])
    const y = new Map<string, number>()
    for (const [key, list] of groups) {
      list.sort((a, b) => at(a[other])[1] - at(b[other])[1] || a.key.localeCompare(b.key))
      const h = tall.get(key) ?? CARD_H
      list.forEach((e, i) => y.set(e.key, at(key)[1] + (h * (i + 1)) / (list.length + 1)))
    }
    return y
  }
  return { out: spread("from", "to"), in: spread("to", "from") }
}

type LinkRoute = { d: string; label: [number, number]; right: number }

/** A right-angled path with rounded corners, turning in the gutter before the target. */
function route(ax: number, ay: number, bx: number, by: number): LinkRoute {
  const mid = Math.max(ax + 24, bx - GAP / 2)
  const label: [number, number] = [bx - Math.min(bx - ax, GAP) / 2, by]
  const dy = by - ay
  if (Math.abs(dy) < 1) return { d: `M${ax},${ay} H${bx}`, label, right: bx }
  const r = Math.min(12, Math.abs(dy) / 2, mid - ax)
  const s = Math.sign(dy)
  return {
    d: `M${ax},${ay} H${mid - r} Q${mid},${ay} ${mid},${ay + s * r} V${by - s * r} Q${mid},${by} ${mid + r},${by} H${bx}`,
    label, right: bx,
  }
}

/** Each return edge has its own labeled lane under the cards. */
function returnRoute(
  ax: number, ay: number, bx: number, by: number, lane: number,
  sourceFraction: number, targetFraction: number, targetBottom: number,
): LinkRoute {
  const enterFromBelow = bx < PAD
  const approach = enterFromBelow ? bx + CARD_W * targetFraction : bx - (10 + 18 * (1 - targetFraction))
  // The label needs a full gutter even when two cards have been dragged close together.
  const departure = Math.max(ax + 10 + 18 * sourceFraction, approach + GAP)
  const arrival = enterFromBelow ? `V${targetBottom}` : `V${by} H${bx}`
  return {
    d: `M${ax},${ay} H${departure} V${lane} H${approach} ${arrival}`,
    label: [(departure + approach) / 2, lane],
    right: departure,
  }
}

// ---- canvas ----

type Drag = { pointer: number } & (
  | { kind: "move"; key: string; dx: number; dy: number; startX: number; startY: number }
  | { kind: "connect"; from: string; x: number; y: number }
)

const focusClass = "focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300"

export type Vantage = { points: LinkNode[]; point: string; onChange: (key: string) => void }

export function Canvas({ nodes, edges, positions, flag, measurers = [], vantage, showAddress = false, editing = false, selected = null, onSelect, onMove, onConnect }: {
  nodes: LinkNode[]
  /** Which test point 我 stands for, and how to choose another. */
  vantage?: Vantage
  edges: LinkEdge[]
  positions: Record<string, [number, number]>
  flag: (country: string) => React.ReactNode
  measurers?: readonly MeasuringNode[]
  showAddress?: boolean
  editing?: boolean
  selected?: string | null
  onSelect?: (key: string | null) => void
  onMove?: (key: string, at: [number, number]) => void
  onConnect?: (from: string, to: string) => void
}) {
  const marker = useId()
  const ref = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const moved = useRef(false)
  const position = (key: string) => positions[key] ?? [PAD, PAD]
  const tall = heights(nodes, edges)
  const cardsRight = Math.max(0, ...nodes.map((n) => position(n.key)[0] + CARD_W))
  const cardsBottom = Math.max(0, ...nodes.map((n) => position(n.key)[1] + tall.get(n.key)!))
  const endpoints = edges.map((e) => {
    const ax = position(e.from)[0] + CARD_W
    const bx = position(e.to)[0]
    return { e, ax, bx, detour: bx - ax < DIRECT_GAP }
  })
  const returnLanes = endpoints.filter((edge) => edge.detour).length
  const contentHeight = cardsBottom + returnLanes * LANE + PAD
  const height = Math.max(editing ? 220 : 160, contentHeight)
  const inset = editing ? 0 : (height - contentHeight) / 2
  const at = (key: string): [number, number] => {
    const [x, y] = position(key)
    return [x, y + inset]
  }
  // Outside editing, keep the selected chain in the foreground.
  const lit = !editing && selected ? through(chains(edges), edges, selected).keys : null
  const dim = (key: string) => lit !== null && !lit.has(key)
  const point = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top] as const
  }
  const y = ports(edges, at, tall)
  let lane = cardsBottom + inset
  const paths: ({ e: LinkEdge } & LinkRoute)[] = []
  for (const { e, ax, bx, detour } of endpoints) {
    const ay = y.out.get(e.key)!, by = y.in.get(e.key)!
    if (!detour) {
      paths.push({ e, ...route(ax, ay, bx, by) })
      continue
    }
    lane += LANE
    const sourceTop = at(e.from)[1], targetTop = at(e.to)[1]
    const fromHeight = tall.get(e.from)!, toHeight = tall.get(e.to)!
    paths.push({
      e,
      ...returnRoute(ax, ay, bx, by, lane, (ay - sourceTop) / fromHeight, (by - targetTop) / toHeight, targetTop + toHeight),
    })
  }
  const width = Math.max(cardsRight, ...paths.map(({ right }) => right)) + PAD
  const names = new Map(nodes.map((n) => [n.key, n.name]))
  const sources = new Map([...nodes, ...measurers].map((n) => [n.id, n]))
  function up(e: React.PointerEvent) {
    if (!drag || drag.pointer !== e.pointerId) return
    if (drag.kind === "connect") {
      const target = document.elementsFromPoint(e.clientX, e.clientY)
        .map((element) => element.closest<HTMLElement>("[data-card]"))
        .find((card) => card && ref.current?.contains(card))
      if (target?.dataset.card && target.dataset.card !== drag.from) {
        onConnect?.(drag.from, target.dataset.card)
      }
    }
    setDrag(null)
  }
  return (
    <div className="w-full min-w-0 max-w-full space-y-2">
      {edges.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {edges.some((e) => e.auto) && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="w-4 border-t border-current" /> realm 转发</span>}
          {edges.some((e) => !e.auto) && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="w-4 border-t border-dashed border-current" /> 手动测量</span>}
        </div>
      )}
      <div
        role="region"
        aria-label="链路拓扑"
        tabIndex={0}
        className="isolate min-w-0 max-w-full overflow-x-auto overscroll-x-contain rounded-xl border border-slate-800 bg-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500"
      >
        <div
          ref={ref}
          className="relative min-w-full select-none bg-[radial-gradient(#94a3b81f_1px,transparent_1px)] bg-size-[22px_22px]"
          style={{ width, height }}
          onPointerMove={(e) => {
            if (!drag || drag.pointer !== e.pointerId) return
            const [x, y] = point(e)
            if (drag.kind === "move") {
              if (!moved.current && Math.hypot(x - drag.startX, y - drag.startY) < 5) return
              moved.current = true
              onMove?.(drag.key, [Math.max(0, Math.round(x - drag.dx)), Math.max(0, Math.round(y - drag.dy))])
            } else setDrag({ ...drag, x, y })
          }}
          onPointerUp={up}
          onPointerCancel={(e) => {
            if (drag?.pointer === e.pointerId) setDrag(null)
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onSelect?.(null)
          }}
        >
          <svg aria-hidden="true" className="pointer-events-none absolute inset-0" width={width} height={height}>
            <defs>
              {(Object.keys(STROKE) as LinkState[]).map((state) => (
                <marker key={state} id={`${marker}-${state}`} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={6} markerHeight={6} orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill={STROKE[state]} />
                </marker>
              ))}
            </defs>
            {paths.map(({ e, d }) => {
              const state = hopState(e)
              return <path key={e.key} d={d} fill="none" stroke={STROKE[state]} strokeLinejoin="round"
                opacity={dim(e.key) ? 0.24 : selected === e.key ? 1 : 0.78}
                markerEnd={`url(#${marker}-${state})`}
                strokeWidth={selected === e.key ? 2.5 : 1.5} strokeDasharray={e.auto ? undefined : "5 4"} />
            })}
            {drag?.kind === "connect" && (() => {
              const [x, y] = at(drag.from)
              return <path d={`M${x + CARD_W},${y + tall.get(drag.from)! / 2} L${drag.x},${drag.y}`} stroke="#7dd3fc" strokeDasharray="4 4" />
            })()}
          </svg>
          {nodes.map((n) => {
            const [x, y] = at(n.key)
            if (n.kind === "me") {
              return (
                <div key={n.key} data-card={n.key} title="从测试点出发，测到各入口的 TCP 握手"
                  className="absolute flex items-center gap-2 rounded-lg border border-pink-400/60 bg-slate-900 px-3 text-slate-100"
                  style={{ left: x, top: y, width: CARD_W, height: tall.get(n.key) }}>
                  <span aria-hidden="true" className="absolute top-2 bottom-2 left-0 w-0.5 rounded-full" style={{ backgroundColor: ROLES.me.color }} />
                  {flag(n.country)}
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium">我</span>
                    {vantage && vantage.points.length > 1 ? (
                      <select aria-label="测试点" value={vantage.point} onChange={(e) => vantage.onChange(e.target.value)}
                        className={`block w-full truncate rounded bg-transparent text-[11px] text-slate-300 ${focusClass}`}>
                        {vantage.points.map((p) => <option key={p.key} value={p.key} className="bg-slate-900">{p.name}</option>)}
                      </select>
                    ) : <span className="block truncate text-[11px] text-slate-400">{n.label}</span>}
                  </span>
                </div>
              )
            }
            const role = ROLES[roleOf(n, edges)]
            const about = [role.text, region(n.country), n.label].filter(Boolean).join(" · ")
            const title = [n.name, about, showAddress ? n.address : "", n.online === undefined ? "" : n.online ? "在线" : "离线"].filter(Boolean).join(" · ")
            const Tag = onSelect ? "button" : "div"
            const movable = editing && onMove
            return (
              <div key={n.key} data-card={n.key} className="absolute focus-within:z-20" style={{ left: x, top: y, width: CARD_W, height: tall.get(n.key) }}>
                <Tag
                  type={onSelect ? "button" : undefined}
                  aria-label={onSelect ? n.name : undefined}
                  aria-pressed={onSelect ? selected === n.key : undefined}
                  title={title}
                  className={`relative flex size-full items-center gap-2 rounded-lg border px-3 text-left ${selected === n.key ? "border-sky-400 bg-slate-800" : "border-slate-700 bg-slate-900"} ${dim(n.key) ? "text-slate-300" : "text-slate-100"} ${n.kind === "target" ? "border-dashed" : ""} ${movable ? "touch-none cursor-grab active:cursor-grabbing" : onSelect ? "cursor-pointer" : ""} ${focusClass}`}
                  onClick={onSelect ? (e) => { if (e.detail === 0 || !moved.current) onSelect(n.key) } : undefined}
                  onDragStart={(e) => e.preventDefault()}
                  onPointerDown={(e) => {
                    if (!e.isPrimary || e.button !== 0) return
                    moved.current = false
                    if (!movable) return
                    const [px, py] = point(e)
                    e.currentTarget.setPointerCapture(e.pointerId)
                    setDrag({ kind: "move", pointer: e.pointerId, key: n.key, dx: px - x, dy: py - y, startX: px, startY: py })
                  }}
                >
                  <span aria-hidden="true" className="absolute top-2 bottom-2 left-0 w-0.5 rounded-full" style={{ backgroundColor: role.color }} />
                  {flag(n.country)}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{n.name}</span>
                    <span className="block truncate text-[11px] text-slate-400">{about}</span>
                  </span>
                  {n.online !== undefined && (
                    <span className={`size-2 shrink-0 rounded-full ${n.online ? "bg-emerald-400" : "bg-slate-500"}`} title={n.online ? "在线" : "离线"} />
                  )}
                </Tag>
                {editing && onConnect && n.kind !== "target" && (
                  <span
                    title="拖到另一张卡片以连线"
                    aria-hidden="true"
                    className="absolute top-1/2 -right-3.5 z-10 flex size-7 -translate-y-1/2 touch-none cursor-crosshair items-center justify-center"
                    onPointerDown={(e) => {
                      if (!e.isPrimary || e.button !== 0) return
                      const [x, y] = point(e)
                      e.currentTarget.setPointerCapture(e.pointerId)
                      setDrag({ kind: "connect", pointer: e.pointerId, from: n.key, x, y })
                    }}
                  >
                    <span className="size-3 rounded-full border border-sky-200 bg-sky-500" />
                  </span>
                )}
              </div>
            )
          })}
          {paths.map(({ e, label: [x, y] }) => {
            const type = e.auto ? `realm 转发${e.listen === undefined ? "" : ` · 监听 ${e.listen}`}` : "手动测量"
            const state = hopState(e)
            const source = sources.get(e.measurer)
            const status = handshake(e, source)
            const delegated = usesAlternateMeasurer(e)
            const notices = edgeNotices(e)
            const result = e.pending ? "待保存"
              : forwardingBlocked(e) ? "异常"
              : e.probe_paused || e.issue === "over_limit" ? "暂停"
              : delegated ? "代测"
              : state === "unknown" ? "待确认"
              : e.loss === 100 ? "不通"
              : latencyText(e)
            const title = [
              `${names.get(e.from) ?? e.from} → ${names.get(e.to) ?? e.to}`, type,
              validTcpPort(e.port) ? `目标端口 ${e.port}` : "目标端口未填写",
              delegated ? `${measurementName(e, source)} 代测` : "",
              status.text, e.latency !== null ? `中位 ${latencyText(e)}` : "",
              e.loss ? `握手失败 ${e.loss}%` : "", ...notices,
              !e.pending && state === "unknown" && delegated ? "实际链路待确认" : "",
            ].filter(Boolean).join(" · ")
            const Tag = onSelect ? "button" : "span"
            return (
              <Tag
                key={e.key}
                type={onSelect ? "button" : undefined}
                aria-label={onSelect ? title : undefined}
                aria-pressed={onSelect ? selected === e.key : undefined}
                title={title}
                onClick={onSelect ? () => onSelect(e.key) : undefined}
                style={{ left: x, top: y }}
                className={`absolute z-10 inline-flex h-6 -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-md border px-1.5 font-mono text-[11px] whitespace-nowrap tabular-nums text-slate-300 ${selected === e.key ? "border-sky-400 bg-slate-800" : "border-slate-700 bg-slate-950"} ${dim(e.key) ? "opacity-60 hover:opacity-100 focus-visible:opacity-100" : ""} ${focusClass}`}
              >
                <span>{edgeLabel(e)}</span>
                <span className="font-medium" style={{ color: STROKE[state] }}>{result}</span>
                {state !== "unknown" && !delegated && !forwardingBlocked(e) && !!e.loss && e.loss < 100 &&
                  <span className={state === "down" ? "text-red-300" : "text-amber-300"}>{e.loss}%</span>}
                {notices.length > 0 && <TriangleAlert aria-hidden="true" className="size-3 shrink-0 text-amber-300" />}
              </Tag>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ---- figures around the canvas ----

/** One line of headline figures. */
export function Stats({ edges, paths }: { edges: LinkEdge[]; paths: LinkEdge[][] }) {
  const totals = paths.map(totalOf)
  const timed = totals.flatMap((t) => (t.ms === null ? [] : [t.ms]))
  const states = edges.map(hopState)
  const bad = states.filter((s) => s === "down" || s === "high").length
  const unknown = states.filter((s) => s === "unknown").length
  const muted = "text-muted-foreground"
  return (
    <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
      <span title="各跳都有实际起点的测量，且未达到异常阈值">
        <b className="text-lg font-semibold tabular-nums">{totals.filter((t) => t.state === "ok").length}</b><span className={muted}>/{paths.length} 条链路正常</span>
      </span>
      <span title="有完整逐跳数据的线路，各段延迟中位数相加后再取平均">
        <b className="text-lg font-semibold tabular-nums">{timed.length ? Math.round(timed.reduce((a, b) => a + b, 0) / timed.length) : "—"}</b>
        <span className={muted}> ms 估算均值</span>
      </span>
      <span>
        <b className={`text-lg font-semibold tabular-nums ${bad ? "text-red-600 dark:text-red-400" : ""}`}>{bad}</b>
        <span className={muted}> 段异常</span>
      </span>
      {unknown > 0 && <span className={muted}>{unknown} 段待确认</span>}
    </div>
  )
}

export function HopDiagnostic({ edge, index, from, to, source, onSelect }: {
  edge: LinkEdge; index: number; from: string; to: string; source?: MeasuringNode
  onSelect: (key: string) => void
}) {
  const description = useId()
  const status = handshake(edge, source)
  return (
    <li>
      <button type="button" aria-describedby={description} aria-label={`查看第 ${index + 1} 跳：${from} → ${to}，TCP ${edge.port}`}
        onClick={() => onSelect(edge.key)}
        className="grid w-full grid-cols-[1.5rem_minmax(0,1fr)_auto] items-start gap-x-2 rounded-lg p-3 text-left text-sm hover:bg-muted/60 focus-visible:outline-2">
        <span className="flex size-6 items-center justify-center rounded-full border bg-background text-xs tabular-nums">{index + 1}</span>
        <span className="min-w-0 space-y-1">
          <span className="block font-medium wrap-anywhere">{from} → {to} <span className="font-mono text-xs text-muted-foreground">TCP · {edge.port}</span></span>
          <span id={description} className="block space-y-1">
            {usesAlternateMeasurer(edge) && <span className="block text-xs text-muted-foreground">由 {measurementName(edge, source)} 代测，实际起点的 TCP 可达性待确认</span>}
            <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums">
              <span className={TONE[status.state]}>{status.text}</span>
              {edge.latency !== null && <span>中位 {latencyText(edge)}</span>}
              {edge.loss !== null && edge.loss > 0 && edge.loss < 100 && <span>握手失败 {edge.loss}%</span>}
            </span>
            {edgeNotices(edge).map((notice) => <span key={notice} className={`block text-xs ${forwardingBlocked(edge) ? TONE.down : "text-muted-foreground"}`}>{notice}</span>)}
          </span>
        </span>
        <ChevronRight aria-hidden="true" className="mt-1 size-4 text-muted-foreground" />
      </button>
    </li>
  )
}

type Region = { name: string; total: ReturnType<typeof totalOf> }

/** Where a route stands, and the first hop that sets it. */
function routeSummary(path: LinkEdge[]): { text: string; tone: LinkState } {
  const total = totalOf(path)
  const affected = path.findIndex((e) => hopState(e) === total.state) + 1
  if (total.state === "down") return { text: `第 ${affected} 跳异常`, tone: "down" }
  if (total.state === "unknown") return { text: `第 ${affected} 跳待确认`, tone: "unknown" }
  if (total.state === "high") return { text: `第 ${affected} 跳延迟偏高`, tone: "high" }
  return path.some((e) => !!e.loss) ? { text: "各跳可达，存在握手失败", tone: "high" } : { text: "各跳正常", tone: "ok" }
}

const DOT: Record<LinkState, string> = { ok: "bg-emerald-500", high: "bg-amber-500", down: "bg-red-500", unknown: "bg-muted-foreground/40" }

/** Names for routes, the test points 我 folds included. */
export function routeNames(nodes: LinkNode[], points: readonly LinkNode[] = []) {
  return new Map([...nodes, ...points].map((n) => [n.key, n.name]))
}

function start(path: LinkEdge[], names: Map<string, string>, ports: boolean) {
  const first = path[0]
  const name = (key: string) => names.get(key) ?? key
  if (first.source) return `${name(first.from)}（${name(first.source)}）`
  return name(first.from) + (ports && first.listen ? `:${first.listen}` : "")
}

/** A route from its start to its end, with the port each hop reaches. */
export function routeTitle(path: LinkEdge[], names: Map<string, string>) {
  return [start(path, names, true), ...path.map((e) => `${names.get(e.to) ?? e.to}:${e.port}`)].join(" → ")
}

/** A selected route: where it stands, each test point's total, and every hop. */
export function RouteDetail({ path, names, measurers = [], nodes, vantage, onSelect }: {
  path: LinkEdge[]; names: Map<string, string>; nodes: LinkNode[]; measurers?: readonly MeasuringNode[]
  /** Every test point and its own hops, to compare the routes 我 starts. */
  vantage?: { points: readonly LinkNode[]; edges: LinkEdge[] }
  onSelect: (key: string) => void
}) {
  const total = totalOf(path)
  const summary = routeSummary(path)
  const sources = new Map([...nodes, ...measurers].map((n) => [n.id, n]))
  const [first, ...rest] = path
  const regions: Region[] = vantage && first.source
    ? vantage.points.flatMap((point) => vantage.edges
      .filter((e) => e.from === point.key && e.to === first.to && e.port === first.port)
      .map((e) => ({ name: point.name, total: totalOf([e, ...rest]) })))
    : []
  const name = (key: string) => names.get(key) ?? key
  return (
    <div className="space-y-3">
      <p className="flex flex-wrap items-baseline gap-x-3 text-sm">
        <span className={`font-medium ${TONE[summary.tone]}`}>{summary.text}</span>
        {total.ms !== null && <span className="tabular-nums text-muted-foreground" title="各跳中位数相加的估算值">全程 {total.text}</span>}
      </p>
      {regions.length > 1 && (
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <span className="text-muted-foreground">各测试点全程</span>
          {regions.map((r) => <span key={r.name} className="tabular-nums">{r.name} <span className={TONE[r.total.state]}>{r.total.text}</span></span>)}
        </p>
      )}
      <ol aria-label="逐跳情况" className="divide-y rounded-lg border bg-muted/20">
        {path.map((edge, index) => <HopDiagnostic key={edge.key} edge={edge} index={index}
          from={name(edge.from)} to={name(edge.to)} source={sources.get(edge.measurer)} onSelect={onSelect} />)}
      </ol>
    </div>
  )
}

/** Every route from start to end; a selection narrows it to the routes it is on. */
export function Monitor({ paths, names, selected, narrowed = false, onSelect, onClear }: {
  paths: LinkEdge[][]; names: Map<string, string>; selected?: string | null
  /** Whether `paths` is only the routes through a selected card or hop. */
  narrowed?: boolean
  onSelect: (key: string) => void; onClear: () => void
}) {
  const title = useId()
  if (!paths.length && !narrowed) return null
  return (
    <section aria-labelledby={title} className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h3 id={title} className="text-sm font-semibold">链路监控</h3>
        {narrowed && <button type="button" onClick={onClear} className="rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2">查看全部链路</button>}
      </div>
      {paths.length ? <ul className="divide-y rounded-xl border bg-card text-card-foreground">
        {/* The full journeys, starting at 我, lead. */}
        {[...paths].sort((a, b) => Number(!!b[0].source) - Number(!!a[0].source)).map((path) => {
          const total = totalOf(path)
          const summary = routeSummary(path)
          const key = routeKey(path)
          return (
            <li key={key}>
              <button type="button" aria-pressed={selected === key} onClick={() => onSelect(key)}
                className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-3 text-left text-sm hover:bg-muted/40 focus-visible:outline-2 sm:px-4 ${selected === key ? "bg-muted/60" : ""}`}>
                <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${DOT[total.state]}`} />
                <span className="min-w-0 flex-1 basis-48 font-medium wrap-anywhere">
                  {[start(path, names, false), ...path.map((e) => names.get(e.to) ?? e.to)].join(" → ")}
                </span>
                <span className={`text-xs font-medium ${TONE[summary.tone]}`}>{summary.text}</span>
                {total.ms !== null && <span className="text-xs whitespace-nowrap tabular-nums text-muted-foreground">{total.text}</span>}
              </button>
            </li>
          )
        })}
      </ul> : <p className="text-sm text-muted-foreground">该节点尚未连线。</p>}
    </section>
  )
}
