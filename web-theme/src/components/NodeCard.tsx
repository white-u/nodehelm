import { Fragment, memo, useEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from "react"
import { ArrowDown, ArrowUp, Clock3 } from "lucide-react"
import {
  siAlmalinux, siAlpinelinux, siArchlinux, siCentos, siDebian, siFedora, siLinux, siOpensuse, siRedhat,
  siRockylinux, siUbuntu, type SimpleIcon,
} from "simple-icons"

import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Meter } from "@/components/Meter"
import { latencyLevel, latencyRows, STRIP, type LatencyOverview, type LatencyRow, type Node, type PingPoint } from "@/lib/api"
import { baseOf, bytes, daysUntil, deployed, FOREVER, osName, pair, percent, rate, sinceSeen, uptime } from "@/lib/format"
import { cn } from "@/lib/utils"

// Emitted as files and fetched on first use, so a page carries only the flags its
// nodes are in rather than all 265. vite.config.ts keeps them from being inlined
// into the bundle as data URLs. The simplified set, because this theme is
// embedded in the hub binary: flag-icons' detailed emblems total 1.95 MiB against
// 174 KiB here, a difference invisible at 18 by 12 pixels.
export const FLAGS = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>("/node_modules/country-flag-icons/3x2/*.svg", {
      query: "?url",
      import: "default",
      eager: true,
    }),
  ).map(([path, url]) => [path.match(/([\w-]+)\.svg$/)![1], url]),
)

// Matched against the whole release name, since "Red Hat Enterprise Linux" and
// "Raspbian GNU/Linux" do not lead with one word to key on. The distributions a
// VPS ships with; the rest take the penguin. Each logo costs 1-6 KB of entry
// bundle, so the list stays at what hosts offer.
const DISTROS: [string, SimpleIcon][] = [
  ["debian", siDebian], ["raspbian", siDebian], ["ubuntu", siUbuntu], ["alpine", siAlpinelinux],
  ["centos", siCentos], ["rocky", siRockylinux], ["almalinux", siAlmalinux], ["red hat", siRedhat],
  ["fedora", siFedora], ["arch", siArchlinux], ["opensuse", siOpensuse],
]

/**
 * This period's usage as the plan meters it. The hub computes it; the switch
 * below serves only a hub from before `month_used`.
 */
export function monthUsage(node: Node): number {
  if (typeof node.month_used === "number") return node.month_used
  const { month_rx: rx, month_tx: tx } = node
  switch (node.traffic_mode) {
    case "up":
      return tx
    case "down":
      return rx
    case "max":
      return Math.max(rx, tx)
    default:
      return rx + tx
  }
}

/**
 * The dot plus how long the machine has been up, or once it is gone, how long it
 * has been absent -- the first question asked of an offline node. Both are
 * durations, so the badge keeps its shape either way.
 */
export function Status({ node }: { node: Node }) {
  const down = sinceSeen(node)
  const label = node.online
    ? `在线 ${node.metrics ? uptime(node.metrics.uptime) : ""}`
    : deployed(node)
      ? `离线 ${down >= 60 ? uptime(down) : ""}`
      : "未接入"
  return (
    // Muted once it stops reporting: the figures on the page are genuine, merely
    // no longer current.
    <Badge
      className={cn("tnum shrink-0 gap-1.5 font-normal", !node.online && "text-muted-foreground")}
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          node.online ? "bg-online" : deployed(node) ? "bg-offline" : "bg-muted-foreground/40",
        )}
      />
      {label.trim()}
    </Badge>
  )
}

/** Where the machine is: its flag, or the bare code for one the set lacks. */
export function Country({ node }: { node: Node }) {
  if (!node.country) return null
  const src = FLAGS[node.country]
  if (!src) {
    return (
      <Badge className="shrink-0 font-normal text-muted-foreground">
        {node.country}
      </Badge>
    )
  }
  return (
    <img
      src={src}
      alt={node.country}
      title={node.country}
      className="h-3 w-4.5 shrink-0 rounded-[2px] ring-1 ring-foreground/10"
    />
  )
}

/**
 * The distribution's logo in its brand colour, standing in for the name, which
 * shows on hover. Mixed toward white on the dark theme, where AlmaLinux's black
 * and CentOS's navy would otherwise vanish.
 */
function OsIcon({ os }: { os: string }) {
  const name = os.toLowerCase()
  const icon = DISTROS.find(([key]) => name.includes(key))?.[1] ?? siLinux
  return (
    <svg
      viewBox="0 0 24 24"
      role="img"
      style={{ "--brand": `#${icon.hex}` } as CSSProperties}
      className="size-3 shrink-0 fill-(--brand) dark:fill-[color-mix(in_oklab,var(--brand)_60%,white)]"
    >
      <title>{osName(os)}</title>
      <path d={icon.path} />
    </svg>
  )
}

