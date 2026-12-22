// The link topology as drawn. The same file serves the panel and the default
// theme (web-theme/src/components/LinkCanvas.tsx); keep the two copies equal.
// Each passes in how it draws a flag. Where things go is in linkLayout.ts.

import { ArrowDown, ChevronRight, Globe, Maximize2, Minimize2, Radio, Server, TriangleAlert } from "lucide-react"
import { Fragment, useEffect, useId, useRef, useState } from "react"

import {
  CARD_H, cardRoom, cellAt, chains, edgeNotices, gridCells, handshake, hopState, labelParts, latencyText, measure,
  measuredForEntry, measurementName, RANK, region, routeLines, ROW, sampling, through, totalOf, usesAlternateMeasurer,
  validTcpPort, type Cell, type LinkEdge, type LinkNode, type LinkState, type MeasuringNode,
} from "./linkLayout"

export const TONE: Record<LinkState, string> = {
  ok: "text-emerald-600 dark:text-emerald-400",
  high: "text-amber-600 dark:text-amber-400",
  down: "text-red-600 dark:text-red-400",
  unknown: "text-muted-foreground",
}
const STROKE: Record<LinkState, string> = {
  ok: "var(--muted-foreground)", high: "#d97706", down: "#ef4444", unknown: "color-mix(in srgb, var(--muted-foreground) 78%, transparent)",
}
const FIGURE: Record<LinkState, string> = {
  ok: "var(--foreground)", high: "light-dark(#a16207, #fbbf24)", down: "light-dark(#b91c1c, #f87171)", unknown: "var(--muted-foreground)",
}
// Cards look by what they are, not by a part guessed from the hops around them.
const KINDS: Record<LinkNode["kind"], { text: string; icon: typeof Server }> = {
  origin: { text: "起点", icon: Radio },
  node: { text: "", icon: Server },
  external: { text: "外部", icon: Globe },
  target: { text: "地址", icon: Globe },
}
// ---- canvas ----

type Drag = { pointer: number } & (
  | { kind: "move"; key: string; dx: number; dy: number; startX: number; startY: number; x: number; y: number; moved: boolean }
  | { kind: "connect"; from: string; x: number; y: number }
)

const focusClass = "focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"

type CanvasProps = {
  routes?: LinkEdge[][]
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
}

function NodeLabel({ node, flag, compact }: { node: LinkNode; flag: CanvasProps["flag"]; compact?: boolean }) {
  const { icon: Icon, text } = KINDS[node.kind]
  // The dashed card with a globe already says it is a bare address.
  const about = node.label || (node.kind === "target" ? "" : text)
  const offline = node.online === false
  return (
    <>
      {node.country && node.kind !== "origin" ? flag(node.country) : <Icon className="size-4 shrink-0 text-muted-foreground" />}
      <span className="min-w-0 flex-1">
        <span className={`text-[13px] leading-4 font-semibold [overflow-wrap:anywhere] ${compact ? "block" : about || offline ? "line-clamp-2 text-balance" : "line-clamp-3 text-balance"}`}>{node.name}</span>
        {(about || offline) && (
          <span className="block truncate text-[11px] leading-4 text-muted-foreground">
            {offline && <span className={TONE.down}>离线</span>}{offline && about && " · "}{about}
          </span>
        )}
      </span>
    </>
  )
}

const narrowScreen = "(max-width: 719px)"
const routeKey = (path: LinkEdge[]) => JSON.stringify(path.map((e) => e.key))

