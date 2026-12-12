import { memo, useEffect, useMemo, useState } from "react"
import {
  Area, AreaChart, CartesianGrid, ComposedChart, Line, ResponsiveContainer,
  Tooltip, XAxis, YAxis, type DotItemDotProps,
} from "recharts"

import { ArrowDown, ArrowLeft, ArrowUp, ChevronDown } from "lucide-react"
import { Card } from "@/components/ui/card"
import { Segmented } from "@/components/ui/segmented"
import { Skeleton } from "@/components/ui/skeleton"
import { Meter } from "@/components/Meter"
import { Country, lossText, monthUsage, Status, trafficFoot } from "@/components/NodeCard"
import { Routes } from "@/components/Routes"
import { api, type Node, type PingPoint } from "@/lib/api"
import {
  axisBytes, axisTop, baseOf, bytes, cycle, deployed, despike, quarters, cpuName, FOREVER, money, osName, pair,
  percent, rate, RATE_FLOOR,
  rateAxis, tickClock, timeTicks, windows, withGaps,
} from "@/lib/format"
import { cn } from "@/lib/utils"

type Point = {
  ts: number
  cpu: number
  mem_used: number
  disk_used: number
  net_rx: number
  net_tx: number
  // The highest rate the agent measured over one report interval within the
  // bucket, never below its mean. Absent from hubs predating it.
  net_rx_max?: number
  net_tx_max?: number
}
/** Probe names by id, sent alongside the samples they label. */
type Probes = Record<string, string>
/**
 * Proportion of the whole window each probe lost, by id, absent for probes that
 * lost nothing. Sent because it cannot be derived here: every bucket's `loss` is
 * already a percentage of that bucket, so the sample counts it was divided by are
 * unavailable. Averaging them would weight a bucket holding one sample equally
 * with one holding twelve, and the window's first and last buckets are partial
 * regardless of what the probe does.
 */
type Loss = Record<string, number>

type History = { metrics: Point[]; ping: PingPoint[]; probes: Probes; loss?: Loss }

const AXIS = { stroke: "currentColor", fontSize: 11, tickLine: false, axisLine: false }

// No grow-in animation: it would spend 1.5 s drawing a line across the panel on
// every range change, on a page meant to be read at a glance, and on the latency
// chart across seven hundred points per probe.
const SERIES = { dot: false as const, strokeWidth: 1.5, isAnimationActive: false }

// A resource chart's series. A row with a gap on either side has no neighbour to
// draw a line to, so it is marked with a dot; without one, a node back for a
// single bucket after a stretch offline would not show at all.
const RESOURCE_SERIES = {
  ...SERIES,
  dot: ({ cx, cy, index, points, stroke }: DotItemDotProps) =>
    cy == null || points[index - 1]?.y != null || points[index + 1]?.y != null ? null : (
      <circle cx={cx} cy={cy} r={2} fill={stroke} />
    ),
}

// Nor does the tooltip slide. Entering a chart at its right edge, it appears
// beside the cursor first and would glide 400 ms back within the chart,
// overhanging the page by up to 140 px and flashing a horizontal scrollbar.
//
// Painted in the card's colours: recharts draws a white box, on which the dark
// palette's near-white series would measure 1.2:1. `backgroundColor` rather
// than the shorthand, so it replaces recharts' own key instead of sitting beside
// it. The entries take the text colour rather than their series' grey, the
// lighter of which fall short of 4.5:1 as text; where a chart has several
// series, `swatched` puts each line's mark beside its entry instead.
const TOOLTIP = {
  isAnimationActive: false,
  labelFormatter: (ts: unknown) => new Date(Number(ts)).toLocaleString("zh-CN"),
  contentStyle: {
    fontSize: 12,
    maxWidth: "min(80vw, 24rem)",
    backgroundColor: "var(--color-card)",
    color: "var(--color-card-foreground)",
    border: "1px solid var(--color-border)",
    borderRadius: "var(--radius)",
  },
  itemStyle: { color: "var(--color-card-foreground)" },
}

/** A short stroke in a line's shade and dash, the mark every legend and tooltip entry uses. */
function Swatch({ stroke, dash, className }: { stroke: string; dash?: string; className?: string }) {
  return (
    <svg
      width="14"
      height="6"
      fill="none"
      stroke={stroke}
      strokeDasharray={dash}
      strokeWidth="2"
      className={cn("inline-block shrink-0 align-middle", className)}
      aria-hidden
    >
      <line x1="0" y1="3" x2="14" y2="3" />
    </svg>
  )
}

