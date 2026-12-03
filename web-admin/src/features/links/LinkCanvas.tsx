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
  /** A chain start: the latency monitor's readings at the entry, or at the
   * node measuring for it. `linked` is a hop the layout adds. */
  ping?: { task: number; interval: number; linked?: boolean }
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
// One per start, so its lines can be told apart where they run close; none is a state colour.
const START_COLORS = ["#f472b6", "#a78bfa", "#38bdf8", "#2dd4bf", "#818cf8", "#e879f9"]
const FLOW = "#bae6fd"
const COMET_TAIL = 110
/** The share of each pass spent moving; the rest is a pause. */
const COMET_RUN = 0.65
/**
 * Speeds up from the source, slows into the target, then still. The comet fades in as it leaves
 * and out as its tail runs in, so it never lingers under the label and arrow by the target.
 */
const COMET_EASE = "0.4 0 0.2 1; 0 0 1 1"
const COMET_FADE = `0;1;1;0;0`
const COMET_FADE_TIMES = `0;${COMET_RUN * 0.12};${COMET_RUN * 0.7};${COMET_RUN};1`
/**
 * The comet on a working line: tail layers of falling length and rising strength, so it fades
 * toward the back, a soft glow round the front and a white head, all ending at the same point.
 */
const COMET = [
  { dash: 110, width: 1.6, opacity: 0.1, core: false },
  { dash: 56, width: 2, opacity: 0.18, core: false },
  { dash: 16, width: 6, opacity: 0.12, core: false },
  { dash: 24, width: 2.4, opacity: 0.5, core: false },
  { dash: 4, width: 2.6, opacity: 1, core: true },
]
export const MODULES: Record<string, string> = { snell: "Snell", sb: "singbox" }
const REGIONS = new Intl.DisplayNames(["zh-CN"], { type: "region", style: "short" })

export const CARD_W = 188
export const CARD_H = 56
/** Room between columns: a label by each card and the tracks where hops turn. */
const GUTTER = 212
export const COL = CARD_W + GUTTER
export const ROW = CARD_H + 60
export const PAD = 48
/** Where a label sits on a hop, measured from the card edge it is next to. */
const SLOT = 54
/** Room a label by the arrow leaves for it: the arrow is up to 16px long on a picked line. */
const BY_ARROW = 24
/** Spacing between parallel tracks in one gutter or channel, and return lanes under the cards. */
const TRACK = 12
const LANE = 26
/** Rows apart for labels on starts that enter one card from the same side: a label high, and a little. */
const LABEL_ROW = 22
/** Where hops split, from a gutter's left; the least room between the splits and the merges. */
const SPLIT = Math.round(GUTTER * 0.38)
const MIDDLE = 24
/** The least room from a gutter's left to its merges, for the splits. */
const SPLIT_LEAST = 72
/** The least the canvas narrows to before it scrolls. */
const NARROW = { card: 150, gutter: 150, pad: 20 }

/**
 * Cards and gutters as drawn: each column's left, and in each gutter how far from its
 * left hops split and how far from its right they merge.
 */
type Metrics = { card: number; pad: number; x: number[]; split: number[]; merge: number[] }

/**
 * Each gutter is as wide as the labels by its arrows need. Gutters narrow first, but never
 * below the room for those labels, then cards, then margins; past that the drawing is scaled.
 */
function fit(columns: number, room: number, entry: number[], lead = 0): Metrics {
  const merge = Array.from({ length: columns - 1 }, (_, g) => Math.max(SPLIT, entry[g] ?? 0))
  const wanted = merge.map((m) => Math.max(GUTTER, SPLIT + m + MIDDLE))
  const least = merge.map((m, g) => Math.max(NARROW.gutter, Math.min(wanted[g], m + SPLIT_LEAST)))
  let gutters = wanted, card = CARD_W, pad = PAD
  const over = () => pad + Math.max(pad, lead) + columns * card + gutters.reduce((sum, g) => sum + g, 0) - room
  if (room > 0) {
    const slack = wanted.reduce((sum, g, i) => sum + g - least[i], 0)
    if (over() > 0 && slack > 0) {
      const cut = Math.min(1, over() / slack)
      gutters = wanted.map((g, i) => Math.floor(g - (g - least[i]) * cut))
    }
    if (over() > 0) card = Math.max(NARROW.card, card - Math.ceil(over() / columns))
    if (over() > 0) pad = Math.max(NARROW.pad, pad - Math.ceil(over() / 2))
  }
  const x = [Math.max(pad, lead)]
  for (const g of gutters) x.push(x[x.length - 1] + card + g)
  // The merges keep the labels' room; the splits take what is left.
  const merges = gutters.map((g, i) => Math.min(merge[i], g - SPLIT_LEAST))
  return { card, pad, x, merge: merges, split: gutters.map((g, i) => Math.min(SPLIT, (g - merges[i]) / 2)) }
}

/** How far left of its target a hop back turns up, by its place among the hops back. */
const backReach = (index: number) => 16 + index * 10

/** The room left of the first column for the hops back into it. */
function leadRoom(edges: LinkEdge[], cells: Map<string, Cell>) {
  const back = edges.filter((e) => {
    const s = cells.get(e.from), t = cells.get(e.to)
    return s && t && (e.from === e.to || t.c < s.c)
  })
  return Math.max(0, ...back.map((e, i) => (cells.get(e.to)!.c === 0 ? backReach(i) + 8 : 0)))
}