// Traffic uses the plan's own counting rule, so the bar matches the quota the
// node is billed against.
export function trafficFoot(node: Node) {
  return node.traffic_limit > 0
    ? pair(monthUsage(node), node.traffic_limit, baseOf(node))
    : `${bytes(monthUsage(node), undefined, baseOf(node))} / ${FOREVER}`
}

// No date means nothing expires: a permanent host, or one with no renewal set. A
// blank corner asserts neither. The days are the hub's count: it renews an online
// node by its own calendar, and counting on the visitor's would show the node
// expired for hours before that. Only a hub from before `expires_in` leaves the
// count to the browser.
function Expiry({ node }: { node: Node }) {
  const days = node.expires_in !== undefined ? node.expires_in : daysUntil(node.expires_at)
  if (days === null) return <span className="text-xs text-muted-foreground" title="永不到期">{FOREVER}</span>
  const tone = days <= 7 ? "text-alert" : "text-muted-foreground"
  return (
    <span className={cn("tnum text-xs", tone)}>
      {days < 0 ? `已过期 ${-days} 天` : days === 0 ? "今天到期" : `${days} 天后到期`}
    </span>
  )
}

// Graded by `latencyLevel`, deep green to red; a bucket without results is the
// empty track.
const LEVEL = ["bg-lat-0", "bg-lat-1", "bg-lat-2", "bg-lat-3"] as const
const LEVEL_TEXT = ["", "", "text-lat-2-ink", "text-lat-3"] as const

