// The link topology as drawn. The same file serves the panel and the default
// theme (web-theme/src/components/LinkCanvas.tsx); keep the two copies equal.
// Each passes in how it draws a flag.

import { Globe, Maximize2, Minimize2, Radio, Server, TriangleAlert } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"

// ---- what /api/links returns ----

export type LinkNode = {
  key: string
  kind: "node" | "external" | "target" | "origin"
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
  /** A chain start: the latency monitor's readings at the entry it runs on. */
  ping?: { task: number; interval: number }
  last: number | null
  latency: number | null
  loss: number | null
  baseline: number | null
  state: LinkState
  /** Drawn from an unsaved draft. */
  pending?: boolean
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
// On the canvas, which is dark in either page theme. Healthy hops stay grey
// so that only the ones needing attention carry colour.
const STROKE: Record<LinkState, string> = { ok: "#64748b", high: "#fcd34d", down: "#f87171", unknown: "#475569" }
const FIGURE: Record<LinkState, string> = { ok: "#6ee7b7", high: "#fcd34d", down: "#fca5a5", unknown: "#94a3b8" }
// Cards look by what they are, not by a part guessed from the hops around them.
const KINDS: Record<LinkNode["kind"], { text: string; color: string; icon: typeof Server }> = {
  origin: { text: "起点", color: "#f472b6", icon: Radio },
  node: { text: "", color: "#38bdf8", icon: Server },
  external: { text: "外部", color: "#a78bfa", icon: Globe },
  target: { text: "地址", color: "#64748b", icon: Globe },
}
export const MODULES: Record<string, string> = { snell: "Snell", sb: "singbox" }
const REGIONS = new Intl.DisplayNames(["zh-CN"], { type: "region", style: "short" })

export const CARD_W = 176
export const CARD_H = 48
export const COL = 286
export const ROW = 72
export const PAD = 36
const GAP = COL - CARD_W
const DIRECT_GAP = 96
/** The room between stacked cards for a hop and its label to pass through. */
const STACK_GAP = 40
/** Room per hop on a card edge, so labels of hops sharing a card stay apart. */
const LANE = 22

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
  return !e.ping && e.from !== `n:${e.measurer}`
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
  return [issue, e.management_stale ? STALE[e.management_stale] : ""].filter(Boolean)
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

// ---- layout ----

/** Cards grow with the hops on their busier side. */
function heights(nodes: Pick<LinkNode, "key">[], edges: Pick<LinkEdge, "from" | "to">[]) {
  const count = (side: "from" | "to", key: string) => edges.filter((e) => e[side] === key).length
  return new Map(nodes.map((n) => [n.key, Math.max(CARD_H, LANE * (Math.max(count("from", n.key), count("to", n.key)) + 1))]))
}

/** Columns by the longest path from an entry, so a chain reads left to right. */
export function autoPositions(nodes: Pick<LinkNode, "key">[], edges: Pick<LinkEdge, "from" | "to">[]) {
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
  const hops = edges.filter((e) => !e.ping)
  for (const edge of hops) if (!incoming.has(edge)) walk(edge)
  // A closed loop has no entry. Show it once so its failure is visible.
  for (const edge of hops) if (!covered.has(edge)) walk(edge)
  // A start reaches its entry, then goes on along every route from there,
  // which it replaces in the list.
  const starts = edges.filter((e) => e.ping)
  const led = new Set(starts.map((e) => e.to))
  const started = starts.flatMap((start) => {
    const onward = found.filter((path) => path[0].from === start.to)
    return onward.length ? onward.map((path) => [start, ...path]) : [[start]]
  })
  return [...started, ...found.filter((path) => !led.has(path[0].from))]
}

/** The cards to draw: ones whose every hop is ignored go with their hops. */
export function drawnNodes(nodes: LinkNode[], edges: LinkEdge[], ignored: LinkEdge[] = []) {
  const used = new Set(edges.flatMap((e) => [e.from, e.to]))
  const left = new Set(ignored.flatMap((e) => [e.from, e.to]))
  return nodes.filter((n) => used.has(n.key) || !left.has(n.key) || n.kind === "external")
}

/** Hops drawn as one line: same ends and kind, like two forwards from A to B. */
export function bundles(edges: LinkEdge[]) {
  const groups = new Map<string, LinkEdge[]>()
  for (const e of edges) {
    const id = `${e.from}>${e.to}>${e.auto ? "auto" : e.ping ? "ping" : "manual"}`
    groups.set(id, [...(groups.get(id) ?? []), e])
  }
  return [...groups.values()]
}

export function bundleOf(edges: LinkEdge[], key: string) {
  return bundles(edges).find((group) => group.some((e) => e.key === key)) ?? []
}

const RANK: Record<LinkState, number> = { ok: 0, unknown: 1, high: 2, down: 3 }

/** The hop a bundled line shows: the worst off, then the slowest. */
function lead(group: LinkEdge[]) {
  const worse = (a: LinkEdge, b: LinkEdge) =>
    RANK[hopState(b)] - RANK[hopState(a)] || (b.latency ?? -1) - (a.latency ?? -1)
  return group.reduce((a, b) => (worse(a, b) > 0 ? b : a))
}

/** The chains through a card or hop, and everything on them. */
export function through(paths: LinkEdge[][], edges: LinkEdge[], key: string) {
  const on = (e: LinkEdge) => e.key === key || e.from === key || e.to === key
  const found = paths.filter((p) => p.some(on))
  const keys = new Set([key])
  // A selected hop still lights its own ends when no path is available.
  for (const e of [...found.flat(), ...edges.filter(on)]) keys.add(e.key).add(e.from).add(e.to)
  return { paths: found, keys }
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

/** Out of the bottom (or top) of one card and into the next one stacked under (or over) it. */
function stackedRoute(ax: number, ay: number, bx: number, by: number): LinkRoute {
  const mid = (ay + by) / 2
  const dx = bx - ax
  if (Math.abs(dx) < 1) return { d: `M${ax},${ay} V${by}`, label: [ax, mid], right: ax }
  const sx = Math.sign(dx), sy = Math.sign(by - ay)
  const r = Math.min(10, Math.abs(dx) / 2, Math.abs(by - ay) / 4)
  return {
    d: `M${ax},${ay} V${mid - sy * r} Q${ax},${mid} ${ax + sx * r},${mid} H${bx - sx * r} Q${bx},${mid} ${bx},${mid + sy * r} V${by}`,
    label: [(ax + bx) / 2, mid],
    right: Math.max(ax, bx),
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

export function Canvas({ nodes, edges, positions, flag, measurers = [], showAddress = false, editing = false, selected = null, onSelect, onMove, onConnect }: {
  nodes: LinkNode[]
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
  const frame = useRef<HTMLDivElement>(null)
  const [full, setFull] = useState(false)
  useEffect(() => {
    const change = () => setFull(document.fullscreenElement !== null && document.fullscreenElement === frame.current)
    document.addEventListener("fullscreenchange", change)
    return () => document.removeEventListener("fullscreenchange", change)
  }, [])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const moved = useRef(false)
  const position = (key: string) => positions[key] ?? [PAD, PAD]
  // Viewing, parallel hops share a line; editing keeps each one to pick.
  const groups = editing ? edges.map((e) => [e]) : bundles(edges)
  // A line keeps its first hop's key as states change; it shows the worst hop.
  const drawn = groups.map((group) => ({ ...lead(group), key: group[0].key }))
  const members = new Map(drawn.map((e, i) => [e.key, groups[i]]))
  const tall = heights(nodes, drawn)
  const cardsRight = Math.max(0, ...nodes.map((n) => position(n.key)[0] + CARD_W))
  const cardsBottom = Math.max(0, ...nodes.map((n) => position(n.key)[1] + tall.get(n.key)!))
  // Too close side by side, a card clearly under or over the other is reached
  // through its top or bottom; only the rest take a lane under every card.
  const endpoints = drawn.map((e) => {
    const ax = position(e.from)[0] + CARD_W
    const bx = position(e.to)[0]
    const detour = bx - ax < DIRECT_GAP
    const fromTop = position(e.from)[1], toTop = position(e.to)[1]
    const below = toTop - (fromTop + tall.get(e.from)!) >= STACK_GAP
    const above = fromTop - (toTop + tall.get(e.to)!) >= STACK_GAP
    const stacked: "down" | "up" | null = !detour ? null : below ? "down" : above ? "up" : null
    return { e, ax, bx, detour, stacked }
  })
  const returnLanes = endpoints.filter((edge) => edge.detour && !edge.stacked).length
  const contentHeight = cardsBottom + returnLanes * LANE + PAD
  const height = Math.max(editing ? 220 : 160, contentHeight)
  const inset = editing ? 0 : (height - contentHeight) / 2
  const at = (key: string): [number, number] => {
    const [x, y] = position(key)
    return [x, y + inset]
  }
  // Outside editing, keep the chains under the pointer, else the selected ones, in the foreground.
  const routes = editing ? [] : chains(edges)
  const focus = editing ? null : hover ?? selected
  const focused = focus ? groups.find((group) => group.some((e) => e.key === focus)) ?? [{ key: focus }] : []
  const lit = focus ? new Set(focused.flatMap(({ key }) => [...through(routes, edges, key).keys])) : null
  const dim = (key: string) => lit !== null && !(members.get(key) ?? [{ key }]).some((e) => lit.has(e.key))
  const picked = (key: string) => (members.get(key) ?? []).some((e) => e.key === selected)
  const point = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top] as const
  }
  const y = ports(endpoints.filter((edge) => !edge.stacked).map(({ e }) => e), at, tall)
  // Stacked hops spread along the card edges they leave and enter.
  const spread = new Map<string, number>()
  for (const side of ["from", "to"] as const) {
    const groups = new Map<string, LinkEdge[]>()
    for (const { e, stacked } of endpoints) if (stacked) groups.set(e[side], [...(groups.get(e[side]) ?? []), e])
    for (const [key, list] of groups) {
      list.sort((a, b) => position(a[side === "from" ? "to" : "from"])[0] - position(b[side === "from" ? "to" : "from"])[0])
      list.forEach((e, i) => spread.set(`${side}:${e.key}`, position(key)[0] + (CARD_W * (i + 1)) / (list.length + 1)))
    }
  }
  let lane = cardsBottom + inset
  const paths: ({ e: LinkEdge } & LinkRoute)[] = []
  for (const { e, ax, bx, detour, stacked } of endpoints) {
    if (stacked) {
      const fromTop = at(e.from)[1], toTop = at(e.to)[1]
      const down = stacked === "down"
      paths.push({ e, ...stackedRoute(
        spread.get(`from:${e.key}`)!, down ? fromTop + tall.get(e.from)! : fromTop,
        spread.get(`to:${e.key}`)!, down ? toTop : toTop + tall.get(e.to)!,
      ) })
      continue
    }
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
  const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  const hovering = (key: string) => ({
    onPointerEnter: () => setHover(key),
    onPointerLeave: () => setHover((current) => (current === key ? null : current)),
  })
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
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {edges.some((e) => e.auto) && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="w-4 border-t border-current" /> realm 转发</span>}
          {edges.some((e) => !e.auto && !e.ping) && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="w-4 border-t border-dashed border-current" /> 手动测量</span>}
          {edges.some((e) => e.ping) && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="w-4 border-t border-dotted border-current" /> 延迟监控</span>}
          {/* iPhone browsers cannot show an element full screen. */}
          {!editing && (typeof document === "undefined" || document.fullscreenEnabled) && (
            <button type="button" onClick={() => frame.current?.requestFullscreen().catch(() => {})}
              className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 hover:text-foreground focus-visible:outline-2">
              <Maximize2 aria-hidden="true" className="size-3.5" /> 全屏
            </button>
          )}
        </div>
      )}
      <div
        ref={frame}
        role="region"
        aria-label="链路拓扑"
        tabIndex={0}
        className={`isolate min-w-0 max-w-full overscroll-x-contain ${full ? "overflow-auto" : "overflow-x-auto rounded-xl"} border border-slate-800 bg-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500`}
      >
        {full && (
          <button type="button" onClick={() => document.exitFullscreen().catch(() => {})}
            className={`fixed top-3 right-3 z-30 inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 ${focusClass}`}>
            <Minimize2 aria-hidden="true" className="size-3.5" /> 退出全屏
          </button>
        )}
        <div
          ref={ref}
          className="relative min-w-full select-none"
          style={{ width, height, background: BACKDROP }}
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
              <filter id={`${marker}-glow`} x="-20%" y="-50%" width="140%" height="200%">
                <feGaussianBlur stdDeviation="2.5" result="blur" />
                <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
              </filter>
            </defs>
            {paths.map(({ e, d }) => {
              const state = hopState(e)
              const alarm = state === "down" || state === "high"
              return (
                <g key={e.key} opacity={dim(e.key) ? 0.18 : 1}>
                  <path d={d} fill="none" stroke={STROKE[state]} strokeLinejoin="round"
                    opacity={alarm || picked(e.key) ? 1 : 0.85}
                    markerEnd={`url(#${marker}-${state})`}
                    filter={alarm && !dim(e.key) ? `url(#${marker}-glow)` : undefined}
                    strokeWidth={picked(e.key) ? 2.6 : alarm ? 2.2 : 1.3} strokeDasharray={e.auto ? undefined : e.ping ? "2 4" : "5 4"} />
                  {/* Traffic flowing along a healthy forwarding rule. */}
                  {e.auto && state === "ok" && !editing && !still && (
                    <circle r={2} fill="#bae6fd" opacity={0.85}><animateMotion dur="3.2s" repeatCount="indefinite" path={d} /></circle>
                  )}
                </g>
              )
            })}
            {drag?.kind === "connect" && (() => {
              const [x, y] = at(drag.from)
              return <path d={`M${x + CARD_W},${y + tall.get(drag.from)! / 2} L${drag.x},${drag.y}`} stroke="#7dd3fc" strokeDasharray="4 4" />
            })()}
          </svg>
          {nodes.map((n) => {
            const [x, y] = at(n.key)
            const look = KINDS[n.kind]
            const Icon = look.icon
            const into = edges.filter((e) => e.to === n.key).map(hopState)
            const failing = into.filter((state) => state === "down").length
            const slow = into.filter((state) => state === "high").length
            const picked = selected === n.key
            const border = picked ? "#7dd3fc" : failing ? "#f8717199" : slow ? "#fcd34d99" : `${look.color}59`
            const glow = picked ? "0 0 0 1px #7dd3fc66, 0 0 24px -6px #38bdf8"
              : failing ? "0 0 18px -6px #f87171" : slow ? "0 0 18px -6px #fcd34d" : `0 8px 22px -18px ${look.color}`
            const Tag = onSelect ? "button" : "div"
            const movable = editing && onMove
            return (
              <div key={n.key} data-card={n.key} className="absolute focus-within:z-20" style={{ left: x, top: y, width: CARD_W, height: tall.get(n.key) }}
                {...hovering(n.key)}>
                <Tag
                  type={onSelect ? "button" : undefined}
                  aria-label={onSelect ? n.name : undefined}
                  aria-pressed={onSelect ? picked : undefined}
                  className={`relative flex size-full items-center gap-2.5 border px-3 text-left text-slate-100 transition-opacity ${n.kind === "origin" ? "pl-2.5" : "rounded-xl"} ${dim(n.key) ? "opacity-40" : ""} ${n.kind === "target" ? "border-dashed" : ""} ${movable ? "touch-none cursor-grab active:cursor-grabbing" : onSelect ? "cursor-pointer" : ""} ${focusClass}`}
                  style={{
                    // A pill-ended start; a "full" radius would shrink the right corners with it.
                    borderRadius: n.kind === "origin" ? `${(tall.get(n.key) ?? CARD_H) / 2}px 12px 12px ${(tall.get(n.key) ?? CARD_H) / 2}px` : undefined,
                    borderColor: border,
                    background: `linear-gradient(135deg, ${look.color}29, transparent 65%), #0b1220`,
                    boxShadow: `inset 0 1px 0 #ffffff0d, ${glow}`,
                  }}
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
                  {(failing > 0 || slow > 0) && !editing && (
                    <span className={`absolute -top-2 right-2.5 rounded-full border px-1.5 text-[10px] leading-4 ${failing ? "border-red-400/50 bg-red-950 text-red-300" : "border-amber-300/50 bg-amber-950 text-amber-200"}`}>
                      {failing ? `${failing} 段异常` : `${slow} 段偏高`}
                    </span>
                  )}
                  <span aria-hidden="true" className={`grid size-7 shrink-0 place-items-center ${n.kind === "origin" ? "rounded-full" : "rounded-lg"}`}
                    style={{ color: look.color, background: `${look.color}2e`, boxShadow: `inset 0 0 0 1px ${look.color}73` }}>
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold">{n.name}</span>
                    {(n.country || n.label || look.text) && (
                      <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-slate-400">
                        {n.country && <span className="flex shrink-0 scale-75 origin-left -mr-1">{flag(n.country)}</span>}
                        <span className="truncate">{n.label || look.text}</span>
                      </span>
                    )}
                  </span>
                  {n.online !== undefined && (
                    <span className={`size-2 shrink-0 rounded-full ${n.online ? "bg-emerald-400 shadow-[0_0_6px_#34d399]" : "bg-slate-500"}`} />
                  )}
                </Tag>
                {editing && onConnect && n.kind !== "target" && n.kind !== "origin" && (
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
            const state = hopState(e)
            const delegated = usesAlternateMeasurer(e)
            const notices = members.get(e.key)!.flatMap(edgeNotices)
            const result = e.pending ? "待保存"
              : forwardingBlocked(e) ? "异常"
              : e.probe_paused || e.issue === "over_limit" ? "暂停"
              : delegated ? "代测"
              : state === "unknown" ? "待确认"
              : e.loss === 100 ? "不通"
              : latencyText(e)
            const alarm = state === "down" || state === "high"
            const Tag = onSelect ? "button" : "span"
            return (
              <Tag
                key={e.key}
                type={onSelect ? "button" : undefined}
                aria-label={onSelect ? members.get(e.key)!.map((m) => hopSummary(m, names, sources.get(m.measurer))).join("；") : undefined}
                aria-pressed={onSelect ? picked(e.key) : undefined}
                onClick={onSelect ? () => onSelect(e.key) : undefined}
                {...hovering(e.key)}
                style={{
                  left: x, top: y, color: FIGURE[state],
                  borderColor: picked(e.key) ? "#38bdf8" : alarm ? `${FIGURE[state]}99` : "#334155",
                  boxShadow: alarm ? `0 0 10px -2px ${FIGURE[state]}99` : undefined,
                }}
                className={`absolute z-10 inline-flex h-5 -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border px-2 font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums ${picked(e.key) ? "bg-slate-800" : "bg-slate-950/90"} ${dim(e.key) ? "opacity-40 hover:opacity-100 focus-visible:opacity-100" : ""} ${focusClass}`}
              >
                <span>{result}</span>
                {state !== "unknown" && !delegated && !forwardingBlocked(e) && !!e.loss && e.loss < 100 &&
                  <span className={state === "down" ? "text-red-300" : "text-amber-300"}>{e.loss}%</span>}
                {members.get(e.key)!.length > 1 && <span className="font-normal text-slate-400">×{members.get(e.key)!.length}</span>}
                {notices.length > 0 && <TriangleAlert aria-hidden="true" className="size-3 shrink-0 text-amber-300" />}
              </Tag>
            )
          })}
          {hover && !editing && !drag && (() => {
            const edge = paths.find((p) => p.e.key === hover)
            const node = nodes.find((n) => n.key === hover)
            const [ax, ay] = edge ? edge.label : node ? [at(node.key)[0] + CARD_W + 10, at(node.key)[1]] : [0, 0]
            const below = ay < height / 2
            return (edge || node) && (
              <div role="tooltip" className="pointer-events-none absolute z-30 w-max max-w-md rounded-lg border border-slate-600 bg-slate-900/95 px-3 py-2 text-xs leading-6 text-slate-200 shadow-2xl"
                style={{ left: Math.max(8, Math.min(ax - (edge ? 40 : 0), width - 456)), ...(below ? { top: ay + (edge ? 14 : 0) } : { bottom: height - ay + 14 }) }}>
                {edge ? members.get(edge.e.key)!.map((m, i) => (
                  <div key={m.key} className={i ? "mt-1.5 border-t border-slate-700 pt-1.5" : ""}>
                    <HopTip e={m} names={names} source={sources.get(m.measurer)} titled={i === 0} />
                  </div>
                ))
                  : <CardTip n={node!} routes={routes} names={names} showAddress={showAddress} />}
              </div>
            )
          })()}
        </div>
      </div>
    </div>
  )
}

const BACKDROP = "radial-gradient(ellipse 60% 70% at 15% 0%, #1e3a8a33, transparent 70%), " +
  "radial-gradient(ellipse 50% 60% at 95% 100%, #0e749033, transparent 70%), " +
  "radial-gradient(#94a3b81a 1px, transparent 1px) 0 0 / 22px 22px"

/** How a hop was measured, for its tooltip and accessible name. */
function hopKind(e: LinkEdge, source?: MeasuringNode) {
  if (e.auto) return `realm 转发${e.listen === undefined ? "" : ` · 监听 ${e.listen}`} · 目标端口 ${e.port}`
  if (e.ping) return `延迟监控 · 由 ${measurementName(e, source)} 测量`
  return `手动测量 · ${validTcpPort(e.port) ? `目标端口 ${e.port}` : "目标端口未填写"}`
}

function hopResult(e: LinkEdge, source?: MeasuringNode) {
  const delegated = usesAlternateMeasurer(e)
  return [
    delegated ? `${measurementName(e, source)} 代测` : "",
    handshake(e, source).text,
    e.latency !== null ? `中位 ${latencyText(e)}${e.baseline != null && !e.ping ? `（平时 ${e.baseline} ms）` : ""}` : "",
    e.loss ? `握手失败 ${e.loss}%` : "",
  ].filter(Boolean).join(" · ")
}

function hopSummary(e: LinkEdge, names: Map<string, string>, source?: MeasuringNode) {
  const delegated = usesAlternateMeasurer(e)
  return [
    `${names.get(e.from) ?? e.from} → ${names.get(e.to) ?? e.to}`, hopKind(e, source), hopResult(e, source), ...edgeNotices(e),
    !e.pending && hopState(e) === "unknown" && delegated ? "实际链路待确认" : "",
  ].filter(Boolean).join(" · ")
}

function HopTip({ e, names, source, titled }: { e: LinkEdge; names: Map<string, string>; source?: MeasuringNode; titled: boolean }) {
  return (
    <>
      {titled && <p className="font-medium text-slate-100">{names.get(e.from) ?? e.from} → {names.get(e.to) ?? e.to}</p>}
      <p className="text-slate-400">{hopKind(e, source)}{e.auto && e.name ? ` · 规则「${e.name}」` : ""}</p>
      <p>{hopResult(e, source)}</p>
      {edgeNotices(e).map((notice) => <p key={notice} className="text-amber-300">{notice}</p>)}
    </>
  )
}

/** A route as one line: where it stands, by its first hop that sets it. */
function routeText(path: LinkEdge[]): { text: string; state: LinkState } {
  const total = totalOf(path)
  const at = path.findIndex((e) => hopState(e) === total.state) + 1
  if (total.state === "down") return { text: `第 ${at} 跳异常`, state: "down" }
  if (total.state === "unknown") return { text: `第 ${at} 跳待确认`, state: "unknown" }
  return { text: total.state === "high" ? `${total.text} 偏高` : total.text, state: total.state }
}

function CardTip({ n, routes, names, showAddress }: {
  n: LinkNode; routes: LinkEdge[][]; names: Map<string, string>; showAddress: boolean
}) {
  const about = [KINDS[n.kind].text, region(n.country), n.label, n.online === undefined ? "" : n.online ? "在线" : "离线"].filter(Boolean).join(" · ")
  // A start lists every route it leads, with each route's whole estimate.
  const own = n.kind === "origin" ? routes.filter((path) => path[0].from === n.key) : []
  return (
    <>
      <p className="font-medium text-slate-100">{n.name}</p>
      <p className="text-slate-400">{about}{showAddress && n.address ? ` · ${n.address}` : ""}</p>
      {own.slice(0, 8).map((path) => {
        const { text, state } = routeText(path)
        return (
          <p key={path.map((e) => e.key).join()} className="flex justify-between gap-4">
            <span className="truncate">→ {path.map((e) => names.get(e.to) ?? e.to).join(" → ")}</span>
            <span className="shrink-0 tabular-nums" style={{ color: FIGURE[state] }}>{text}</span>
          </p>
        )
      })}
      {own.length > 8 && <p className="text-slate-400">另有 {own.length - 8} 条线路</p>}
    </>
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