/** The room each gutter needs between its merges and the next column, for a label by every arrow. */
function entryRoom(edges: LinkEdge[], cells: Map<string, Cell>, width: (e: LinkEdge) => number) {
  const room: number[] = []
  // Every hop into the next column may merge on a track of its own, half of them toward the cards.
  const merging = (c: number) => edges.filter((o) => cells.get(o.to)?.c === c + 1 && (cells.get(o.from)?.c ?? c + 1) <= c).length
  for (const e of edges) {
    const s = cells.get(e.from), t = cells.get(e.to)
    if (!s || !t || t.c !== s.c + 1) continue
    const arrows = edges.filter((o) => o.to === e.to && (cells.get(o.from)?.c ?? t.c) < t.c).length
    room[s.c] = Math.max(room[s.c] ?? 0,
      width(e) + BY_ARROW + 26 + 8 * Math.max(0, arrows - 1) + TRACK * Math.ceil((merging(s.c) - 1) / 2))
  }
  return room
}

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
/** A start hop read from another node's measurement, such as one in the entry's data centre. */
export function measuredForEntry(e: LinkEdge) {
  return !!e.ping && e.to !== `n:${e.measurer}`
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

type Cell = { c: number; r: number }

/** Where a grid cell's card sits, before the canvas centres the drawing. */
export function cellAt({ c, r }: Cell): [number, number] {
  return [PAD + c * COL, PAD + r * ROW]
}

/** Neighbouring values within half a step fall into one index. */
function bands(values: number[], step: number) {
  const sorted = [...new Set(values)].sort((a, b) => a - b)
  const index = new Map<number, number>()
  sorted.forEach((v, i) => index.set(v, i === 0 ? 0 : index.get(sorted[i - 1])! + (v - sorted[i - 1] > step / 2 ? 1 : 0)))
  return index
}

/**
 * Cards sit in a grid. Saved positions are read as columns and rows by how
 * close they are, so a free-form layout keeps its order; a card falling on a
 * taken cell goes under it. A card without a saved place goes level with a
 * card it links to, a column before or after it, and with none saved, the
 * whole grid is laid out. Empty rows and columns close up.
 */
export function gridCells(keys: string[], saved: Record<string, [number, number]>, edges: Pick<LinkEdge, "from" | "to">[] = []) {
  const known = keys.filter((key) => saved[key])
  const auto = known.length ? null : autoPositions(keys.map((key) => ({ key })), edges)
  const at = (key: string) => saved[key] ?? auto![key]
  const placedKeys = auto ? keys : known
  const cols = bands(placedKeys.map((k) => at(k)[0]), COL)
  const rows = bands(placedKeys.map((k) => at(k)[1]), ROW)
  const taken = new Set<string>()
  const cells = new Map<string, Cell>()
  const put = (key: string, c: number, wanted: number) => {
    let r = wanted
    while (taken.has(`${c}:${r}`)) r++
    taken.add(`${c}:${r}`)
    cells.set(key, { c, r })
  }
  for (const key of [...placedKeys].sort((a, b) => at(a)[1] - at(b)[1] || at(a)[0] - at(b)[0])) {
    put(key, cols.get(at(key)[0])!, rows.get(at(key)[1])!)
  }
  // Each pass places the cards linked to one already placed; the rest start a row of their own.
  for (let left = keys.filter((key) => !cells.has(key)); left.length;) {
    const next = left.filter((key) => {
      const target = edges.find((e) => e.from === key && e.to !== key && cells.has(e.to))
      const source = edges.find((e) => e.to === key && e.from !== key && cells.has(e.from))
      const near = target ? cells.get(target.to)! : source ? cells.get(source.from)! : null
      if (near) put(key, near.c + (target ? -1 : 1), near.r)
      return !near
    })
    if (next.length === left.length) {
      const bottom = Math.max(-1, ...[...cells.values()].map((cell) => cell.r)) + 1
      put(next.shift()!, 0, bottom)
    }
    left = next
  }
  const used = (side: "c" | "r") => new Map([...new Set([...cells.values()].map((cell) => cell[side]))].sort((a, b) => a - b).map((v, i) => [v, i]))
  const c = used("c"), r = used("r")
  for (const [key, cell] of cells) cells.set(key, { c: c.get(cell.c)!, r: r.get(cell.r)! })
  return cells
}

/**
 * Columns by the longest path from an entry, so a chain reads left to right.
 * Within a column, cards are ordered by the rows of their neighbours, which
 * keeps lines from crossing, and sit level with them where there is room.
 */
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
  // Starts lead their column, so the chains they test take the top rows.
  const columns: string[][] = []
  for (const n of [...nodes].sort((a, b) => Number(b.key.startsWith("l:")) - Number(a.key.startsWith("l:")))) {
    (columns[depth.get(n.key)!] ??= []).push(n.key)
  }
  const row = new Map<string, number>()
  for (const column of columns) column?.forEach((key, i) => row.set(key, i))
  const links = edges.filter((e) => depth.has(e.from) && depth.has(e.to) && depth.get(e.from) !== depth.get(e.to))
  // The mean row of a card's neighbours on one side, if it has any.
  const centre = (key: string, side: "from" | "to") => {
    const near = links.filter((e) => e[side === "from" ? "to" : "from"] === key).map((e) => row.get(e[side])!)
    return near.length ? near.reduce((sum, r) => sum + r, 0) / near.length : null
  }
  const sweep = (side: "from" | "to", list: string[][]) => {
    for (const column of list) {
      if (!column) continue
      const wanted = new Map(column.map((key) => [key, centre(key, side) ?? row.get(key)!]))
      column.sort((a, b) => wanted.get(a)! - wanted.get(b)! || row.get(a)! - row.get(b)!)
      column.forEach((key, i) => row.set(key, i))
    }
  }
  for (let round = 0; round < 4; round++) {
    sweep("from", columns)
    sweep("to", [...columns].reverse())
  }
  // Placed column by column, level with the source nearest their middle where the order allows.
  for (const column of columns) {
    let free = 0
    for (const key of column ?? []) {
      const mean = centre(key, "from")
      const level = links.filter((e) => e.to === key).map((e) => row.get(e.from)!).filter((r) => r >= free).sort((a, b) => a - b)
      const r = mean === null || !level.length ? free : level.reduce((a, b) => (Math.abs(b - mean) < Math.abs(a - mean) ? b : a))
      row.set(key, r)
      free = r + 1
    }
  }
  return Object.fromEntries(nodes.map((n) => [n.key, cellAt({ c: depth.get(n.key)!, r: row.get(n.key)! })]))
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

/** The cards to draw: ones whose every hop is ignored go with their hops, and a start needs a hop. */
export function drawnNodes(nodes: LinkNode[], edges: LinkEdge[], ignored: LinkEdge[] = []) {
  const used = new Set(edges.flatMap((e) => [e.from, e.to]))
  const left = new Set(ignored.flatMap((e) => [e.from, e.to]))
  return nodes.filter((n) => used.has(n.key) || (n.kind !== "origin" && (!left.has(n.key) || n.kind === "external")))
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

type LinkRoute = { d: string; label: [number, number]; length: number }
type Point = [number, number]

/** A small stable number for a key. */
function hash(key: string) {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return h
}

/** A hop from a start card. */
const fromStart = (e: LinkEdge) => e.from.startsWith("l:")

/** Half the width of the arc where a level stretch hops over a line it crosses. */
const HOP = 4

/** A right-angled path through the given corners, rounded at each turn; level stretches hop over the given crossings. */
function polyline(points: Point[], radius = 10, hops: Point[] = []) {
  const unique = points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1])
  const corners = unique.filter((p, i) => i === 0 || i === unique.length - 1 ||
    !((unique[i - 1][0] === p[0] && p[0] === unique[i + 1][0]) || (unique[i - 1][1] === p[1] && p[1] === unique[i + 1][1])))
  const step = (from: Point, to: Point) => {
    if (from[0] === to[0]) return ` V${to[1]}`
    const dir = Math.sign(to[0] - from[0])
    const over = hops.filter(([x, y]) => y === from[1] && (x - from[0]) * dir > HOP && (to[0] - x) * dir > HOP)
      .sort((a, b) => (a[0] - b[0]) * dir)
    return over.map(([x]) => ` H${x - dir * HOP} a${HOP},${HOP} 0 0 ${dir > 0 ? 1 : 0} ${2 * dir * HOP},0`).join("") + ` H${to[0]}`
  }
  const length = (a: Point, b: Point) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])
  let d = `M${corners[0][0]},${corners[0][1]}`
  let last = corners[0]
  for (let i = 1; i < corners.length; i++) {
    const [prev, p, next] = [corners[i - 1], corners[i], corners[i + 1]]
    if (!next) {
      d += step(last, p)
      break
    }
    const r = Math.min(radius, length(prev, p) / 2, length(p, next) / 2)
    const before: Point = [p[0] - Math.sign(p[0] - prev[0]) * r, p[1] - Math.sign(p[1] - prev[1]) * r]
    const after: Point = [p[0] + Math.sign(next[0] - p[0]) * r, p[1] + Math.sign(next[1] - p[1]) * r]
    d += `${step(last, before)} Q${p[0]},${p[1]} ${after[0]},${after[1]}`
    last = after
  }
  return d
}