export function Canvas(props: CanvasProps) {
  const { nodes, edges, selected, onSelect, editing, flag, measurers = [] } = props
  const paths = props.routes ?? (editing ? [] : chains(edges))
  const [narrow, setNarrow] = useState(() => typeof matchMedia !== "undefined" && matchMedia(narrowScreen).matches)
  const [map, setMap] = useState(false)
  const [choice, setChoice] = useState("")
  useEffect(() => {
    const query = matchMedia(narrowScreen)
    const change = () => setNarrow(query.matches)
    change()
    query.addEventListener("change", change)
    return () => query.removeEventListener("change", change)
  }, [])

  const cards = new Map(nodes.map((n) => [n.key, n]))
  const names = new Map(nodes.map((n) => [n.key, n.name]))
  const related = selected ? paths.filter((path) => path.some((e) => e.key === selected || e.from === selected || e.to === selected)) : paths
  const chosen = choice ? related.find((path) => routeKey(path) === choice) : undefined
  const current = chosen ?? related[0]
  const mobile = narrow && !editing && paths.length > 0
  const overview = map || !current
  const vertical = mobile && !overview
  const ports = (path: LinkEdge[]) => path.filter((e) => !e.ping).map((e) => e.listen ? `${e.listen} → ${e.port}` : e.port).join(" / ")
  const title = (path: LinkEdge[], omitOrigin = false) => {
    const keys = [path[0].from, ...path.map((e) => e.to)]
    if (omitOrigin && selected === keys[0] && cards.get(selected)?.kind === "origin") keys.shift()
    return keys.map((key) => names.get(key) ?? key).join(" → ")
  }
  const summary = (path: LinkEdge[]) => {
    const { text, state } = routeText(path)
    return <span className="shrink-0 font-medium tabular-nums" style={{ color: FIGURE[state] }}>{text}</span>
  }
  const node = (key: string) => {
    const n = cards.get(key)
    return n && (
      <button type="button" aria-label={n.name} aria-pressed={selected === key} onClick={() => { if (current) setChoice(routeKey(current)); onSelect?.(key) }}
        className={`flex w-full items-center gap-3 border bg-card px-4 py-3 text-left aria-pressed:border-foreground ${n.kind === "origin" ? "rounded-full" : "rounded-xl"}`}>
        <NodeLabel node={n} flag={flag} compact />
      </button>
    )
  }
  return (
    <div className="min-w-0 space-y-3">
      {mobile && (
        <div className="flex items-center justify-between gap-2 text-sm">
          {!overview && paths.length > 1 ? (
            <select aria-label="选择线路" className="h-9 min-w-0 flex-1 truncate rounded-lg border bg-card px-2" value={routeKey(current ?? paths[0])}
              onChange={(event) => { setChoice(event.target.value); onSelect?.(null) }}>
              {paths.map((path, i) => <option key={routeKey(path)} value={routeKey(path)}>{i + 1}. {title(path)}{ports(path) && ` · ${ports(path)}`}</option>)}
            </select>
          ) : <span>{overview ? "完整拓扑" : "线路概览"}</span>}
          <button type="button" className="shrink-0 rounded-lg border bg-card px-3 py-2"
            onClick={() => { setMap(!overview); if (!current) onSelect?.(null) }}>{overview ? "按线路查看" : "完整拓扑"}</button>
        </div>
      )}
      {vertical ? (
        <div role="region" aria-label="链路拓扑" className="rounded-xl border bg-card p-4 text-sm">
          {node(current[0].from)}
          {current.map((e) => {
            const { result, loss, notice, borrowed } = labelParts(e, [e])
            const source = measurers.find((n) => n.id === e.measurer) ?? nodes.find((n) => n.id === e.measurer)
            return (
              <div key={e.key}>
                <button type="button" aria-label={hopSummary(e, names, source)} aria-pressed={selected === e.key}
                  onClick={() => { setChoice(routeKey(current)); onSelect?.(e.key) }}
                  className="my-1 grid min-h-11 w-full grid-cols-[1fr_auto_1fr] items-center gap-2 rounded-lg text-xs aria-pressed:bg-muted">
                  <span className="text-right text-muted-foreground">{e.ping ? "延迟监控" : e.auto ? "realm 转发" : "手动测量"}</span>
                  <ArrowDown className="size-4 text-muted-foreground" />
                  <span className="flex flex-wrap items-center gap-x-2 text-left tabular-nums">
                    <b className="font-semibold" style={{ color: FIGURE[hopState(e)] }}>{result}</b>
                    {loss !== null && <span className={TONE.high}>{loss}%</span>}
                    {borrowed && <span>代测</span>}
                    {notice && <TriangleAlert className={`size-4 ${TONE.high}`} />}
                  </span>
                </button>
                {node(e.to)}
              </div>
            )
          })}
          <div className="mt-4 flex justify-between"><span className="text-muted-foreground">共 {current.length} 跳</span>{summary(current)}</div>
        </div>
      ) : (
        <>
          <Topology {...props} routes={paths} active={selected ? chosen : undefined}
            onSelect={onSelect && ((key) => { setChoice(""); onSelect(key) })} />
          {selected && cards.has(selected) && related.length > 0 && (
            <section aria-label="关联线路" className="max-h-80 overflow-auto rounded-xl border bg-card p-2 text-sm">
              {related.map((path) => {
                const open = chosen === path
                const borrowed = path.some((e) => measuredForEntry(e) || usesAlternateMeasurer(e))
                const portText = ports(path)
                return (
                  <button key={routeKey(path)} type="button" aria-pressed={open} title={portText ? `端口 ${portText}` : undefined}
                    onClick={() => setChoice(open ? "" : routeKey(path))}
                    className="grid w-full grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 rounded-lg px-2 py-2.5 text-left hover:bg-muted aria-pressed:bg-muted sm:grid-cols-[1fr_4rem_7rem]">
                    <span className="wrap-anywhere">{title(path, true)}
                      {borrowed && <span className="ml-2 text-xs text-muted-foreground">代测</span>}
                    </span>
                    <span className="hidden text-right text-xs text-muted-foreground sm:block">{path.length} 跳</span>
                    <span className="text-right">{summary(path)}</span>
                    {open && portText && <span className="col-span-full text-xs text-muted-foreground tabular-nums">端口 {portText}</span>}
                  </button>
                )
              })}
            </section>
          )}
        </>
      )}
    </div>
  )
}