/**
 * A tooltip entry led by its line's mark. recharts draws a name only when it is
 * plain text, so the mark, name and value travel together as the value.
 */
function swatched(text: string, name: unknown, stroke: unknown, dash?: string): [React.ReactNode, undefined] {
  return [
    <span key="entry" className="inline-flex items-center gap-1.5">
      <Swatch stroke={String(stroke)} dash={dash} />
      <span className="max-w-[30vw] truncate" title={String(name)}>{String(name)}</span> {text}
    </span>,
    undefined,
  ]
}

// One width for every stacked panel's value axis. Sized to their own labels --
// 40px under "100%", 68px under "172 MB" -- the four plot areas would be offset by
// 28px, placing a CPU spike and the network spike that caused it at different x.
//
// Every listed tick is drawn: the lists are spaced to fit, while recharts' own
// collision pass would nudge the top label 5 px inward, drop the tick beneath it,
// and thin the gridlines separately -- the CPU axis would lose its 30% gridline,
// and a rate axis of 1 KB/s to 100 MB/s its 10 MB/s label and two gridlines.
const VALUE_AXIS = { ...AXIS, width: 68, interval: 0 }

// The first three probes, usually the three carriers, are told apart by hue:
// blue, orange and aqua stay apart for every pair under colour blindness in both
// modes. A fourth hue cannot (any four put two within reach), so the rest are
// greys told apart by their dash. Green, yellow and red are left out: on this
// page they grade latency.
const PALETTE = [
  { stroke: "var(--color-probe-1)", dash: undefined },
  { stroke: "var(--color-probe-2)", dash: undefined },
  { stroke: "var(--color-probe-3)", dash: undefined },
  { stroke: "var(--color-chart-3)", dash: "6 3" },
  { stroke: "var(--color-chart-5)", dash: "2 3" },
]

function Panel({ title, value, children }: { title: string; value?: string; children: React.ReactNode }) {
  return (
    <Section>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h4 className="text-sm font-semibold">{title}</h4>
        {value && <span className="tnum text-xs text-muted-foreground">{value}</span>}
      </div>
      <div className="h-40 w-full text-muted-foreground sm:h-48">{children}</div>
    </Section>
  )
}

function Section({ children }: { children: React.ReactNode }) {
  return <Card className="min-w-0 gap-4 p-3 shadow-none sm:p-5">{children}</Card>
}

function Traffic({ label, down, up }: { label: string; down: string; up: string }) {
  return (
    <div className="min-w-0 px-1 first:pl-0 last:pr-0 sm:px-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="tnum mt-1 flex flex-col gap-1 text-xs font-semibold max-[380px]:text-[11px] sm:text-sm xl:flex-row xl:flex-wrap xl:gap-x-3">
        <span className="flex items-center gap-0.5"><ArrowDown aria-label="下载" className="size-3 shrink-0 text-muted-foreground" />{down}</span>
        <span className="flex items-center gap-0.5"><ArrowUp aria-label="上传" className="size-3 shrink-0 text-muted-foreground" />{up}</span>
      </dd>
    </div>
  )
}

const TABS = [
  { key: "resources", label: "资源" },
  { key: "latency", label: "网络延迟" },
  { key: "routes", label: "路由" },
] as const
type TabKey = (typeof TABS)[number]["key"]

function ViewTab({ active, onClick, children }: { active: boolean; onClick: () => void; children: string }) {
  return (
    <button
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded-lg px-3 py-2 text-sm font-medium transition-colors",
        active ? "bg-primary text-primary-foreground" : "hover:bg-muted",
      )}
    >
      {children}
    </button>
  )
}

/**
 * How many samples of a probe's own series make up seven minutes of neighbours.
 *
 * The window the filter judges against has to be a duration, not a count: the
 * hub buckets a window to the `points` asked for below, so the same day arrives
 * as one-minute buckets on a desktop and two-minute ones on a phone, and a fixed
 * count would clip a five-minute stall on the first while keeping it on the
 * second. The smallest gap between the probe's samples is its spacing, the
 * bucket or its own interval if longer; a wider one is the node being offline.
 * Odd, so the window has a middle, and bounded so a sparse probe still has
 * neighbours and a dense one does not pay for a wide sort.
 */
function despikeWindow(points: { ts: number }[]): number {
  let step = Infinity
  for (let i = 1; i < points.length; i++) step = Math.min(step, points[i].ts - points[i - 1].ts)
  return Math.min(15, Math.max(3, Math.round(420 / step) | 1))
}