/** 0, +1, −1, +2, −2… tracks from the middle. */
const offset = (index: number) => (index % 2 ? 1 : -1) * Math.ceil(index / 2)

/** The lowest index not taken by an overlapping span. */
function stack<T extends { from: number; to: number }>(spans: T[]) {
  const placed: (T & { index: number })[] = []
  for (const span of [...spans].sort((a, b) => a.from - b.from)) {
    const taken = new Set(placed.filter((o) => span.from <= o.to + 4 && o.from <= span.to + 4).map((o) => o.index))
    let index = 0
    while (taken.has(index)) index++
    placed.push({ ...span, index })
  }
  return placed
}

/**
 * Lines between grid cells. Level cards are joined straight; others turn in
 * the gutter, each turn on its own track. Hops from one card share a track and
 * split there; hops into one card merge the same way. Hops past a column run in
 * the channel between rows; hops to a card in the same column leave through its
 * bottom or top, or round its right side when a card is in between; hops back
 * to the left take lanes under every card. A label sits on a stretch of line
 * that is the hop's own: by the arrow, else by the source, else on the turn.
 */
export function routeLines(edges: LinkEdge[], cells: Map<string, Cell>, rows: number, m: Metrics, width: (e: LinkEdge) => number) {
  const left = (c: number) => m.x[c]
  const right = (c: number) => left(c) + m.card
  const top = (r: number) => m.pad + r * ROW
  const middle = (key: string) => top(cells.get(key)!.r) + CARD_H / 2
  const taken = new Set([...cells.values()].map(({ c, r }) => `${c}:${r}`))
  const kind = (s: Cell, t: Cell, e: LinkEdge) => {
    if (e.from === e.to || t.c < s.c) return "back"
    if (t.c === s.c) {
      const [low, high] = [Math.min(s.r, t.r), Math.max(s.r, t.r)]
      for (let r = low + 1; r < high; r++) if (taken.has(`${s.c}:${r}`)) return "side"
      return "stacked"
    }
    // Level cards with nothing between are joined straight, stepping to the arrow before the card.
    if (t.r === s.r) {
      let clear = true
      for (let c = s.c + 1; c < t.c; c++) if (taken.has(`${c}:${s.r}`)) clear = false
      if (clear) return "straight"
    }
    return t.c === s.c + 1 ? "bend" : "skip"
  }
  const enter = new Map<string, number>()
  const row = new Map<string, number>()
  const step = new Map<string, number>()
  // Every hop into a card's left side has an arrow of its own, and the arrows share the edge
  // evenly: one in the middle, two at the thirds. They are ordered by where they come from, so
  // they do not cross; hops back from the right come round from below.
  for (const [to, t] of cells) {
    const coming = edges.filter((e) => {
      const s = cells.get(e.from)
      return e.to === to && s && (s.c !== t.c || e.from === to)
    })
    if (coming.length < 2) continue
    const order = (e: LinkEdge) => (cells.get(e.from)!.c < t.c ? cells.get(e.from)!.r : Infinity)
    coming.sort((a, b) => order(a) - order(b) || a.key.localeCompare(b.key))
    const n = coming.length
    const entries = coming.map((_, i) => (i - (n - 1) / 2) * (CARD_H / (n + 1)))
    // Labels need rows further apart than the arrows: from the middle out, each row is a label
    // from the last and clear of the other arrows, and a line steps from its row to its arrow
    // before the card, the outermost nearest, so no steps cross. An arrow nearly level with its
    // row moves onto the row instead. A level line keeps the middle row whatever its arrow.
    const straight = coming.findIndex((e) => kind(cells.get(e.from)!, t, e) === "straight")
    const pivot = straight >= 0 ? straight : (n - 1) / 2
    if (straight >= 0) enter.set(coming[straight].key, Math.round(entries[straight]))
    for (const side of [-1, 1]) {
      const indices = coming.map((_, i) => i).filter((i) => (i - pivot) * side > 0)
      if (side < 0) indices.reverse()
      let last = Number.isInteger(pivot) ? 0 : -LABEL_ROW / 2
      for (const i of indices) {
        const own = side * entries[i]
        let at = Math.max(own, last + LABEL_ROW)
        while (at - own >= 4 && coming.some((_, j) => j !== i && Math.abs(side * entries[j] - at) < 8)) at += 4
        if (at - own < 4) entries[i] = side * at
        last = at
        enter.set(coming[i].key, Math.round(entries[i]))
        row.set(coming[i].key, side * at)
        step.set(coming[i].key, side < 0 ? i : n - 1 - i)
      }
    }
  }
  const endY = (e: LinkEdge) => middle(e.to) + (enter.get(e.key) ?? 0)
  const rowY = (e: LinkEdge) => middle(e.to) + (row.get(e.key) ?? enter.get(e.key) ?? 0)
  const lines = edges.filter((e) => cells.has(e.from) && cells.has(e.to)).map((e) => {
    const s = cells.get(e.from)!, t = cells.get(e.to)!
    return { e, s, t, kind: kind(s, t, e) }
  })
  const across = lines.filter((l) => l.kind === "straight" || l.kind === "bend" || l.kind === "skip")
  const count = (side: "from" | "to", key: string) => across.filter((l) => l.e[side] === key).length
  const fanOut = (l: (typeof lines)[number]) => count("from", l.e.from) > 1

  // A hop past a column crosses in the channel by its source row, toward the target.
  const channelOf = (s: Cell, t: Cell) => (t.r > s.r || (t.r === s.r && s.r + 1 < rows) ? s.r + 1 : s.r)
  const channels = stack(lines.filter((l) => l.kind === "skip").map((l) => ({
    key: l.e.key, channel: channelOf(l.s, l.t), from: right(l.s.c), to: left(l.t.c),
  })).sort((a, b) => a.channel - b.channel))
  const channelY = new Map<string, number>()
  for (const ch of new Set(channels.map((c) => c.channel))) {
    for (const c of stack(channels.filter((o) => o.channel === ch))) {
      channelY.set(c.key, top(ch) - (ROW - CARD_H) / 2 + offset(c.index) * TRACK)
    }
  }

  // The vertical runs in each gutter, merged by the card they split from or join at.
  const runs = new Map<string, { gutter: number; from: number; to: number }>()
  const run = (gutter: number, group: string, a: number, b: number) => {
    const id = `${gutter}|${group}`
    const known = runs.get(id)
    runs.set(id, { gutter, from: Math.min(a, b, known?.from ?? Infinity), to: Math.max(a, b, known?.to ?? -Infinity) })
    return id
  }
  // Hops from one card split at one point. A start's single hop turns by its target: its label
  // then sits by the start card, on a row of its own.
  const into = (l: (typeof lines)[number]) => (fromStart(l.e) && !fanOut(l) ? `i:${l.e.to}:${endY(l.e)}` : `o:${l.e.from}`)
  const turns = new Map<string, string[]>()
  for (const l of lines) {
    const ys = [middle(l.e.from), endY(l.e)]
    if (l.kind === "bend") turns.set(l.e.key, [run(l.s.c, into(l), ys[0], rowY(l.e))])
    if (l.kind === "side") turns.set(l.e.key, [run(l.s.c, `s:${l.e.key}`, ys[0], ys[1])])
    if (l.kind === "skip") {
      const y = channelY.get(l.e.key)!
      turns.set(l.e.key, [run(l.s.c, `o:${l.e.from}`, ys[0], y), run(l.t.c - 1, `i:${l.e.to}:${ys[1]}`, y, rowY(l.e))])
    }
  }
  // Merges sit toward the target and splits toward the source, leaving their labels room.
  const trackX = new Map<string, number>()
  for (const gutter of new Set([...runs.values()].map((r) => r.gutter))) {
    for (const merge of [true, false]) {
      const here = [...runs].filter(([id, r]) => r.gutter === gutter && id.includes("|i:") === merge).map(([id, r]) => ({ id, ...r }))
      const base = merge ? left(gutter + 1) - m.merge[gutter] : right(gutter) + (m.split[gutter] ?? SPLIT)
      for (const r of stack(here)) trackX.set(r.id, base + offset(r.index) * TRACK)
    }
  }

  const cardsBottom = top(Math.max(rows, 1) - 1) + CARD_H
  // Same-column hops spread along the card edges they leave and enter, both ways in one order,
  // so hops each way between two cards run side by side.
  const spread = new Map<string, number>()
  const shared = new Set<string>()
  const ends = new Map<string, [string, LinkEdge][]>()
  for (const l of lines.filter((l) => l.kind === "stacked")) {
    const down = l.t.r > l.s.r
    for (const [side, key, edge] of [["from", l.e.from, down], ["to", l.e.to, !down]] as const) {
      const id = `${key}:${edge}`
      ends.set(id, [...(ends.get(id) ?? []), [side, l.e]])
    }
  }
  for (const [id, list] of ends) {
    const x = left(cells.get(id.slice(0, id.lastIndexOf(":")))!.c)
    list.sort(([, a], [, b]) => a.key.localeCompare(b.key))
      .forEach(([side, e], i) => {
        spread.set(`${side}:${e.key}`, x + (m.card * (i + 1)) / (list.length + 1))
        if (list.length > 1) shared.add(e.key)
      })
  }
  let lanes = 0
  let reach = 0
  const draw = (points: Point[]) => {
    reach = Math.max(reach, ...points.map(([x]) => x))
    return { points }
  }
  // Places along a stretch of line, from its middle outwards.
  const along = (a: Point, b: Point, room = 30) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) < room ? []
    : [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9].map((f): Point => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f])
  const drafts: { e: LinkEdge; points: Point[]; options: Point[] }[] = []
  for (const l of lines) {
    const { e, s, t } = l
    const ay = middle(e.from), by = endY(e)
    const ax = right(s.c), bx = left(t.c)
    const w = width(e)
    // By the arrow or by the source, on a level stretch from `from` to `to` that the label fits in.
    const level = (from: number, to: number, y: number, atEnd: boolean, gap = BY_ARROW): Point[] => {
      // Edges line up: by the arrow flush right, by the source flush left.
      const x = atEnd ? to - gap - w / 2 : from + 10 + w / 2
      return x - w / 2 >= from + 4 && x + w / 2 <= to - 6 ? [[x, y]] : []
    }
    if (l.kind === "straight") {
      const sx = by === ay ? bx : bx - BY_ARROW - 16 - (step.get(e.key) ?? 0) * 8
      drafts.push({ e, ...draw([[ax, ay], [sx, ay], [sx, by], [bx, by]]), options: [
        ...(by === ay ? level(ax, bx, ay, true) : level(ax, sx, ay, true, 10)),
        ...(fanOut(l) ? [] : level(ax, sx, ay, false)), ...along([ax + SLOT, ay], [sx - SLOT, ay], 0),
      ] })
    } else if (l.kind === "bend") {
      const x = trackX.get(turns.get(e.key)![0])!
      // A start on a row of its own steps to its entry before the arrow; its label sits on the row.
      const ry = rowY(e), sx = bx - BY_ARROW - 16 - (step.get(e.key) ?? 0) * 8
      const byArrow = ry === by ? level(x + 10, bx, by, true) : level(x + 10, sx, ry, true, 10)
      const bySource = fanOut(l) ? [] : level(ax, x - 10, ay, false)
      const corners: Point[] = ry === by ? [[x, by]] : [[x, ry], [sx, ry], [sx, by]]
      // In a narrow gutter, by the arrow still: over the hop's own turn but clear of other lines.
      drafts.push({ e, ...draw([[ax, ay], [x, ay], ...corners, [bx, by]]), options: [
        ...(fromStart(e) ? [...bySource, ...byArrow] : [...byArrow, ...bySource]), [ry === by ? bx - BY_ARROW - w / 2 : Math.max(x, Math.min(bx - BY_ARROW - w / 2, sx)), ry], ...along([x, ay], [x, ry]),
        ...level(ax, x - 10, ay, false), [x, (ay + by) / 2],
      ] })
    } else if (l.kind === "skip") {
      const [first, second] = turns.get(e.key)!.map((id) => trackX.get(id)!)
      const y = channelY.get(e.key)!
      // Into the target on its row, stepping to its arrow, as a bend does.
      const ry = rowY(e), sx = bx - BY_ARROW - 16 - (step.get(e.key) ?? 0) * 8
      const end: Point[] = ry === by ? [[second, by]] : [[second, ry], [sx, ry], [sx, by]]
      drafts.push({ e, ...draw([[ax, ay], [first, ay], [first, y], [second, y], ...end, [bx, by]]), options: along([first, y], [second, y], 0) })
    } else if (l.kind === "side") {
      const x = trackX.get(turns.get(e.key)![0])!
      drafts.push({ e, ...draw([[ax, ay], [x, ay], [x, by], [ax, by]]), options: [...along([x, ay], [x, by]), [x, (ay + by) / 2]] })
    } else if (l.kind === "stacked") {
      const down = t.r > s.r
      const sx = spread.get(`from:${e.key}`)!, tx = spread.get(`to:${e.key}`)!
      const y1 = down ? top(s.r) + CARD_H : top(s.r), y2 = down ? top(t.r) : top(t.r) + CARD_H
      // Hops sharing an edge label by their sources, a row apart; a crossing line in the middle is passed too.
      const dir = down ? 1 : -1
      const near: Point[] = [[sx, y1 + dir * 12], [tx, y2 - dir * 12]]
      const centre: Point = [(sx + tx) / 2, (y1 + y2) / 2]
      drafts.push({ e, ...draw([[sx, y1], [sx, (y1 + y2) / 2], [tx, (y1 + y2) / 2], [tx, y2]]),
        options: shared.has(e.key) ? [...near, centre] : [centre, ...near] })
    } else {
      // Back to the left, on a lane of its own under every card; the margin has room for its approach.
      const lane = cardsBottom + LANE * ++lanes
      const departure = ax + 16 + (lanes - 1) * 10
      const approach = bx - backReach(lanes - 1)
      drafts.push({ e, ...draw([[ax, ay], [departure, ay], [departure, lane], [approach, lane], [approach, by], [bx, by]]), options: [[(departure + approach) / 2, lane]] })
    }
  }
  // A label sits on its own line only: it covers no other line, so it cannot be read as
  // another hop's, nor its own arrow, a card or another label. The preferred places come first, then anywhere
  // along the line; the most constrained lines are placed first.
  const segments = drafts.map(({ points }) => points.slice(1).map((p, i) => [points[i], p] as const))
  const crosses = (own: number, [x, y]: Point, w: number) => segments.reduce((sum, list, i) => sum + (i === own ? 0
    : list.filter(([a, b]) => Math.max(a[0], b[0]) > x - w / 2 + 2 && Math.min(a[0], b[0]) < x + w / 2 - 2
      && Math.max(a[1], b[1]) > y - 8 && Math.min(a[1], b[1]) < y + 8).length), 0)
  // The cards a label covers: worse than crossing lines, though not as bad as covering a label.
  const covers = ([x, y]: Point, w: number) => [...cells.values()].filter(({ c, r }) =>
    x + w / 2 > left(c) && x - w / 2 < right(c) && y + 10 > top(r) && y - 10 < top(r) + CARD_H).length
  // The stretch before a hop's arrow, where its label would crowd it.
  const arrows = drafts.map(({ points }) => {
    const [a, b] = points.slice(-2)
    const [dx, dy] = [Math.sign(b[0] - a[0]), Math.sign(b[1] - a[1])]
    const end: Point = [b[0] - dx * (BY_ARROW - 2), b[1] - dy * (BY_ARROW - 2)]
    return [Math.min(b[0], end[0]) - 4 * Math.abs(dy), Math.max(b[0], end[0]) + 4 * Math.abs(dy),
      Math.min(b[1], end[1]) - 4 * Math.abs(dx), Math.max(b[1], end[1]) + 4 * Math.abs(dx)]
  })
  const crowds = (own: number, [x, y]: Point, w: number) => {
    const [x1, x2, y1, y2] = arrows[own]
    return x + w / 2 > x1 && x - w / 2 < x2 && y + 10 > y1 && y - 10 < y2 ? 1 : 0
  }
  const labels: [number, number, number][] = []
  // Labels on each other cannot be read at all: worse than crossing any number of lines. Near is only crowded.
  const overlap = ([x, y]: Point, w: number) => labels.reduce((sum, [ox, oy, ow]) =>
    sum + (Math.abs(x - ox) < (w + ow) / 2 + 2 && Math.abs(y - oy) < 22 ? 1_000_000 : 0)
      + Math.max(0, (w + ow) / 2 + 6 - Math.abs(x - ox)) * Math.max(0, 24 - Math.abs(y - oy)), 0)
  const label = new Map<string, Point>()
  const order = drafts.map((draft, i) => ({ ...draft, i })).sort((a, b) => a.options.length - b.options.length)
  for (const { e, options, i } of order) {
    const w = width(e)
    const anywhere = segments[i].flatMap(([a, b]) => along(a, b, w + 24))
    const spots = [...options, ...anywhere]
    const cost = (o: Point) => (crosses(i, o, w) + crowds(i, o, w)) * 10_000 + covers(o, w) * 100_000 + overlap(o, w)
    const spot = spots.find((o) => cost(o) === 0) ?? spots.reduce((a, b) => (cost(b) < cost(a) ? b : a))
    labels.push([...spot, w])
    label.set(e.key, spot)
  }
  // Where a level stretch crosses another line's upright one away from either's ends, it hops
  // over it, so a crossing is not read as a junction.
  const uprights = segments.map((list) => list.filter(([a, b]) => a[0] === b[0]))
  const paths: ({ e: LinkEdge; points: Point[] } & LinkRoute)[] = drafts.map(({ e, points }, i) => {
    const hops = segments[i].filter(([a, b]) => a[1] === b[1]).flatMap(([a, b]) => uprights.flatMap((list, j) => j === i ? [] : list
      .filter(([c, d]) => c[0] > Math.min(a[0], b[0]) + 14 && c[0] < Math.max(a[0], b[0]) - 14
        && Math.min(c[1], d[1]) < a[1] - 2 && Math.max(c[1], d[1]) > a[1] + 2)
      .map(([c]): Point => [c[0], a[1]])))
    const length = segments[i].reduce((sum, [a, b]) => sum + Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]), 0)
    return { e, points, d: polyline(points, 10, hops), label: label.get(e.key)!, length }
  })
  return { paths, right: reach, bottom: cardsBottom + LANE * lanes }
}