function blockTitle(p: PingPoint | null, step: number) {
  if (!p) return "无数据"
  const at = new Date(p.ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  const ms = p.latency === null ? "超时" : `${p.latency} ms`
  return `${at} 起 ${step / 60} 分钟 · ${ms}${p.loss ? ` · 丢包 ${p.loss}%` : ""}`
}

export function lossText(loss: number) {
  if (loss === 0) return "0%"
  if (loss < 0.1) return "<0.1%"
  if (loss > 99.9 && loss < 100) return ">99.9%"
  return `${Number(loss.toFixed(1))}%`
}

function latencyText(ms: number | null | undefined) {
  if (ms === undefined) return "—"
  if (ms === null) return "超时"
  return ms >= 10000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

/**
 * The most recent 20 buckets of each chosen probe, with its newest median
 * and loss across the displayed buckets. The columns are shared across probes.
 */
function LatencyStrips({ rows, step }: { rows: LatencyRow[]; step: number }) {
  if (rows.length === 0) return null
  return (
    <div className="tnum mt-3 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-1.5 gap-y-1.5 border-t pt-3 text-[11px] text-muted-foreground">
      <span>线路</span>
      <span>{step * STRIP === 3600 ? "近 1 小时" : `近 ${step * STRIP / 60} 分钟`}</span>
      <span className="text-right">延迟</span>
      <span className="text-right">丢包率</span>
      {rows.map((row) => {
        const previous = !row.blocks.at(-1) && row.blocks.at(-2)
        return (
          <Fragment key={row.id}>
            <span className="max-w-16 truncate text-foreground" title={row.name}>{row.name}</span>
            <div className="flex h-3 gap-[2px]">
              {row.blocks.map((b, i) => (
                <span
                  key={i}
                  title={blockTitle(b, step)}
                  className={cn("min-w-0 flex-1 rounded-[2px]", b ? LEVEL[latencyLevel(b)] : "bg-muted")}
                />
              ))}
            </div>
            <span
              className={cn("flex items-center justify-end gap-0.5 font-medium", !previous && "text-foreground", row.current === null && "text-lat-3")}
              title={previous ? `当前时段暂无数据，上一时段 ${blockTitle(previous, step)}` : undefined}
            >
              {previous && <Clock3 className="size-2.5" aria-label="上一时段" />}
              {latencyText(row.current)}
            </span>
            <span
              className={cn("text-right", row.loss > 0 && LEVEL_TEXT[row.loss >= 20 ? 3 : 2])}
              title="图示时段丢包率"
            >
              {row.blocks.some(Boolean) ? lossText(row.loss) : "—"}
            </span>
          </Fragment>
        )
      })}
    </div>
  )
}

/**
 * A card that holds still while it is off screen. Every frame replaces every
 * node while a screen shows a dozen cards, and rendering all of them would cost
 * the list 204 ms per frame against 57 at 200 nodes in desktop Chromium, 847
 * against 228 with its CPU slowed fourfold. One outside the viewport, or the
 * half screen above and below it, keeps the node it last showed and catches up
 * as it nears. A jump rather than a scroll (Home, a find-in-page match) shows the
 * held data for the frame before the observer reports, and find-in-page, print
 * and a screen reader read it as it was when the card left.
 */
export function NodeCard({ node, latency, probes, onOpen }: {
  node: Node
  latency: LatencyOverview | null
  /** The operator's choice of probes, as `latencyRows` reads it. */
  probes: string
  onOpen: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(true)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const watch = new IntersectionObserver(
      // The last entry: a card that left and returned before a busy main thread
      // took the callback arrives as both, oldest first.
      (entries) => setNear(entries[entries.length - 1].isIntersecting),
      { rootMargin: "50% 0px" },
    )
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  const [shown, setShown] = useState(node)
  if (near && shown !== node) setShown(node)
  return <LiveCard ref={ref} node={shown} latency={latency} probes={probes} onOpen={onOpen} />
}

const LiveCard = memo(function LiveCard({ node, latency, probes, onOpen, ref }: {
  node: Node
  latency: LatencyOverview | null
  probes: string
  onOpen: (id: number) => void
  ref: Ref<HTMLDivElement>
}) {
  const m = node.metrics
  const rows = useMemo(() => latencyRows(latency, node.id, probes), [latency, node.id, probes])

  return (
    <Card
      ref={ref}
      onClick={() => onOpen(node.id)}
      // min-w-0: a grid item sizes to its content unless told otherwise, and the
      // OS line below does not wrap, so on a phone the card would grow past its
      // column and scroll the page sideways. The truncate inside only takes effect
      // once the card is allowed to be narrower.
      // An offline card recedes: its figures are true but no longer current.
      className={cn(
        "min-w-0 cursor-pointer gap-0 p-4 shadow-none focus-visible:ring-2 focus-visible:ring-ring lg:p-5 transition-[color,background-color,border-color,opacity] hover:border-ring",
        !node.online && deployed(node) && "opacity-75 hover:opacity-100",
      )}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(node.id))}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <Country node={node} />
            <h3 className="truncate font-semibold" title={node.name}>{node.name}</h3>
          </div>
          <p className="mt-1 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {node.os && <OsIcon os={node.os} />}
            <span className="truncate">
              {node.os
                ? [node.virt !== "none" && node.virt, node.arch].filter(Boolean).join(" · ")
                : "等待首次上报"}
            </span>
          </p>
        </div>
        {/* State right, identity left, one line each. */}
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Status node={node} />
          <Expiry node={node} />
        </div>
      </div>

      {/* One layout for both states: a disconnected node still knows its
          cores, memory, disk size and traffic totals, and showing those with
          the live figures blank beats a stretched card with one line in it. */}
      {deployed(node) ? (
        <>
          <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-4">
            {/* The core count belongs beside the word CPU: it is what the
                percentage and the load averages are both measured against. */}
            <Meter
              label={`CPU ${node.cpu_cores} 核`}
              pct={m ? m.cpu : null}
              foot={m ? m.load.map((n) => n.toFixed(2)).join(" ") : "—"}
            />
            <Meter
              label="内存"
              pct={m ? percent(m.mem_used, m.mem_total) : null}
              foot={m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}
            />
            <Meter
              label="硬盘"
              pct={m ? percent(m.disk_used, m.disk_total) : null}
              foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
            />
            <Meter
              label="流量"
              pct={node.traffic_limit > 0 ? percent(monthUsage(node), node.traffic_limit) : null}
              empty={FOREVER}
              foot={trafficFoot(node)}
            />
          </div>

          <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1 border-t pt-3 text-xs">
            <span className="tnum inline-flex items-center gap-1.5 text-sm font-semibold">
              <ArrowDown className="size-3 text-muted-foreground" />
              {m ? rate(m.net_rx) : "—"}
            </span>
            <span className="tnum inline-flex items-center gap-1.5 text-sm font-semibold">
              <ArrowUp className="size-3 text-muted-foreground" />
              {m ? rate(m.net_tx) : "—"}
            </span>
            <span className="tnum inline-flex items-center gap-1.5 text-muted-foreground">
              <ArrowDown className="size-3" />
              累计 {bytes(node.total_rx, undefined, baseOf(node))}
            </span>
            <span className="tnum inline-flex items-center gap-1.5 text-muted-foreground">
              <ArrowUp className="size-3" />
              累计 {bytes(node.total_tx, undefined, baseOf(node))}
            </span>
          </div>

          {latency && <LatencyStrips rows={rows} step={latency.step} />}
        </>
      ) : (
        /* Never connected: nothing to plot, so the card stays short rather than
           padding out to match its neighbours. */
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          还没有接入。在后台生成安装命令并执行一次。
        </p>
      )}
    </Card>
  )
})