function Fact({ label, value }: { label: string; value?: string | number | null }) {
  if (value === null || value === undefined || value === "") return null
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-4 py-0.5">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="tnum text-right wrap-anywhere">{value}</dd>
    </div>
  )
}

/**
 * The time axis: a real one rather than recharts' category axis, on which ticks
 * are picked by index and a stretch the agent was offline collapses to nothing.
 */
function timeAxis(rows: { ts: number }[], hours: number) {
  // Explicit, or recharts places them at 05:14 and 10:22. Any that still collide
  // are dropped by `minTickGap`.
  const ticks = rows.length ? timeTicks(rows[0].ts, rows[rows.length - 1].ts) : []
  return {
    dataKey: "ts",
    type: "number" as const,
    domain: ["dataMin", "dataMax"] as const,
    ticks,
    tickFormatter: tickClock(ticks, hours),
    minTickGap: hours > 24 ? 72 : 40,
    ...AXIS,
  }
}

export function NodeDetail({ node, onBack, historyDays, authed = false, onSessionExpired }: {
  node: Node
  onBack: () => void
  historyDays: number
  /** Signed in: the route tab is shown, its data answering signed-in callers only. */
  authed?: boolean
  onSessionExpired?: () => void
}) {
  const m = node.metrics
  const [expanded, setExpanded] = useState(() => matchMedia("(min-width: 70rem)").matches)
  const [tab, setTab] = useState<TabKey>("resources")
  // Held here rather than in the tabs, so a range survives switching away: a
  // 7-day trend and a 1-hour trace answer different questions.
  const [resourceHours, setResourceHours] = useState(6)
  const [latencyHours, setLatencyHours] = useState(6)
  const [smooth, setSmooth] = useState(false)
  const ranges = useMemo(() => windows(historyDays), [historyDays])
  const shownTab = tab === "routes" && !authed ? "resources" : tab
  const base = baseOf(node)
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <button aria-label="返回节点列表" onClick={onBack} className="rounded-lg border bg-card p-2 hover:bg-muted">
          <ArrowLeft className="size-4" />
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
          <Country node={node} />
          <h2 className="truncate text-base font-semibold tracking-tight sm:text-2xl" title={node.name}>{node.name}</h2>
        </div>
        <Status node={node} />
        <span className="ml-auto hidden text-xs text-muted-foreground sm:block">
          {[osName(node.os), node.virt !== "none" && node.virt, node.arch].filter(Boolean).join(" · ")}
        </span>
      </div>

      {node.public_remark && (
        <p className="text-sm whitespace-pre-wrap wrap-anywhere">{node.public_remark}</p>
      )}
      {authed && node.remark && (
        <p className="rounded-md bg-muted px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere">
          <span className="mr-2 text-xs text-muted-foreground">私有备注</span>{node.remark}
        </p>
      )}

      <div className="grid gap-3 min-[70rem]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] min-[70rem]:[&>div]:justify-between">
        <Section>
          {deployed(node) ? (
            <>
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4 lg:gap-6">
                <Meter
                  label={`CPU ${node.cpu_cores} 核`}
                  pct={m ? m.cpu : null}
                  foot={m ? `负载 ${m.load.map((n) => n.toFixed(2)).join(" ")}` : "—"}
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
                  label="本期流量"
                  pct={node.traffic_limit > 0 ? percent(monthUsage(node), node.traffic_limit) : null}
                  empty={FOREVER}
                  foot={trafficFoot(node)}
                />
              </div>
              <dl className="grid grid-cols-3 divide-x border-t pt-4">
                <Traffic label="实时网速" down={m ? rate(m.net_rx) : "—"} up={m ? rate(m.net_tx) : "—"} />
                <Traffic label="今日流量" down={bytes(node.day_rx, undefined, base)} up={bytes(node.day_tx, undefined, base)} />
                <Traffic label="累计流量" down={bytes(node.total_rx, undefined, base)} up={bytes(node.total_tx, undefined, base)} />
              </dl>
              {m && (
                <div className="tnum flex flex-wrap gap-x-5 gap-y-1 border-t pt-3 text-xs text-muted-foreground sm:text-sm">
                  <span>进程 <b className="text-foreground">{m.procs}</b></span>
                  <span>TCP <b className="text-foreground">{m.tcp}</b></span>
                  <span>UDP <b className="text-foreground">{m.udp}</b></span>
                </div>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">还没有接入。</p>
          )}
        </Section>
        <details
          open={expanded}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
          className="group min-w-0 self-start rounded-xl border bg-card px-4 py-3 sm:px-5 sm:py-4"
        >
          <summary className="flex cursor-pointer items-center justify-between text-sm font-semibold">
            节点配置 <ChevronDown className="size-4 text-muted-foreground group-open:rotate-180" />
          </summary>
          <dl className="mt-3 text-[13px]">
            <Fact label="系统" value={osName(node.os)} />
            <Fact label="内核" value={node.kernel} />
            <Fact label="CPU" value={node.cpu_name ? `${cpuName(node.cpu_name)} × ${node.cpu_cores}` : `${node.cpu_cores} 核`} />
            <Fact label="架构" value={[node.arch, node.virt !== "none" ? node.virt : ""].filter(Boolean).join(" · ")} />
            <Fact label="内存 / 硬盘" value={`${bytes(node.mem_total)} / ${bytes(node.disk_total)}`} />
            <Fact label="Agent" value={node.agent_version} />
            <Fact
              label="续费"
              value={node.price > 0 ? `${money(node.price, node.currency)} / ${cycle(node.billing_cycle)}` : "免费"}
            />
            <Fact label="到期" value={node.expires_at ?? FOREVER} />
          </dl>
        </details>
      </div>

      <div className="space-y-4 pt-2">
        {/* The tabs on the left, the window of the one shown on the right. */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex gap-1">
            {TABS.filter((t) => t.key !== "routes" || authed).map((t) => (
              <ViewTab key={t.key} active={shownTab === t.key} onClick={() => setTab(t.key)}>
                {t.label}
              </ViewTab>
            ))}
          </div>
          {shownTab !== "routes" && (
            <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
              {shownTab === "latency" && (
                <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={smooth}
                    onChange={(e) => setSmooth(e.target.checked)}
                    className="accent-foreground"
                  />
                  削峰
                </label>
              )}
              <Ranges
                ranges={ranges}
                hours={shownTab === "latency" ? latencyHours : resourceHours}
                onPick={shownTab === "latency" ? setLatencyHours : setResourceHours}
              />
            </div>
          )}
        </div>
        {shownTab === "resources" ? (
          <ResourceHistory
            nodeId={node.id}
            memTotal={node.mem_total}
            diskTotal={node.disk_total}
            hours={resourceHours}
          />
        ) : shownTab === "latency" ? (
          <LatencyHistory nodeId={node.id} hours={latencyHours} smooth={smooth} />
        ) : (
          <Section>
            <Routes key={node.id} nodeId={node.id} online={node.online} onSessionExpired={onSessionExpired} />
          </Section>
        )}
      </div>
    </div>
  )
}

/**
 * One half of a node's history over `hours`. Each answer is held with the
 * request it answers, so a chart never draws the old range while the new one
 * is in flight, nor an answer that lands after its request was abandoned.
 *
 * `failed` is kept apart from an empty result: the hub caps how many history
 * windows it builds at once and refuses the rest, and a refusal drawn as an
 * empty window would misdirect the reader.
 */
function useHistory(nodeId: number, hours: number, series: "metrics" | "ping") {
  const [attempt, setAttempt] = useState(0)
  const query = `${nodeId}/${hours}/${attempt}`
  const [answer, setAnswer] = useState<{ query: string; data: History; failed: string } | null>(null)
  useEffect(() => {
    let active = true
    // What this screen can resolve, in device pixels, which is the unit the line
    // is drawn in. The hub only thins further, so an approximate figure suffices.
    const points = Math.round(globalThis.innerWidth * (globalThis.devicePixelRatio || 1))
    api<History>(`/nodes/${nodeId}/metrics?hours=${hours}&points=${points}&series=${series}`)
      .then((next) => { if (active) setAnswer({ query, data: next, failed: "" }) })
      .catch((e: Error) => {
        if (active) setAnswer({ query, data: { metrics: [], ping: [], probes: {} }, failed: e.message })
      })
    return () => { active = false }
  }, [query, nodeId, hours, series])
  const data = answer?.query === query ? answer.data : null
  const failed = answer?.query === query ? answer.failed : ""
  return { query, data, failed, retry: () => setAttempt((n) => n + 1) }
}

/** What a history card shows before, or instead of, its charts. */
function Pending({ data, failed, retry, height }: { data: History | null; failed: string; retry: () => void; height: string }) {
  if (!data) return <Skeleton className={cn("w-full", height)} />
  return (
    <p className="py-8 text-center text-sm text-destructive" role="alert">
      读取历史数据失败：{failed}
      <button className="ml-2 underline" onClick={retry}>重试</button>
    </p>
  )
}

function Ranges({ ranges, hours, onPick }: {
  ranges: { hours: number; label: string }[]
  hours: number
  onPick: (hours: number) => void
}) {
  return (
    <Segmented
      className="min-w-0 max-sm:flex-1 max-sm:justify-between max-sm:[&>button]:px-1 [&>button]:min-h-7"
      options={ranges.map((r) => ({ value: r.hours, label: r.label }))}
      value={hours}
      onChange={onPick}
    />
  )
}

/**
 * The resource tab: four charts over one window. Memoised on plain values, as
 * is the latency tab, so the live frame that replaces the node every two
 * seconds re-renders only the cards above, whose figures it changes. Rendering
 * the charts on every frame would cost the page 47 ms per frame against 5.5 at
 * 200 nodes in desktop Chromium.
 */
const ResourceHistory = memo(function ResourceHistory({ nodeId, memTotal, diskTotal, hours }: {
  nodeId: number
  memTotal: number
  diskTotal: number
  hours: number
}) {
  const { data, failed, retry } = useHistory(nodeId, hours, "metrics")

  const metricRows = useMemo(() => {
    const lift = (v: number) => Math.max(v, RATE_FLOOR)
    return (data?.metrics ?? []).map((p) => ({
      ...p,
      ts: p.ts * 1_000,
      rx: lift(p.net_rx),
      tx: lift(p.net_tx),
      rx_band: [lift(p.net_rx), lift(p.net_rx_max ?? p.net_rx)],
      tx_band: [lift(p.net_tx), lift(p.net_tx_max ?? p.net_tx)],
    }))
  }, [data])
  // What the four panels draw: the rows above, broken where the node was silent.
  // The axes are fitted to the rows alone.
  const chartRows = useMemo(() => withGaps(metricRows), [metricRows])
  // The window's highest rate each way, or null from a hub that sends no peak:
  // a maximum of the means would be labelled a peak it is not.
  const peak = useMemo(() => {
    const rows = data?.metrics ?? []
    if (!rows.some((m) => m.net_rx_max !== undefined)) return null
    const max = (pick: (m: Point) => number | undefined) => rows.reduce((hi, m) => Math.max(hi, pick(m) ?? 0), 0)
    return { rx: max((m) => m.net_rx_max), tx: max((m) => m.net_tx_max) }
  }, [data])

  // Axes for the two panels with no capacity to measure against. CPU and a
  // transfer rate do not express fullness: against a fixed 0-100, a machine
  // sitting at 0.4% draws as a line along the panel's floor. Memory and disk keep
  // their totals as tops, where fullness is the entire question.
  const axes = useMemo(() => {
    const max = (pick: (m: (typeof metricRows)[number]) => number) =>
      metricRows.reduce((hi, m) => Math.max(hi, pick(m)), 0)
    // A floor of 4%, or a machine that never exceeds 0.4% would get an axis of
    // 0-0.4 and render every scheduler blip as a peak. Capped at 100.
    const cpu = axisTop(max((m) => m.cpu), 4, 100)
    return {
      cpu: { domain: [0, cpu], ticks: quarters(cpu) },
      // From the slowest rate drawn to the highest peak, so the band stays
      // within the panel.
      rate: rateAxis(
        metricRows.reduce((lo, m) => Math.min(lo, m.rx, m.tx), Infinity),
        max((m) => Math.max(m.rx_band[1], m.tx_band[1])),
      ),
    }
  }, [metricRows])
  const cpuPeak = useMemo(
    () => (metricRows.length ? metricRows.reduce((hi, m) => Math.max(hi, m.cpu), 0) : null),
    [metricRows],
  )

  return (
    <>
      {!data || failed ? (
        <Pending data={data} failed={failed} retry={retry} height="h-40" />
      ) : data.metrics.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">这段时间没有历史数据</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          <Panel title="CPU" value={cpuPeak === null ? undefined : `峰值 ${cpuPeak.toFixed(1)}%`}>
            <ResponsiveContainer>
              <AreaChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows, hours)} />
                <YAxis {...axes.cpu} unit="%" {...VALUE_AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => [`${Number(v).toFixed(1)}%`, "CPU"]} />
                <Area dataKey="cpu" stroke="var(--color-chart-1)" fill="var(--color-chart-1)" fillOpacity={0.15} {...RESOURCE_SERIES} />
              </AreaChart>
            </ResponsiveContainer>
          </Panel>

          {/* The axis top is the machine's memory, so the line's height is the
              fraction in use whatever range is picked. Tracking the window's
              own maximum, which is what an area chart does by default, puts
              127 MB of a 457 MB box at the top of the panel. The size is in the
              title because the axis top is claiming it. */}
          <Panel title="内存" value={`共 ${bytes(memTotal)}`}>
            <ResponsiveContainer>
              <AreaChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows, hours)} />
                <YAxis domain={[0, memTotal]} ticks={quarters(memTotal)} tickFormatter={axisBytes} {...VALUE_AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => bytes(Number(v))} />
                <Area dataKey="mem_used" name="内存" stroke="var(--color-chart-2)" fill="var(--color-chart-2)" fillOpacity={0.15} {...RESOURCE_SERIES} />
              </AreaChart>
            </ResponsiveContainer>
          </Panel>

          {/* A rate has no total to be a fraction of, and its range spans orders
              of magnitude: a week of one node runs from 0.2 KB/s idle to bursts
              of 70 MB/s. Fitted to the bursts, a linear axis would draw the
              median minute less than a pixel above the floor on seven of nine
              nodes at the day window, so this one is logarithmic, each tenfold
              step the same height.

              The line is the bucket's mean, so it integrates to the traffic
              totals, and a 15-second speed test averaged over its minute draws
              at a quarter of the rate it ran at. The band behind it reaches the
              highest rate measured within the bucket, and is edged because a
              one-minute burst on a day's axis is narrower than a pixel, where
              a fill alone does not show. The edge is dashed rather than faded:
              the rates are told apart by shade, and a faded edge of one would
              take the shade of the other's line. Its lower edge lies under the
              line. */}
          <Panel title="网络速率" value={peak ? `峰值 ↓ ${rate(peak.rx)} · ↑ ${rate(peak.tx)}` : undefined}>
            <ResponsiveContainer>
              <ComposedChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows, hours)} />
                <YAxis scale="log" {...axes.rate} tickFormatter={axisBytes} unit="/s" {...VALUE_AXIS} />
                <Tooltip
                  {...TOOLTIP}
                  // The hub's figures rather than `v`, which is lifted to the
                  // axis floor.
                  formatter={(_, name, item) => {
                    const mean = item?.payload?.[`net_${item.dataKey}`]
                    const top = item?.payload?.[`net_${item.dataKey}_max`]
                    return swatched(top === undefined ? rate(mean) : `均值 ${rate(mean)} · 峰值 ${rate(top)}`, name, item?.color)
                  }}
                />
                {[
                  { key: "rx", stroke: "var(--color-ok)" },
                  { key: "tx", stroke: "var(--color-chart-1)" },
                ].map((s) => (
                  <Area
                    key={s.key}
                    dataKey={`${s.key}_band`}
                    stroke={s.stroke}
                    strokeWidth={1}
                    strokeDasharray="2 2"
                    fill={s.stroke}
                    fillOpacity={0.16}
                    isAnimationActive={false}
                    tooltipType="none"
                    legendType="none"
                  />
                ))}
                <Line dataKey="rx" name="下行" stroke="var(--color-ok)" {...RESOURCE_SERIES} />
                <Line dataKey="tx" name="上行" stroke="var(--color-chart-1)" {...RESOURCE_SERIES} />
              </ComposedChart>
            </ResponsiveContainer>
          </Panel>

          {/* The disk it is filling, for the same reason as memory: a node
              using 2.7% of its disk draws along the top of the panel when the
              axis tracks the window's own maximum. */}
          <Panel title="硬盘" value={`共 ${bytes(diskTotal)}`}>
            <ResponsiveContainer>
              <AreaChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows, hours)} />
                <YAxis domain={[0, diskTotal]} ticks={quarters(diskTotal)} tickFormatter={axisBytes} {...VALUE_AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => bytes(Number(v))} />
                <Area dataKey="disk_used" name="硬盘" stroke="var(--color-chart-2)" fill="var(--color-chart-2)" fillOpacity={0.15} {...RESOURCE_SERIES} />
              </AreaChart>
            </ResponsiveContainer>
          </Panel>
        </div>
      )}
    </>
  )
})