// ---- canvas ----

/** The lines to draw, each the worst of the hops it stands for, and the grid sized to the room. */
export function measure(edges: LinkEdge[], placed: Map<string, Cell>, room: number, editing: boolean) {
  const columns = Math.max(1, ...[...placed.values()].map((cell) => cell.c + 1)) + (editing ? 1 : 0)
  const rows = Math.max(1, ...[...placed.values()].map((cell) => cell.r + 1)) + (editing ? 1 : 0)
  // Viewing, parallel hops share a line; editing keeps each one to pick.
  const groups = editing ? edges.map((e) => [e]) : bundles(edges)
  // A line keeps its first hop's key as states change; it shows the worst hop.
  const drawn = groups.map((group) => ({ ...lead(group), key: group[0].key }))
  const members = new Map(drawn.map((e, i) => [e.key, groups[i]]))
  const labelSize = (e: LinkEdge) => labelWidth(e, members.get(e.key)!)
  // Narrowed to the room, and past that drawn smaller, down to a readable size; then it scrolls.
  const m = fit(columns, room, entryRoom(drawn, placed, labelSize), leadRoom(drawn, placed))
  return { columns, rows, groups, drawn, members, labelSize, m }
}

type Drag = { pointer: number } & (
  | { kind: "move"; key: string; dx: number; dy: number; startX: number; startY: number; x: number; y: number; moved: boolean }
  | { kind: "connect"; from: string; x: number; y: number }
)

