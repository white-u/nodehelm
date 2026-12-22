// What /api/links returns, how its hops read, and where the canvas draws them:
// the grid, the lines between cards and the place of every label. No React, so
// it is checked without a page. The same file serves the panel and the default
// theme (web-theme/src/components/linkLayout.ts); keep the two copies equal.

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
export const MODULES: Record<string, string> = { snell: "Snell", sb: "singbox" }
const REGIONS = new Intl.DisplayNames(["zh-CN"], { type: "region", style: "short" })

export const CARD_W = 188
export const CARD_H = 56
/** Room between columns: a label by each card and the tracks where hops turn. */
const GUTTER = 212
export const COL = CARD_W + GUTTER
// Keep the saved grid independent of the denser display spacing.
const SAVED_ROW = 116
export const ROW = CARD_H + 52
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
/** As many hops into one card as join on one trunk before a single arrow, not an arrow each. */
export const MERGE = 4
/** Where hops split, from a gutter's left; the least room between the splits and the merges. */
const SPLIT = Math.round(GUTTER * 0.38)
const MIDDLE = 24
/** The least room from a gutter's left to its merges, for the splits. */
const SPLIT_LEAST = 64
/** The least the canvas narrows to before it scrolls. */
const NARROW = { card: 174, gutter: 140, pad: 20 }

/**
 * Cards and gutters as drawn: each column's left, and in each gutter how far from its
 * left hops split and how far from its right they merge.
 */
type Metrics = { card: number; pad: number; x: number[]; split: number[]; merge: number[] }

/**
 * Each gutter is as wide as the labels by its arrows need. Gutters narrow first, but never
 * below the room for those labels, then margins, then cards; past that the drawing is scaled.
 */
function fit(columns: number, room: number, entry: number[], lead = 0, narrow = NARROW.card): Metrics {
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
    if (over() > 0) pad = Math.max(NARROW.pad, pad - Math.ceil(over() / 2))
    if (over() > 0) card = Math.max(narrow, card - Math.ceil(over() / columns))
  }
  const x = [Math.max(pad, lead)]
  for (const g of gutters) x.push(x[x.length - 1] + card + g)
  // The merges keep the labels' room; the splits take what is left.
  const merges = gutters.map((g, i) => Math.min(merge[i], g - SPLIT_LEAST))
  return { card, pad, x, merge: merges, split: gutters.map((g, i) => Math.min(SPLIT, (g - merges[i]) / 2)) }
}

/** The least width that shows these names whole beside a flag: short ones on one line, long ones on two. */
export function cardRoom(names: string[]) {
  const text = (t: string) => [...t].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 13 : 7.8), 0)
  const room = names.map((name) => Math.min(text(name), Math.max(110, text(name) * 0.6, ...name.split(/[\s-]/).map((part) => text(part) + 8))))
  return Math.min(NARROW.card, Math.max(128, Math.ceil(Math.max(0, ...room)) + 60))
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
  const lone = (o: LinkEdge) => edges.filter((e) => e.from === o.from).length === 1
  // A hop past a column or a start's only hop may merge on a track of its own, half of them toward the cards.
  // Others turn where their source splits.
  const merging = (c: number) => edges.filter((o) => cells.get(o.to)?.c === c + 1 && (cells.get(o.from)?.c ?? c + 1) <= (fromStart(o) && lone(o) ? c : c - 1)).length
  for (const e of edges) {
    const s = cells.get(e.from), t = cells.get(e.to)
    if (!s || !t || t.c !== s.c + 1) continue
    const arrows = edges.filter((o) => o.to === e.to && (cells.get(o.from)?.c ?? t.c) < t.c).length
    room[s.c] = Math.max(room[s.c] ?? 0,
      width(e) + BY_ARROW + 26 + 8 * Math.max(0, arrows - 1) + TRACK * Math.ceil(merging(s.c) / 2))
  }
  return room
}

export function latencyText(e: Pick<LinkEdge, "latency">) {
  return e.latency === null ? "—" : e.latency === 0 ? "<1 ms" : `${e.latency} ms`
}

