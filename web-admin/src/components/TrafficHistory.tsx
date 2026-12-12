import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, type Node, type TrafficBytes, type TrafficPeriodRow, type TrafficPeriods } from "@/lib/api"
import { bytes } from "@/lib/format"

const PERIODS = ["00–08", "08–14", "14–20", "20–24"]
const MODES = [
  ["rx", "下载"],
  ["tx", "上传"],
  ["total", "双向合计"],
] as const

type Mode = (typeof MODES)[number][0]

function valueOf(value: TrafficBytes | null, mode: Mode): number | null {
  return value?.[mode] ?? null
}

function utcOffset(seconds: number): string {
  const sign = seconds < 0 ? "−" : "+"
  const minutes = Math.abs(seconds) / 60
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return `UTC${sign}${String(hours).padStart(2, "0")}:${String(rest).padStart(2, "0")}`
}

function DailyTraffic({ rows, mode, today, format }: {
  rows: TrafficPeriodRow[]
  mode: Mode
  today: string
  format: (count: number | null) => string
}) {
  const max = rows.reduce((peak, row) => Math.max(peak, valueOf(row.total, mode) ?? 0), 1)
  return (
    // The same daily totals are accessible in the table below.
    <div aria-hidden="true" className="grid min-w-0" style={{ gridTemplateColumns: `repeat(${rows.length}, minmax(0, 1fr))` }}>
      {[...rows].reverse().map(({ day, total }, index) => {
        const count = valueOf(total, mode)
        const showDate = rows.length <= 7 || index === 0 || index === rows.length - 1
        return (
          <div key={day} className="relative pb-5">
            <div title={`${day} · ${format(count)}`} className="flex h-24 items-end justify-center border-b">
              {count !== null && (
                <div className={`w-3/5 max-w-12 rounded-t-sm bg-foreground ${day === today ? "opacity-50" : ""}`} style={{ height: `${count / max * 100}%`, minHeight: count > 0 ? 2 : 1 }} />
              )}
            </div>
            {showDate && (
              <span className={`tnum absolute bottom-0 whitespace-nowrap text-[11px] text-muted-foreground ${rows.length > 7 ? (index === 0 ? "left-0" : "right-0") : "left-1/2 -translate-x-1/2"}`}>
                {rows.length <= 7 && <span className="hidden min-[400px]:inline">{day.slice(5, 8)}</span>}{day.slice(rows.length > 7 ? 5 : 8)}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function TrafficHistory({ node, onClose }: { node: Node; onClose: () => void }) {
  const [days, setDays] = useState("7")
  const [mode, setMode] = useState<Mode>("total")
  const [data, setData] = useState<TrafficPeriods | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let current = true
    let controller: AbortController | null = null
    let timer: ReturnType<typeof setTimeout> | undefined

    const load = async () => {
      if (!current || document.visibilityState !== "visible" || controller) return
      const request = new AbortController()
      controller = request
      setLoading(true)
      setError("")
      try {
        const queryDays = days === "all" ? 365 : days
        const result = await api<TrafficPeriods>(`/nodes/${node.id}/traffic/periods?days=${queryDays}`, { signal: request.signal })
        if (current && !request.signal.aborted) setData(result)
      } catch (e) {
        if (current && !request.signal.aborted) setError((e as Error).message)
      } finally {
        if (controller === request) controller = null
        if (current) {
          if (request.signal.aborted) {
            if (document.visibilityState === "visible") void load()
          } else {
            setLoading(false)
            timer = setTimeout(load, 60_000)
          }
        }
      }
    }

    const visibility = () => {
      if (document.visibilityState === "visible") void load()
      else {
        clearTimeout(timer)
        timer = undefined
        controller?.abort()
        setLoading(false)
      }
    }

    void load()
    document.addEventListener("visibilitychange", visibility)
    return () => {
      current = false
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", visibility)
      controller?.abort()
    }
  }, [node.id, days, retry])

  const format = (count: number | null) => count === null ? "未记录" : bytes(count, undefined, node.traffic_base)
  const selectedLabel = MODES.find(([key]) => key === mode)?.[1]
  const summary = data ? valueOf(data.summary, mode) : null

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="gap-4 p-4 sm:max-w-4xl sm:p-6">
        <DialogHeader className="min-w-0 text-left">
          <DialogTitle className="leading-snug wrap-anywhere">{node.name} · 流量历史</DialogTitle>
          <DialogDescription>按 Hub 采样时间记账，跨时段采样和断报补记归入后一次采样所在时段。双向合计不受计费模式影响。</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Select value={days} onValueChange={(value) => { setData(null); setError(""); setLoading(true); setDays(value) }}>
            <SelectTrigger className="min-h-11 min-w-0 flex-1 md:min-h-9 md:flex-none" aria-label="历史范围"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="7">最近 7 天</SelectItem>
              <SelectItem value="30">最近 30 天</SelectItem>
              <SelectItem value="all">全部</SelectItem>
            </SelectContent>
          </Select>
          <Select value={mode} onValueChange={(value) => setMode(value as Mode)}>
            <SelectTrigger className="min-h-11 min-w-0 flex-1 md:min-h-9 md:flex-none" aria-label="流量类型"><SelectValue /></SelectTrigger>
            <SelectContent>
              {MODES.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>

        {data && (
          <section className="min-w-0 space-y-3 rounded-lg border p-3 sm:p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="text-xs text-muted-foreground">
                已记录合计（{selectedLabel}）：<strong className="tnum mt-1 block text-2xl font-semibold text-foreground">{format(summary)}</strong>
              </h3>
              <div className="tnum text-xs text-muted-foreground sm:text-right">
                <div>{data.since} 至 {data.until}</div>
                <div>Hub 当前时区 {utcOffset(data.utc_offset_seconds)} · 保留 {data.retention_days} 天</div>
                {loading && <div role="status">更新中</div>}
              </div>
            </div>
            {summary === null ? <p className="text-sm text-muted-foreground">暂无流量记录</p> : (
              <DailyTraffic rows={data.rows} mode={mode} today={data.today} format={format} />
            )}
          </section>
        )}
        {error && (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
            <span>{error}</span>
            <Button variant="outline" size="sm" className="h-7" onClick={() => { setData(null); setLoading(true); setRetry((value) => value + 1) }}>重试</Button>
          </div>
        )}

        {!data && loading && <p role="status" className="py-8 text-center text-sm text-muted-foreground">正在加载流量记录</p>}
        {data && data.rows.length > 0 && (
          <div className="min-w-0 overflow-hidden rounded-lg border">
            {/* Keep the table announced on browsers that drop native semantics when CSS changes its display. */}
            <Table role="table" aria-label="分时流量明细" className="block md:table">
              <TableHeader role="rowgroup" className="sr-only bg-muted md:not-sr-only md:table-header-group">
                <TableRow role="row">
                  <TableHead scope="col" className="pl-4">日期</TableHead>
                  {PERIODS.map((period) => <TableHead key={period} scope="col" className="text-right">{period}</TableHead>)}
                  <TableHead scope="col" className="pr-4 text-right">已记录合计</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody role="rowgroup" className="block md:table-row-group">
                {data.rows.map((row) => (
                  <TableRow key={row.day} role="row" className="grid grid-cols-4 px-2 py-1 md:table-row">
                    <TableCell role="cell" className="tnum col-span-2 row-start-1 px-1.5 py-2 font-medium md:pl-4">{row.day}</TableCell>
                    {row.periods.map((period, index) => {
                      const count = valueOf(period, mode)
                      const isToday = row.day === data.today
                      const isCurrent = isToday && index === data.current_slot
                      const state = isCurrent ? "统计中" : isToday && index > data.current_slot ? "尚未开始" : "未记录"
                      return (
                        <TableCell key={PERIODS[index]} role="cell" className="tnum row-start-2 px-1.5 py-2 text-xs wrap-anywhere whitespace-normal md:px-2 md:text-right md:text-sm">
                          <div className="mb-1 text-[11px] text-muted-foreground md:hidden">{PERIODS[index]}</div>
                          {count !== null && <span>{format(count)}</span>}
                          {(isCurrent || count === null) && <span className="block text-xs text-muted-foreground">{state}</span>}
                        </TableCell>
                      )
                    })}
                    <TableCell role="cell" className="tnum col-span-2 col-start-3 row-start-1 px-1.5 py-2 text-right font-semibold md:pr-4">{format(valueOf(row.total, mode))}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
