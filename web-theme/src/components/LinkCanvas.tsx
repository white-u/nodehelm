// The link topology as drawn. The same file serves the panel and the default
// theme (web-theme/src/components/LinkCanvas.tsx); keep the two copies equal.
// Each passes in how it draws a flag. Where things go is in linkLayout.ts.

import { Globe, Maximize2, Minimize2, Radio, Server, TriangleAlert } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"

import {
  CARD_H, cellAt, chains, edgeNotices, gridCells, handshake, hash, hopState, labelParts, latencyText, measure,
  measuredForEntry, measurementName, RANK, region, routeLines, ROW, through, totalOf, usesAlternateMeasurer,
  validTcpPort, type Cell, type LinkEdge, type LinkNode, type LinkState, type MeasuringNode,
} from "./linkLayout"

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

// ---- canvas ----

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