export function validTcpPort(port: number) {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function awaitingMeasurer(e: Pick<LinkEdge, "probe" | "ping" | "state" | "last">, online: boolean | undefined) {
  return online === false && (e.probe !== null || !!e.ping) && e.state === "unknown" && e.last === null
}

export type MeasuringNode = { id?: number; name: string; online?: boolean }

export function usesAlternateMeasurer(e: LinkEdge) {
  return !e.ping && e.from !== `n:${e.measurer}`
}
/** A start hop read from another node's measurement, such as one in the entry's data centre. */
export function measuredForEntry(e: LinkEdge) {
  return !!e.ping && e.to !== `n:${e.measurer}`
}

/** Link probes and latency monitors use the same minimum window (see watch::status). */
export function sampling(e: LinkEdge, graph: { interval: number; window: number }) {
  const interval = e.ping?.interval ?? graph.interval
  const seconds = Math.max(graph.window, interval * 5)
  return { interval, count: Math.floor(seconds / interval), window: seconds % 60 ? `${seconds} 秒` : `${seconds / 60} 分钟` }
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

export type Cell = { c: number; r: number }

/** Where a grid cell's card sits, before the canvas centres the drawing. */
export function cellAt({ c, r }: Cell): [number, number] {
  return [PAD + c * COL, PAD + r * SAVED_ROW]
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
  const rows = bands(placedKeys.map((k) => at(k)[1]), SAVED_ROW)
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
  // Ahead of the tallest column, cards sit amid the ones they lead to, as close as their order
  // allows, so a relay with many exits is in their middle rather than at the top.
  const heights = columns.map((column) => column?.length ?? 0)
  const tallest = heights.indexOf(Math.max(...heights))
  if (tallest > 0) columns[tallest].forEach((key, i) => row.set(key, i))
  for (let c = tallest - 1; c >= 0; c--) {
    const blocks: { keys: string[]; sum: number }[] = []
    let i = 0
    for (const key of columns[c] ?? []) {
      const ahead = links.filter((e) => e.from === key).map((e) => row.get(e.to)!).sort((a, b) => a - b)
      blocks.push({ keys: [key], sum: (ahead[(ahead.length - 1) >> 1] ?? row.get(key)!) - i++ })
      // Cards wanting the same rows share them out about their middle.
      for (let last = blocks.at(-1)!, prev = blocks.at(-2); prev && prev.sum / prev.keys.length >= last.sum / last.keys.length; last = prev, prev = blocks.at(-2)) {
        prev.keys.push(...last.keys)
        prev.sum += last.sum
        blocks.pop()
      }
    }
    i = 0
    for (const { keys, sum } of blocks) for (const key of keys) row.set(key, Math.round(sum / keys.length) + i++)
  }
  const above = Math.min(0, ...row.values())
  if (above) for (const [key, r] of row) row.set(key, r - above)
  // The rest are placed column by column, level with the source nearest their middle where the order allows.
  for (const column of columns.slice(tallest > 0 ? tallest + 1 : 0)) {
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
  const starts = edges.filter((e) => e.ping)
  const led = new Set(starts.map((e) => e.to))
  const hops = edges.filter((e) => !e.ping)
  // A selected relay also starts routes, even when upstream rules reach the
  // same ports. Keep local port handoffs inside their existing route.
  const incoming = new Set(hops.filter((e) => !led.has(e.to) || e.from === e.to).map(next))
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
  for (const edge of hops) if (!incoming.has(edge)) walk(edge)
  // A closed loop has no entry. Show it once so its failure is visible.
  for (const edge of hops) if (!covered.has(edge)) walk(edge)
  // A start reaches its entry, then goes on along every route from there,
  // which it replaces in the list.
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
  const group = bundles(edges).find((items) => items.some((e) => e.key === key)) ?? []
  // Keep the chosen port first in the details.
  const index = group.findIndex((e) => e.key === key)
  if (index > 0) group.unshift(...group.splice(index, 1))
  return group
}

export const RANK: Record<LinkState, number> = { ok: 0, unknown: 1, high: 2, down: 3 }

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

export function hopState(e: LinkEdge): LinkState {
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
  return { text: ms === 0 && path.length ? `<${path.length} ms` : `≈ ${ms} ms`, state: states.includes("high") ? "high" : "ok", ms }
}

/** `own` is the hop's stretch past the last one shared with its source's other hops. */
type LinkRoute = { d: string; own: string; label: [number, number] }
type Point = [number, number]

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
 * to the left take lanes under every card. Many hops into one card join a trunk before one
 * arrow. A label sits on a stretch of line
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
  const merged = new Set<string>()
  // Every hop into a card's left side has an arrow of its own, short of MERGE, and the arrows share the edge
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
    // Many arrows crowd the edge and their steps tangle: the hops join one trunk and one arrow.
    if (n >= MERGE) {
      merged.add(to)
      for (const e of coming) { enter.set(e.key, 0); step.delete(e.key) }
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

  // Into a trunk, a hop past a column comes straight on its channel. Hops from the column before
  // take rows a label apart, above the middle from above and below from below, the nearest source
  // innermost so they do not cross, moved out past any channel or level line.
  const trunked = (l: (typeof lines)[number]) => merged.has(l.e.to) && l.kind === "skip"
  for (const to of merged) {
    const t = cells.get(to)!
    const mine = lines.filter((l) => l.e.to === to)
    const flat = mine.some((l) => l.kind === "straight")
    const taken = mine.flatMap((l) => l.kind === "skip" ? [channelY.get(l.e.key)! - middle(to)] : l.kind === "straight" ? [0] : [])
    for (const side of [-1, 1]) {
      const here = mine.filter((l) => l.kind === "bend" && Math.sign(l.s.r - t.r) === side)
        .sort((a, b) => side * (a.s.r - b.s.r) || a.e.key.localeCompare(b.e.key))
      let at = flat ? 0 : -LABEL_ROW / 2
      for (const l of here) {
        at += LABEL_ROW
        while (taken.some((o) => Math.abs(side * at - o) < LABEL_ROW)) at += 4
        taken.push(side * at)
        row.set(l.e.key, side * at)
      }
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
  const into = (l: (typeof lines)[number]) => (fromStart(l.e) && !fanOut(l) ? `i:${l.e.to}:${rowY(l.e)}` : `o:${l.e.from}`)
  const turns = new Map<string, string[]>()
  for (const l of lines) {
    const ys = [middle(l.e.from), endY(l.e)]
    if (l.kind === "bend") turns.set(l.e.key, [run(l.s.c, into(l), ys[0], rowY(l.e))])
    if (l.kind === "side") turns.set(l.e.key, [run(l.s.c, `s:${l.e.key}`, ys[0], ys[1])])
    if (l.kind === "skip") {
      const y = channelY.get(l.e.key)!
      const split = run(l.s.c, `o:${l.e.from}`, ys[0], y)
      turns.set(l.e.key, trunked(l) ? [split] : [split, run(l.t.c - 1, `i:${l.e.to}:${rowY(l.e)}`, y, rowY(l.e))])
    }
  }
  // Merges sit toward the target and splits toward the source, leaving their labels room.
  const trackX = new Map<string, number>()
  for (const gutter of new Set([...runs.values()].map((r) => r.gutter))) {
    for (const merge of [true, false]) {
      const here = [...runs].filter(([id, r]) => r.gutter === gutter && id.includes("|i:") === merge).map(([id, r]) => ({ id, ...r }))
      const base = merge ? left(gutter + 1) - m.merge[gutter] : right(gutter) + (m.split[gutter] ?? SPLIT)
      const tracks = stack(here)
      // Splits of many cards draw closer together rather than reach the cards beside them.
      const aside = Math.max(1, ...tracks.map((r) => Math.abs(offset(r.index))))
      const apart = merge ? TRACK : Math.min(TRACK, (base - right(gutter) - 8) / aside)
      for (const r of tracks) trackX.set(r.id, base + offset(r.index) * apart)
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
    // A trunk runs where the steps to the arrows would; a hop from the column before comes in on its row.
    const trunk = bx - BY_ARROW - 16
    if (trunked(l)) {
      // Along its channel to the trunk, the label by the trunk.
      const y = channelY.get(e.key)!
      const first = trackX.get(turns.get(e.key)![0])!
      drafts.push({ e, ...draw([[ax, ay], [first, ay], [first, y], [trunk, y], [trunk, by], [bx, by]]), options: [
        ...level(first + 10, trunk, y, true, 10), ...along([first, y], [trunk, y], 0),
      ] })
    } else if (l.kind === "straight") {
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
  const ownStretch = (i: number) => {
    const { e, points } = drafts[i]
    let from = 0, start = points[0]
    segments[i].forEach(([a, b], at) => {
      const axis = a[1] === b[1] ? 0 : 1, dir = Math.sign(b[axis] - a[axis])
      for (const [j, list] of segments.entries()) if (j !== i && drafts[j].e.from === e.from) for (const [c, d] of list) {
        if (c[1 - axis] !== a[1 - axis] || d[1 - axis] !== a[1 - axis]) continue
        const low = Math.max(Math.min(a[axis] * dir, b[axis] * dir), Math.min(c[axis] * dir, d[axis] * dir))
        const high = Math.min(Math.max(a[axis] * dir, b[axis] * dir), Math.max(c[axis] * dir, d[axis] * dir))
        if (high <= low) continue
        const reached: Point = axis ? [a[0], high * dir] : [high * dir, a[1]]
        if (at > from || (reached[axis] - start[axis]) * dir > 0) { from = at; start = reached }
      }
    })
    // Leaving at a turn, it begins past the rounded corner.
    const [, end] = segments[i][from]
    const next = segments[i].slice(from + 1).find(([a, b]) => a[0] !== b[0] || a[1] !== b[1])
    if (start[0] === end[0] && start[1] === end[1] && next) {
      const past = next.map((p) => [...p] as Point)
      const axis = past[0][1] === past[1][1] ? 0 : 1, length = past[1][axis] - past[0][axis]
      start = past[0]
      start[axis] += Math.sign(length) * Math.min(10, Math.abs(length) / 2)
      from = segments[i].indexOf(next)
    }
    return [start, ...points.slice(from + 1)]
  }
  const uprights = segments.map((list) => list.filter(([a, b]) => a[0] === b[0]))
  const paths: ({ e: LinkEdge; points: Point[] } & LinkRoute)[] = drafts.map(({ e, points }, i) => {
    const hops = segments[i].filter(([a, b]) => a[1] === b[1]).flatMap(([a, b]) => uprights.flatMap((list, j) => j === i ? [] : list
      .filter(([c, d]) => c[0] > Math.min(a[0], b[0]) + 14 && c[0] < Math.max(a[0], b[0]) - 14
        && Math.min(c[1], d[1]) < a[1] - 2 && Math.max(c[1], d[1]) > a[1] + 2)
      .map(([c]): Point => [c[0], a[1]])))
    return { e, points, d: polyline(points, 10, hops), own: polyline(ownStretch(i), 10, hops), label: label.get(e.key)! }
  })
  return { paths, right: reach, bottom: cardsBottom + LANE * lanes }
}


/** The lines to draw, each the worst of the hops it stands for, and the grid sized to the room. */
export function measure(edges: LinkEdge[], placed: Map<string, Cell>, room: number, editing: boolean, preferred?: ReadonlySet<string>, narrow?: number) {
  const columns = Math.max(1, ...[...placed.values()].map((cell) => cell.c + 1)) + (editing ? 1 : 0)
  const rows = Math.max(1, ...[...placed.values()].map((cell) => cell.r + 1)) + (editing ? 1 : 0)
  // Viewing, parallel hops share a line; editing keeps each one to pick.
  const groups = editing ? edges.map((e) => [e]) : bundles(edges)
  // A bundled line opens the port it displays. Default to the worst hop.
  const drawn = groups.map((group) => group.find((e) => preferred?.has(e.key)) ?? lead(group))
  const members = new Map(drawn.map((e, i) => [e.key, groups[i]]))
  const labelSize = (e: LinkEdge) => labelWidth(e, members.get(e.key)!)
  // Narrowed to the room, and past that drawn smaller, down to a readable size; then it scrolls.
  const m = fit(columns, room, entryRoom(drawn, placed, labelSize), leadRoom(drawn, placed), narrow)
  return { columns, rows, groups, drawn, members, labelSize, m }
}

/** What a line's label shows: its result, a partial loss, how many hops share it, a warning. */
export function labelParts(e: LinkEdge, group: LinkEdge[]) {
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

/** About how wide a label is drawn: 12px with tabular figures, wider for Chinese characters. */
function labelWidth(e: LinkEdge, group: LinkEdge[]) {
  const { result, loss, count, notice, borrowed } = labelParts(e, group)
  const text = (t: string) => [...t].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 12 : 7.3), 0)
  return 18 + text(result) + (loss !== null ? 4 + text(`${loss}%`) : 0) + (count > 1 ? 4 + text(`×${count}`) : 0)
    + (notice ? 16 : 0) + (borrowed ? 22 : 0)
}