function Topology({ nodes, edges, positions, flag, measurers = [], showAddress = false, editing = false, selected = null, onSelect, onMove, onConnect, routes = [], active }: CanvasProps & { active?: LinkEdge[] }) {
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
  useEffect(() => {
    const el = frame.current
    const chosen = el?.querySelector('[aria-pressed="true"]')
    if (!selected || editing || !el || !chosen) return
    const box = chosen.getBoundingClientRect()
    const viewport = el.getBoundingClientRect()
    if (box.left < viewport.left || box.right > viewport.right) {
      el.scrollLeft += box.left - viewport.left + (box.width - viewport.width) / 2
    }
  }, [selected, editing])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const moved = useRef(false)
  const placed = gridCells(nodes.map((n) => n.key), positions, edges)
  const preferred = active ? new Set(active.map((e) => e.key)) : selected ? new Set([selected]) : undefined
  const { columns, rows, groups, drawn, members, labelSize, m } = measure(edges, placed, room[0], editing, preferred, cardRoom(nodes.map((n) => n.name)))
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
  const scale = room[0] > 0 ? Math.min(1, Math.max(0.9, room[0] / contentWidth)) : 1
  // Whole pixels, the width never over the room: a fraction too wide would show a scrollbar,
  // which narrows the room and changes the scale, and the frame would keep resizing. The frame
  // grows to the height and never scrolls up and down.
  const width = Math.max(Math.floor(contentWidth * scale), room[0])
  const height = Math.max(Math.ceil(contentHeight * scale), full ? room[1] : editing ? 360 : 220)
  const shift: [number, number] = [Math.round((width - contentWidth * scale) / 2), Math.round((height - contentHeight * scale) / 2)]
  // Outside editing, keep the chains under the pointer, else the selected ones, in the foreground.
  const focus = editing ? null : hover ?? selected
  const focused = focus ? groups.find((group) => group.some((e) => e.key === focus)) ?? [{ key: focus }] : []
  const lit = active && !hover ? new Set(active.flatMap((e) => [e.key, e.from, e.to]))
    : focus ? new Set(focused.flatMap(({ key }) => [...through(routes, edges, key).keys])) : null
  const dim = (key: string) => lit !== null && !(members.get(key) ?? [{ key }]).some((e) => lit.has(e.key))
  const picked = (key: string) => (members.get(key) ?? []).some((e) => e.key === selected)
  const strokeOf = (e: LinkEdge, state: LinkState) =>
    (state === "ok" || state === "unknown") && lit && !dim(e.key) ? "var(--foreground)" : STROKE[state]
  const strokes = [...Object.values(STROKE), "var(--foreground)"]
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
  const hovering = (key: string) => ({
    onPointerEnter: (e: React.PointerEvent) => { if (e.pointerType === "mouse") setHover(key) },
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
    <div className="flex w-full min-w-0 max-w-full flex-col-reverse rounded-xl border bg-card">
      {edges.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 text-xs text-muted-foreground">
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
        className={`isolate min-w-0 max-w-full overscroll-x-contain ${full ? "overflow-auto [scrollbar-gutter:stable]" : "overflow-x-auto overflow-y-hidden rounded-xl"} bg-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground`}
      >
        {full && (
          <button type="button" onClick={() => document.exitFullscreen().catch(() => {})}
            className={`fixed top-3 right-3 z-30 inline-flex items-center gap-1 rounded-md border bg-card px-2.5 py-1.5 text-xs text-foreground hover:bg-muted ${focusClass}`}>
            <Minimize2 aria-hidden="true" className="size-3.5" /> 退出全屏
          </button>
        )}
        <div
          className="relative min-w-full select-none"
          style={{ width, height }}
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
          <svg aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-visible" width={contentWidth} height={contentHeight}>
            <defs>
              {strokes.map((color, i) => (
                <marker key={color} id={`${marker}-a${i}`} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={6} markerHeight={6} orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill={color} />
                </marker>
              ))}
            </defs>
            {free.map(({ c, r }) => {
              const [x, y] = place({ c, r })
              const aimed = target?.c === c && target.r === r
              return <rect key={`${c}:${r}`} x={x + 0.5} y={y + 0.5} width={m.card - 1} height={CARD_H - 1} rx={12}
                fill={aimed ? "var(--muted)" : "none"} stroke={aimed ? "var(--foreground)" : "var(--border)"} strokeDasharray="4 5" opacity={aimed ? 1 : 0.6} />
            })}
            {drag?.kind === "move" && target && (() => {
              const [x, y] = place(target)
              return <rect x={x + 0.5} y={y + 0.5} width={m.card - 1} height={CARD_H - 1} rx={12} fill="var(--muted)" stroke="var(--foreground)" strokeDasharray="4 5" />
            })()}
            {painted.map(({ e, d, own }) => {
              const state = hopState(e)
              const alarm = state === "down" || state === "high"
              const color = strokeOf(e, state)
              // A stretch shared with its source's other hops is not at fault for one of them.
              const part = alarm && !picked(e.key) && own !== d
              return (
                <g key={e.key} opacity={dim(e.key) ? 0.28 : 1}>
                  {part && <path d={d} fill="none" stroke={strokeOf(e, "ok")} strokeWidth={1.5} strokeLinejoin="round" strokeDasharray={e.auto ? undefined : e.ping ? "2 4" : "5 4"} />}
                  <path d={part ? own : d} fill="none" stroke={color} strokeLinejoin="round"
                    opacity={alarm || picked(e.key) ? 1 : 0.95}
                    markerEnd={arrow(color)}
                    strokeWidth={picked(e.key) ? 2.6 : alarm ? 2.2 : 1.5} strokeDasharray={e.auto ? undefined : e.ping ? "2 4" : "5 4"} />
                </g>
              )
            })}
            {drag?.kind === "connect" && (() => {
              const [x, y] = at(drag.from)
              return <path d={`M${x + m.card},${y + CARD_H / 2} L${drag.x},${drag.y}`} stroke="var(--foreground)" strokeDasharray="4 4" />
            })()}
          </svg>
          {nodes.map((n) => {
            // A dragged card follows the pointer; its cell shows where it lands.
            const held = drag?.kind === "move" && drag.key === n.key && target !== null
            const [x, y] = held ? [drag.x - drag.dx, drag.y - drag.dy] : at(n.key)
            const into = edges.filter((e) => e.to === n.key).map(hopState)
            const picked = selected === n.key
            const border = picked || (active && !hover && !dim(n.key)) ? "border-foreground ring-1 ring-foreground"
              : into.includes("down") ? "border-red-500" : into.includes("high") ? "border-amber-500" : "border-border"
            const Tag = onSelect ? "button" : "div"
            const movable = editing && onMove
            return (
              <div key={n.key} data-card={n.key} className={`absolute focus-within:z-20 ${held ? "z-20 opacity-90 drop-shadow-2xl" : ""}`} style={{ left: x, top: y, width: m.card, height: CARD_H }}
                {...hovering(n.key)}>
                <Tag
                  type={onSelect ? "button" : undefined}
                  aria-label={onSelect ? n.name : undefined}
                  aria-pressed={onSelect ? picked : undefined}
                  title={editing ? n.name : undefined}
                  className={`relative flex size-full items-center gap-2 border bg-card px-3 text-left text-foreground transition-opacity ${border} ${n.kind === "origin" ? "rounded-full" : "rounded-xl"} ${dim(n.key) ? "opacity-40" : ""} ${n.kind === "target" ? "border-dashed" : ""} ${movable ? "touch-none cursor-grab active:cursor-grabbing" : onSelect ? "cursor-pointer" : ""} ${focusClass}`}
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
                  <NodeLabel node={n} flag={flag} />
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
                    <span className="size-3 rounded-full border border-background bg-foreground" />
                  </span>
                )}
              </div>
            )
          })}
          {paths.map(({ e, label: [x, y] }) => {
            const state = hopState(e)
            const { result, loss, count, notice, borrowed } = labelParts(e, members.get(e.key)!)
            const Tag = onSelect ? "button" : "span"
            return (
              <Tag
                key={members.get(e.key)![0].key}
                type={onSelect ? "button" : undefined}
                aria-label={onSelect ? members.get(e.key)!.map((m) => hopSummary(m, names, sources.get(m.measurer))).join("；") : undefined}
                aria-pressed={onSelect ? picked(e.key) : undefined}
                onClick={onSelect ? () => onSelect(e.key) : undefined}
                {...hovering(e.key)}
                style={{
                  left: x, top: y, color: FIGURE[state],
                  borderColor: picked(e.key) ? "currentColor" : "transparent",
                }}
                className={`group absolute z-10 inline-flex h-5 -translate-x-1/2 -translate-y-1/2 items-center rounded-full border bg-card px-1.5 text-xs font-semibold whitespace-nowrap tabular-nums ${focusClass}`}
              >
                {/* Faded inside its own background, which keeps the line from showing through. */}
                <span className={`inline-flex items-center gap-1 ${dim(e.key) ? "opacity-40 group-hover:opacity-100 group-focus-visible:opacity-100" : ""}`}>
                <span>{result}</span>
                {loss !== null && <span className={state === "down" ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-400"}>{loss}%</span>}
                {count > 1 && <span className="font-normal text-muted-foreground">×{count}</span>}
                {borrowed && <span title="由其他节点代测" className="rounded-sm bg-muted px-0.5 text-[10px] font-normal leading-3.5 text-muted-foreground">代</span>}
                {notice && <TriangleAlert aria-hidden="true" className="size-3 shrink-0 text-amber-700 dark:text-amber-400" />}
                </span>
              </Tag>
            )
          })}
          {hover && !editing && !drag && (() => {
            const edge = paths.find((p) => p.e.key === hover)
            const node = nodes.find((n) => n.key === hover)
            const [ax, ay] = edge ? edge.label : node ? [at(node.key)[0] + m.card + 10, at(node.key)[1]] : [0, 0]
            const below = ay * scale + shift[1] < height / 2
            return (edge || node) && (
              <div role="tooltip" className="pointer-events-none absolute z-30 w-max max-w-md rounded-lg border bg-card px-3 py-2 text-xs leading-6 text-foreground shadow-2xl"
                style={{ left: Math.max((8 - shift[0]) / scale, Math.min(ax - (edge ? 40 : 0), (width - shift[0]) / scale - 456)), ...(below ? { top: ay + (edge ? 14 : 0) } : { bottom: contentHeight - ay + 14 }) }}>
                {edge ? members.get(edge.e.key)!.map((m, i) => (
                  <div key={m.key} className={i ? "mt-1.5 border-t pt-1.5" : ""}>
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
      {titled && <p className="font-medium text-foreground">{names.get(e.from) ?? e.from} → {names.get(e.to) ?? e.to}</p>}
      <p className="text-muted-foreground">{hopKind(e, source)}{e.auto && e.name ? ` · 规则「${e.name}」` : ""}</p>
      <p>{hopResult(e, source)}</p>
      {edgeNotices(e).map((notice) => <p key={notice} className="text-amber-700 dark:text-amber-400">{notice}</p>)}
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
      <p className="font-medium text-foreground">{n.name}</p>
      <p className="text-muted-foreground">{about}{showAddress && n.address ? ` · ${n.address}` : ""}</p>
      {own.slice(0, 8).map((path) => {
        const { text, state } = routeText(path)
        return (
          <p key={path.map((e) => e.key).join()} className="flex justify-between gap-4">
            <span className="truncate">→ {path.map((e) => names.get(e.to) ?? e.to).join(" → ")}</span>
            <span className="shrink-0 tabular-nums" style={{ color: FIGURE[state] }}>{text}</span>
          </p>
        )
      })}
      {own.length > 8 && <p className="text-muted-foreground">另有 {own.length - 8} 条线路</p>}
    </>
  )
}

// ---- figures around the canvas ----

/** Keep parallel ports comparable without opening a stack of detail cards. */
export function HopList({ edges, children }: { edges: LinkEdge[]; children: (edge: LinkEdge) => React.ReactNode }) {
  const [expanded, setExpanded] = useState<string | null>(null)
  if (edges.length === 1) return children(edges[0])
  const labels = { ok: "正常", high: "偏高", down: "异常", unknown: "待确认" }
  const listen = edges.some((edge) => edge.listen !== undefined)
  return (
    <table aria-label="端口测量" className="w-full text-right text-xs tabular-nums sm:text-sm">
      <thead className="text-muted-foreground">
        <tr className="[&>th]:pb-1 [&>th]:font-normal">
          <th className="text-left">{listen ? "监听" : "目标端口"}</th>
          {listen && <th>目标端口</th>}
          <th>延迟</th><th>失败率</th><th>状态</th>
        </tr>
      </thead>
      <tbody>
        {edges.map((edge) => {
          const open = expanded === edge.key
          const state = hopState(edge)
          const delegated = usesAlternateMeasurer(edge)
          return (
            <Fragment key={edge.key}>
              <tr className={`relative hover:bg-muted focus-within:bg-muted ${open ? "bg-muted" : ""}`}>
                <td className="text-left">
                  <button type="button" aria-expanded={open} aria-label={hopKind(edge)}
                    onClick={() => setExpanded(open ? null : edge.key)}
                    className="inline-flex min-h-11 items-center gap-1 after:absolute after:inset-0">
                    <ChevronRight aria-hidden="true" className={`size-3 ${open ? "rotate-90" : ""}`} />
                    {listen ? edge.listen ?? "—" : edge.port}
                  </button>
                </td>
                {listen && <td>{edge.port}</td>}
                <td>{delegated ? "代测" : latencyText(edge)}</td>
                <td>{delegated || edge.loss === null ? "—" : `${edge.loss}%`}</td>
                <td className={TONE[state]}>{labels[state]}</td>
              </tr>
              {open && <tr><td colSpan={listen ? 5 : 4} className="py-3 text-left">{children(edge)}</td></tr>}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

export function HopMetrics({ edge, source, graph }: {
  edge: LinkEdge; source?: MeasuringNode; graph: { interval: number; window: number }
}) {
  const status = handshake(edge, source)
  const timing = sampling(edge, graph)
  return (
    <div className="space-y-3 text-sm tabular-nums">
      <dl className="grid grid-cols-[1.4fr_1fr_1fr] gap-2 pt-2 wrap-anywhere">
        <div><dt className="mb-1 text-xs text-muted-foreground">测量结果</dt><dd className={`font-medium ${TONE[status.state]}`}>{status.text}</dd></div>
        <div><dt className="mb-1 text-xs text-muted-foreground">延迟中位数</dt><dd className="font-medium">{latencyText(edge)}
          {edge.baseline != null && <span className="font-normal text-muted-foreground">（平时 {edge.baseline} ms）</span>}</dd></div>
        <div><dt className="mb-1 text-xs text-muted-foreground">握手失败率</dt><dd className="font-medium">{edge.loss === null ? "—" : `${edge.loss}%`}</dd></div>
      </dl>
      <p className="text-xs text-muted-foreground">
        每 {timing.interval} 秒测一次，取近 {timing.window}（约 {timing.count} 次）成功结果的中位数
      </p>
    </div>
  )
}

export function Stats({ edges, paths, selected, onSelect }: Pick<CanvasProps, "edges" | "selected" | "onSelect"> & { paths: LinkEdge[][] }) {
  const healthy = paths.filter((path) => totalOf(path).state === "ok").length
  const labels = { down: "异常", high: "偏高", unknown: "待确认" }
  return (
    <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm">
      <span title="各段测量均正常，地区起点可采用代测结果">
        <b className="text-lg font-semibold tabular-nums">{healthy}</b><span className="text-muted-foreground"> / {paths.length} 条链路正常</span>
      </span>
      {(["down", "high", "unknown"] as const).map((state) => {
        const matches = edges.filter((edge) => hopState(edge) === state)
        if (!matches.length) return null
        const next = (matches.findIndex((edge) => edge.key === selected) + 1) % matches.length
        return (
          <button key={state} type="button" disabled={!onSelect} title={matches.length > 1 ? "逐个定位" : "查看详情"}
            className={`rounded py-1 font-medium hover:underline ${TONE[state]}`}
            onClick={() => onSelect?.(matches[next].key)}>
            {matches.length} 段{labels[state]}
          </button>
        )
      })}
    </div>
  )
}