type ProbeSeries = { id: number; name: string; points: PingPoint[]; loss: number }

/**
 * The latency tab's legend: each probe's name, its newest median and its
 * loss over the window as the hub counts it. A
 * chip switches its line; hiding a slow probe is what makes the fast ones
 * readable, as the axis rescales to what remains.
 */
function ProbeChips({ series, hidden, style, onToggle }: {
  series: ProbeSeries[]
  hidden: number[]
  style: (id: number) => { stroke: string; dash?: string }
  onToggle: (id: number) => void
}) {
  return (
    <div className="grid min-w-0 divide-y md:flex md:flex-wrap md:gap-2 md:divide-y-0">
      {series.map((s) => {
        const shown = !hidden.includes(s.id)
        const last = s.points[s.points.length - 1]
        return (
          <button
            key={s.id}
            aria-pressed={shown}
            onClick={() => onToggle(s.id)}
            title={`${s.name} · ${shown ? "隐藏这条线" : "显示这条线"}`}
            className={cn(
              "tnum grid min-h-10 max-w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_3rem] items-center gap-1.5 px-1 text-xs hover:bg-muted md:inline-flex md:rounded-lg md:border md:px-2.5 md:text-[13px]",
              !shown && "bg-muted text-muted-foreground line-through",
            )}
          >
            <Swatch stroke={style(s.id).stroke} dash={style(s.id).dash} className={cn(!shown && "opacity-40")} />
            <span className="truncate text-left">{s.name}</span>
            <span className={cn("shrink-0 font-semibold", last.latency === null && "text-lat-3")}>
              {last.latency === null ? "超时" : `${Math.round(last.latency)} ms`}
            </span>
            <span className={cn("shrink-0 text-right text-xs", !s.loss ? "text-muted-foreground" : s.loss >= 20 ? "text-lat-3" : "text-lat-2-ink")}>
              <span className="sr-only">丢包率 </span>{lossText(s.loss)}
            </span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * The latency tab. Up to a day each ping is on the chart; past it a point is a
 * bucket -- its median, the range its answers spanned and the share lost --
 * which over a month shows a route's evening pattern a day cannot.
 */
const LatencyHistory = memo(function LatencyHistory({ nodeId, hours, smooth }: {
  nodeId: number
  hours: number
  smooth: boolean
}) {
  const [hiddenProbes, setHiddenProbes] = useState<number[]>([])
  const { data, failed, retry } = useHistory(nodeId, hours, "ping")

  const pingSeries = useMemo(
    () =>
      [...new Set((data?.ping ?? []).map((p) => p.task_id))]
        .map((id) => {
          // Timeouts are retained: dropping them would draw a probe losing half
          // its packets as an unbroken line, and one that never answered not at
          // all.
          const points = (data?.ping ?? []).filter((p) => p.task_id === id)
          // Taken from the hub rather than summed from the buckets above, each of
          // which is already a percentage of its own bucket, so averaging them
          // would report one lost round in thirteen as 50%. Left unrounded, since
          // `Math.round` would render 0.28% and 0.00% as the same percentage.
          const loss = data?.loss?.[id] ?? 0
          return { id, name: data?.probes?.[id] ?? `探测 ${id}`, points, loss }
        })
        .filter((s) => s.points.length > 0),
    [data],
  )

  const shownProbes = useMemo(
    () => pingSeries.filter((s) => !hiddenProbes.includes(s.id)),
    [pingSeries, hiddenProbes],
  )
  // Keyed on the full list, so a line keeps its colour when others are hidden.
  const style = (id: number) => PALETTE[pingSeries.findIndex((p) => p.id === id) % PALETTE.length]

  const pingRows = useMemo(() => {
    type Row = { ts: number } & Record<string, number | [number, number] | null>
    const rows = new Map<number, Row>()
    for (const s of pingSeries) {
      const windowSize = despikeWindow(s.points)
      const smoothed = despike(s.points.map((p) => p.latency), windowSize)
      // The band spans the same outliers as the line, and with one probe on
      // screen it is what the axis is fitted to, so it is clipped alongside it
      // rather than left to pull the axis back open. The latency fills the
      // buckets that carry no band, keeping each filter's window dense.
      const lo = despike(s.points.map((p) => p.band?.[0] ?? p.latency), windowSize)
      const hi = despike(s.points.map((p) => p.band?.[1] ?? p.latency), windowSize)
      s.points.forEach((p, i) => {
        const row: Row = rows.get(p.ts) ?? { ts: p.ts * 1_000 }
        row[`t${s.id}`] = p.latency
        row[`s${s.id}`] = smoothed[i]
        row[`l${s.id}`] = p.loss ?? 0
        // A bucket with a single answer carries no band and spans only that
        // answer. Left null, `connectNulls` would bridge the hours between the
        // few buckets that have one: 2 to 10 of 1,440 in a day, the widest gap
        // 803 minutes, drawn as one large wedge.
        row[`b${s.id}`] = p.band ?? (p.latency === null ? null : [p.latency, p.latency])
        // Taken as the span of three filtered series rather than a pair: the two
        // edges are filtered independently, so a bucket that answered slightly
        // faster than usual can trip the low edge alone and come back above the
        // high one -- [180, 178] against a line of 176, drawn backwards with the
        // line outside it.
        const [low, high] = [lo[i], hi[i]]
        row[`c${s.id}`] =
          low === null || high === null
            ? null
            : [Math.min(low, high, smoothed[i] ?? low), Math.max(low, high, smoothed[i] ?? high)]
        rows.set(p.ts, row)
      })
    }
    return [...rows.values()].sort((a, b) => a.ts - b.ts)
  }, [pingSeries])

  return (
    <Section>
      {!data || failed ? (
        <Pending data={data} failed={failed} retry={retry} height="h-80" />
      ) : pingSeries.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">这段时间没有延迟数据</p>
      ) : (
        <>
          <ProbeChips
            series={pingSeries}
            hidden={hiddenProbes}
            style={style}
            onToggle={(id) => setHiddenProbes((h) => (h.includes(id) ? h.filter((x) => x !== id) : [...h, id]))}
          />
          <div className="h-60 w-full text-muted-foreground sm:h-80">
            {shownProbes.length === 0 ? (
              <div className="py-8 text-center text-sm">
                <p>没有选中任何探测</p>
                <button className="mt-2 rounded-md border px-3 py-1.5 text-foreground hover:bg-muted" onClick={() => setHiddenProbes([])}>显示全部</button>
              </div>
            ) : shownProbes.every((s) => s.points.every((p) => p.latency === null)) ? (
              <p className="py-8 text-center text-sm">所选线路在这段时间内全部超时</p>
            ) : (
                <ResponsiveContainer>
                  <ComposedChart data={pingRows}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                    <XAxis {...timeAxis(pingRows, hours)} />
                    {/* Not anchored at zero: these lines live in a narrow band
                        far from it, and zero flattens every wobble. */}
                    <YAxis unit="ms" width={52} domain={["auto", "auto"]} padding={{ bottom: 8 }} {...AXIS} />
                    <Tooltip
                      {...TOOLTIP}
                      // The line is drawn from what answered, so without this a
                      // bucket that lost most of its packets reads as normal.
                      // `dataKey` is `t7`/`s7`; the loss sits at `l7`.
                      //
                      // Rounded because a clipped sample carries the median of
                      // an even window, which falls between two of the whole
                      // milliseconds the hub stores.
                      formatter={(v, name, item) => {
                        const loss = Number(item?.payload?.[`l${String(item.dataKey).slice(1)}`] ?? 0)
                        const dash = style(Number(String(item.dataKey).slice(1))).dash
                        return swatched(`${Math.round(Number(v))} ms${loss > 0 ? ` · 丢 ${loss}%` : ""}`, name, item?.color, dash)
                      }}
                    />
                    {/* Behind the line, the range that bucket's answers
                        spanned -- Smokeping's "smoke". At the day window a
                        bucket moves 63 ms at the 90th percentile against the
                        25 ms the trend moves, so a line alone draws the smaller
                        of the two.

                        Only with one probe on screen: rendered for four, the
                        bands overlap into a fog and their extremes drag the
                        axis from 165-385 out to 140-420. */}
                    {shownProbes.length === 1 &&
                      shownProbes.map((s) => (
                        <Area
                          key={`band${s.id}`}
                          dataKey={`${smooth ? "c" : "b"}${s.id}`}
                          stroke="none"
                          fill={style(s.id).stroke}
                          fillOpacity={0.16}
                          isAnimationActive={false}
                          tooltipType="none"
                          legendType="none"
                          connectNulls
                        />
                      ))}
                    {shownProbes.map((s) => (
                      <Line
                        key={s.id}
                        dataKey={`${smooth ? "s" : "t"}${s.id}`}
                        name={s.name}
                        stroke={style(s.id).stroke}
                        strokeDasharray={style(s.id).dash}
                        {...SERIES}
                        connectNulls
                      />
                    ))}
                  </ComposedChart>
                </ResponsiveContainer>
            )}
          </div>
        </>
      )}
    </Section>
  )
})