const focusClass = "focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300"

export function Canvas({ nodes, edges, positions, flag, measurers = [], showAddress = false, editing = false, selected = null, onSelect, onMove, onConnect }: {
  nodes: LinkNode[]
  edges: LinkEdge[]
  /** Saved card positions; cards without one are placed by the canvas. */
  positions: Record<string, [number, number]>
  flag: (country: string) => React.ReactNode
  measurers?: readonly MeasuringNode[]
  showAddress?: boolean
  editing?: boolean
  selected?: string | null
  onSelect?: (key: string | null) => void
  /** Every card's place after a drop, so the whole grid is saved as drawn. */
  onMove?: (positions: Record<string, [number, number]>) => void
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
  // The drawing is centred in whatever room the frame has.
  const [room, setRoom] = useState<[number, number]>([0, 0])
  useEffect(() => {
    const element = frame.current
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => setRoom([element.clientWidth, element.clientHeight]))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  // The comets stop while the drawing is out of view or the page is hidden.
  const lines = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const element = frame.current
    if (!element || typeof IntersectionObserver === "undefined") return
    let seen = true
    const apply = () => {
      const svg = lines.current
      if (!svg?.pauseAnimations) return
      if (seen && !document.hidden) svg.unpauseAnimations()
      else svg.pauseAnimations()
    }
    const observer = new IntersectionObserver(([entry]) => {
      seen = entry.isIntersecting
      apply()
    })
    observer.observe(element)
    document.addEventListener("visibilitychange", apply)
    return () => {
      observer.disconnect()
      document.removeEventListener("visibilitychange", apply)
    }
  }, [])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const moved = useRef(false)
  const placed = gridCells(nodes.map((n) => n.key), positions, edges)
  const { columns, rows, groups, drawn, members, labelSize, m } = measure(edges, placed, room[0], editing)
  const place = ({ c, r }: Cell): [number, number] => [m.x[c], m.pad + r * ROW]
  // While a card is dragged, it shows where it would land and what it would swap with.
  const dropX = drag?.kind === "move" ? drag.x - drag.dx : 0
  const target = drag?.kind === "move" && drag.moved ? {
    c: m.x.reduce((best, x, c) => (Math.abs(x - dropX) < Math.abs(m.x[best] - dropX) ? c : best), 0),
    r: Math.min(rows - 1, Math.max(0, Math.round((drag.y - drag.dy - m.pad) / ROW))),
  } : null
  const cells = new Map(placed)
  if (drag?.kind === "move" && target && placed.has(drag.key)) {
    const other = [...placed].find(([key, cell]) => key !== drag.key && cell.c === target.c && cell.r === target.r)
    if (other) cells.set(other[0], placed.get(drag.key)!)
    cells.set(drag.key, target)
  }
  const at = (key: string) => place(cells.get(key) ?? { c: 0, r: 0 })
  const { paths, right, bottom } = routeLines(drawn, cells, rows, m, labelSize)
  // The worst hops are drawn last, over any line they share a stretch with.
  const painted = [...paths].sort((a, b) => RANK[hopState(a.e)] - RANK[hopState(b.e)])
  const contentWidth = Math.max(m.x[columns - 1] + m.card, right) + m.pad
  const contentHeight = bottom + m.pad
  const scale = room[0] > 0 ? Math.min(1, Math.max(0.75, room[0] / contentWidth)) : 1
  // Whole pixels, the width never over the room: a fraction too wide would show a scrollbar,
  // which narrows the room and changes the scale, and the frame would keep resizing. The frame
  // grows to the height and never scrolls up and down.
  const width = Math.max(Math.floor(contentWidth * scale), room[0])
  const height = Math.max(Math.ceil(contentHeight * scale), full ? room[1] : editing ? 360 : 300)
  const shift: [number, number] = [Math.round((width - contentWidth * scale) / 2), Math.round((height - contentHeight * scale) / 2)]
  // Outside editing, keep the chains under the pointer, else the selected ones, in the foreground.
  const routes = editing ? [] : chains(edges)
  const focus = editing ? null : hover ?? selected
  const focused = focus ? groups.find((group) => group.some((e) => e.key === focus)) ?? [{ key: focus }] : []
  const lit = focus ? new Set(focused.flatMap(({ key }) => [...through(routes, edges, key).keys])) : null
  const dim = (key: string) => lit !== null && !(members.get(key) ?? [{ key }]).some((e) => lit.has(e.key))
  const picked = (key: string) => (members.get(key) ?? []).some((e) => e.key === selected)
  // Each start has its colour; focusing a start or one of its hops lights its whole route in it.
  // By monitor number, so a start keeps its colour on both pages and as others are added.
  const hue = new Map(nodes.filter((n) => n.kind === "origin").map((n) => n.key)
    .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))).map((key, i) => [key, START_COLORS[i % START_COLORS.length]]))
  const focusEdge = focus ? edges.find((e) => e.key === focus) : undefined
  const tint = focus ? hue.get(focus) ?? (focusEdge ? hue.get(focusEdge.from) : undefined) : undefined
  const strokeOf = (e: LinkEdge, state: LinkState) => state === "high" || state === "down" ? STROKE[state]
    : tint && lit && !dim(e.key) ? tint : hue.get(e.from) ?? STROKE[state]
  const strokes = [...new Set([...Object.values(STROKE), ...START_COLORS])]
  const arrow = (color: string) => `url(#${marker}-a${strokes.indexOf(color)})`
  /** The pointer in drawing coordinates. */
  const point = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale] as const
  }
  const free = editing ? Array.from({ length: columns * rows }, (_, i) => ({ c: i % columns, r: Math.floor(i / columns) }))
    .filter(({ c, r }) => ![...cells.values()].some((cell) => cell.c === c && cell.r === r)) : []
  const names = new Map(nodes.map((n) => [n.key, n.name]))
  const sources = new Map([...nodes, ...measurers].map((n) => [n.id, n]))
  const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  const hovering = (key: string) => ({
    onPointerEnter: () => setHover(key),
    onPointerLeave: () => setHover((current) => (current === key ? null : current)),
  })
  function up(e: React.PointerEvent) {
    if (!drag || drag.pointer !== e.pointerId) return
    if (drag.kind === "move" && target) {
      onMove?.(Object.fromEntries([...cells].map(([key, cell]) => [key, cellAt(cell)])))
    }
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
        className={`isolate min-w-0 max-w-full overscroll-x-contain ${full ? "overflow-auto [scrollbar-gutter:stable]" : "overflow-x-auto overflow-y-hidden rounded-xl"} border border-slate-800 bg-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500`}
      >
        {full && (
          <button type="button" onClick={() => document.exitFullscreen().catch(() => {})}
            className={`fixed top-3 right-3 z-30 inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 ${focusClass}`}>
            <Minimize2 aria-hidden="true" className="size-3.5" /> 退出全屏
          </button>
        )}
        <div
          className="relative min-w-full select-none"
          style={{ width, height, background: BACKDROP }}
          onPointerMove={(e) => {
            if (!drag || drag.pointer !== e.pointerId) return
            const [x, y] = point(e)
            if (drag.kind === "move" && !moved.current && Math.hypot(x - drag.startX, y - drag.startY) < 5) return
            if (drag.kind === "move") moved.current = true
            setDrag({ ...drag, x, y, ...(drag.kind === "move" ? { moved: true } : {}) })
          }}
          onPointerUp={up}
          onPointerCancel={(e) => {
            if (drag?.pointer === e.pointerId) setDrag(null)
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget || e.target === ref.current) onSelect?.(null)
          }}
        >
        <div ref={ref} className="absolute origin-top-left" style={{ left: shift[0], top: shift[1], width: contentWidth, height: contentHeight, transform: scale < 1 ? `scale(${scale})` : undefined }}>
          <svg ref={lines} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-visible" width={contentWidth} height={contentHeight}>
            <defs>
              {strokes.map((color, i) => (
                <marker key={color} id={`${marker}-a${i}`} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={6} markerHeight={6} orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill={color} />
                </marker>
              ))}
              {/* In drawing units: a level line has no height for a relative region to grow from. */}
              <filter id={`${marker}-glow`} filterUnits="userSpaceOnUse" x={0} y={0} width={contentWidth} height={contentHeight}>
                <feGaussianBlur stdDeviation="2.5" result="blur" />
                <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
              </filter>
            </defs>
            {free.map(({ c, r }) => {
              const [x, y] = place({ c, r })
              const aimed = target?.c === c && target.r === r
              return <rect key={`${c}:${r}`} x={x + 0.5} y={y + 0.5} width={m.card - 1} height={CARD_H - 1} rx={12}
                fill={aimed ? "#38bdf814" : "none"} stroke={aimed ? "#7dd3fc" : "#334155"} strokeDasharray="4 5" opacity={aimed ? 1 : 0.6} />
            })}
            {drag?.kind === "move" && target && (() => {
              const [x, y] = place(target)
              return <rect x={x + 0.5} y={y + 0.5} width={m.card - 1} height={CARD_H - 1} rx={12} fill="#38bdf814" stroke="#7dd3fc" strokeDasharray="4 5" />
            })()}
            {painted.map(({ e, d, length }) => {
              const state = hopState(e)
              const alarm = state === "down" || state === "high"
              const color = strokeOf(e, state)
              const flow = color === STROKE[state] ? (state === "high" ? STROKE.high : FLOW) : color
              // A comet of light shoots out along each working hop, glides into the target and rests a
              // moment. Lines start at different moments, so they do not pulse together.
              const travel = Math.max(1.4, length / 120)
              const dur = travel / COMET_RUN
              const begin = -((hash(e.key) % 1000) / 1000) * dur
              return (
                <g key={e.key} opacity={dim(e.key) ? 0.18 : 1}>
                  <path d={d} fill="none" stroke={color} strokeLinejoin="round"
                    opacity={alarm || picked(e.key) ? 1 : 0.85}
                    markerEnd={arrow(color)}
                    filter={alarm && !dim(e.key) ? `url(#${marker}-glow)` : undefined}
                    strokeWidth={picked(e.key) ? 2.6 : alarm ? 2.2 : 1.3} strokeDasharray={e.auto ? undefined : e.ping ? "2 4" : "5 4"} />
                  {(state === "ok" || state === "high") && !editing && !still && (
                    // Keyed by the path: a changed path is not picked up by a running animation.
                    <g key={d} fill="none" strokeLinecap="round" opacity={0}>
                      <animate attributeName="opacity" values={COMET_FADE} keyTimes={COMET_FADE_TIMES}
                        dur={`${dur.toFixed(2)}s`} begin={`${begin.toFixed(2)}s`} repeatCount="indefinite" />
                      {COMET.map(({ dash, width, opacity, core }) => (
                        <path key={`${dash}-${width}`} d={d} stroke={core ? "#f8fafc" : flow} strokeWidth={width} opacity={opacity}
                          strokeDasharray={`${dash} ${length + COMET_TAIL + dash}`} strokeDashoffset={dash}>
                          <animate attributeName="stroke-dashoffset" values={`${dash};${dash - length - COMET_TAIL};${dash - length - COMET_TAIL}`}
                            keyTimes={`0;${COMET_RUN};1`} calcMode="spline" keySplines={COMET_EASE} dur={`${dur.toFixed(2)}s`} begin={`${begin.toFixed(2)}s`} repeatCount="indefinite" />
                        </path>
                      ))}
                    </g>
                  )}
                </g>
              )
            })}
            {drag?.kind === "connect" && (() => {
              const [x, y] = at(drag.from)
              return <path d={`M${x + m.card},${y + CARD_H / 2} L${drag.x},${drag.y}`} stroke="#7dd3fc" strokeDasharray="4 4" />
            })()}
          </svg>
          {nodes.map((n) => {
            // A dragged card follows the pointer; its cell shows where it lands.
            const held = drag?.kind === "move" && drag.key === n.key && target !== null
            const [x, y] = held ? [drag.x - drag.dx, drag.y - drag.dy] : at(n.key)
            const look = hue.has(n.key) ? { ...KINDS[n.kind], color: hue.get(n.key)! } : KINDS[n.kind]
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
              <div key={n.key} data-card={n.key} className={`absolute focus-within:z-20 ${held ? "z-20 opacity-90 drop-shadow-2xl" : ""}`} style={{ left: x, top: y, width: m.card, height: CARD_H }}
                {...hovering(n.key)}>
                <Tag
                  type={onSelect ? "button" : undefined}
                  aria-label={onSelect ? n.name : undefined}
                  aria-pressed={onSelect ? picked : undefined}
                  className={`relative flex size-full items-center gap-2.5 border px-3 text-left text-slate-100 transition-opacity ${n.kind === "origin" ? "pl-2.5" : "rounded-xl"} ${dim(n.key) ? "opacity-40" : ""} ${n.kind === "target" ? "border-dashed" : ""} ${movable ? "touch-none cursor-grab active:cursor-grabbing" : onSelect ? "cursor-pointer" : ""} ${focusClass}`}
                  style={{
                    // A pill-ended start; a "full" radius would shrink the right corners with it.
                    borderRadius: n.kind === "origin" ? `${CARD_H / 2}px 14px 14px ${CARD_H / 2}px` : undefined,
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
                    setDrag({ kind: "move", pointer: e.pointerId, key: n.key, dx: px - x, dy: py - y, startX: px, startY: py, x: px, y: py, moved: false })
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
            const state = hopState(e)
            const own = strokeOf(e, state)
            const { result, loss, count, notice, borrowed } = labelParts(e, members.get(e.key)!)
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
                  borderColor: picked(e.key) ? "#38bdf8" : alarm ? `${FIGURE[state]}99` : own === STROKE[state] ? "#334155" : `${own}b3`,
                  boxShadow: alarm ? `0 0 10px -2px ${FIGURE[state]}99` : undefined,
                }}
                className={`absolute z-10 inline-flex h-5 -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border px-2 font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums ${picked(e.key) ? "bg-slate-800" : "bg-slate-950/90"} ${dim(e.key) ? "opacity-40 hover:opacity-100 focus-visible:opacity-100" : ""} ${focusClass}`}
              >
                <span>{result}</span>
                {loss !== null && <span className={state === "down" ? "text-red-300" : "text-amber-300"}>{loss}%</span>}
                {count > 1 && <span className="font-normal text-slate-400">×{count}</span>}
                {borrowed && <span title="由其他节点代测" className="rounded-sm bg-slate-700/80 px-0.5 font-sans text-[10px] font-normal leading-3.5 text-slate-300">代</span>}
                {notice && <TriangleAlert aria-hidden="true" className="size-3 shrink-0 text-amber-300" />}
              </Tag>
            )
          })}
          {hover && !editing && !drag && (() => {
            const edge = paths.find((p) => p.e.key === hover)
            const node = nodes.find((n) => n.key === hover)
            const [ax, ay] = edge ? edge.label : node ? [at(node.key)[0] + m.card + 10, at(node.key)[1]] : [0, 0]
            const below = ay * scale + shift[1] < height / 2
            return (edge || node) && (
              <div role="tooltip" className="pointer-events-none absolute z-30 w-max max-w-md rounded-lg border border-slate-600 bg-slate-900/95 px-3 py-2 text-xs leading-6 text-slate-200 shadow-2xl"
                style={{ left: Math.max((8 - shift[0]) / scale, Math.min(ax - (edge ? 40 : 0), (width - shift[0]) / scale - 456)), ...(below ? { top: ay + (edge ? 14 : 0) } : { bottom: contentHeight - ay + 14 }) }}>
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
    </div>
  )
}

const BACKDROP = "radial-gradient(ellipse 60% 70% at 15% 0%, #1e3a8a33, transparent 70%), " +
  "radial-gradient(ellipse 50% 60% at 95% 100%, #0e749033, transparent 70%), " +
  "radial-gradient(#94a3b81a 1px, transparent 1px) 0 0 / 22px 22px"

/** What a line's label shows: its result, a partial loss, how many hops share it, a warning. */
function labelParts(e: LinkEdge, group: LinkEdge[]) {
  const state = hopState(e)
  const delegated = usesAlternateMeasurer(e)
  const result = e.pending ? "待保存"
    : forwardingBlocked(e) ? "异常"
    : e.probe_paused || e.issue === "over_limit" ? "暂停"
    : delegated ? "代测"
    : state === "unknown" ? "待确认"
    : e.loss === 100 ? "不通"
    : latencyText(e)
  const partial = state !== "unknown" && !delegated && !forwardingBlocked(e) && !!e.loss && e.loss < 100
  return {
    result, loss: partial ? e.loss : null, count: group.length,
    notice: group.some((m) => edgeNotices(m).length > 0), borrowed: measuredForEntry(e),
  }
}

/** About how wide a label is drawn: 11px monospace, wider for Chinese characters. */
function labelWidth(e: LinkEdge, group: LinkEdge[]) {
  const { result, loss, count, notice, borrowed } = labelParts(e, group)
  const text = (t: string) => [...t].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 11 : 6.7), 0)
  return 18 + text(result) + (loss !== null ? 4 + text(`${loss}%`) : 0) + (count > 1 ? 4 + text(`×${count}`) : 0)
    + (notice ? 16 : 0) + (borrowed ? 22 : 0)
}

/** How a hop was measured, for its tooltip and accessible name. */
function hopKind(e: LinkEdge, source?: MeasuringNode) {
  if (e.auto) return `realm 转发${e.listen === undefined ? "" : ` · 监听 ${e.listen}`} · 目标端口 ${e.port}`
  if (e.ping) return `延迟监控 · 由 ${measurementName(e, source)}${measuredForEntry(e) ? " 代测" : " 测量"}`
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
  const states = edges.map(hopState)
  const bad = states.filter((s) => s === "down" || s === "high").length
  const unknown = states.filter((s) => s === "unknown").length
  const muted = "text-muted-foreground"
  return (
    <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
      <span title="各跳都有实际起点的测量，且未达到异常阈值">
        <b className="text-lg font-semibold tabular-nums">{totals.filter((t) => t.state === "ok").length}</b><span className={muted}>/{paths.length} 条链路正常</span>
      </span>
      <span>
        <b className={`text-lg font-semibold tabular-nums ${bad ? "text-red-600 dark:text-red-400" : ""}`}>{bad}</b>
        <span className={muted}> 段异常</span>
      </span>
      {unknown > 0 && <span className={muted}>{unknown} 段待确认</span>}
    </div>
  )
}
