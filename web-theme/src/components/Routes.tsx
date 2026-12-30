import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Segmented } from "@/components/ui/segmented"
import { Skeleton } from "@/components/ui/skeleton"
import { api, ApiError, post } from "@/lib/api"
import { cn } from "@/lib/utils"

// ---- what /api/nodes/{id}/routes returns ----
// Signed-in callers only. Every word shown is the hub's: it reads each trace
// against its network table and names the hops, stages and line.

type Tier = { level: "premium" | "opt" | "plain"; name: string }
type Step = { stage: number; label: string; warn?: string; dim?: boolean }
type Hop = {
  ttl: number
  ips: string[]
  sent: number
  recv: number
  best?: number
  avg?: number
  stage: number
  kind: string
  title: string
  sub: string
  location?: string
  warn?: string
}
type Trace = {
  ts: number
  address?: string
  reached: boolean
  error?: string
  ip2region?: boolean
  chain: Step[]
  hops: Hop[]
  line?: Tier & { carrier: string }
  /** Where the path lands in the mainland, when known. */
  entry?: string
}
type Summary = { carrier: string; level: Tier["level"]; line: string; via?: string }
type Change = { ts: number; kind: "down" | "up"; before: Summary; after: Summary; until?: number }
type Task = { id: number; name: string; interval: number; latest: Trace | null; changes: Change[] }

const STAGES: Record<number, string> = { 1: "起点", 2: "国际", 3: "国内", 5: "目标", 6: "目标网络" }
// Transit is only 国际 on a path seen entering the mainland.
const stageName = (stage: number, entered: boolean) => (stage === 2 && !entered ? "途经" : STAGES[stage])
const WORD = { premium: "精品", opt: "优化", plain: "普通" } as const
const ERRORS: Record<string, string> = { resolve: "目标无法解析", socket: "无法发出探测", unsupported: "节点系统不支持" }

function clock(ts: number) {
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === new Date().toDateString() ? time : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`
}

function span(seconds: number) {
  const m = Math.max(1, Math.round(seconds / 60))
  const [d, h, min] = [Math.floor(m / 1440), Math.floor((m % 1440) / 60), m % 60]
  if (d) return h ? `${d} 天 ${h} 小时` : `${d} 天`
  if (h) return min ? `${h} 小时 ${min} 分` : `${h} 小时`
  return `${min} 分`
}

const ms = (v: number) => (v < 10 ? v.toFixed(1) : String(Math.round(v)))

// Weight of fill rather than hue: the theme is monochrome.
function TierBadge({ level, children }: { level: Tier["level"]; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "inline-block rounded px-1.5 text-[11px] leading-[18px] whitespace-nowrap",
        level === "premium" && "bg-primary text-primary-foreground",
        level === "opt" && "border border-foreground",
        level === "plain" && "border border-border bg-muted text-muted-foreground",
      )}
    >
      {children}
    </span>
  )
}

function Warn({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-block rounded border border-dashed border-muted-foreground px-1.5 text-[11px] leading-[18px] whitespace-nowrap text-muted-foreground">
      {children}
    </span>
  )
}

// The stages the path passes through, one dot each: a row on a desktop, a
// column on a phone.
function Chain({ steps, entered, entry }: { steps: Step[]; entered: boolean; entry?: string }) {
  return (
    <ol className="flex flex-col md:flex-row">
      {steps.map((s, i) => {
        const last = i === steps.length - 1
        return (
          <li
            key={i}
            className={cn(
              "grid min-w-0 grid-cols-[10px_4rem_minmax(0,1fr)] gap-x-2 pb-3 md:block md:pb-0",
              last ? "md:max-w-40 md:flex-none" : "md:flex-1",
              s.dim && "text-muted-foreground",
            )}
          >
            <div className="col-start-2 self-center text-xs text-muted-foreground">{stageName(s.stage, entered)}</div>
            <div className="relative col-start-1 row-start-1 md:my-1.5 md:h-2.5">
              {!last && (
                <span className="absolute top-1.5 -bottom-4 left-[4.5px] w-px bg-border md:top-[4.5px] md:right-0 md:bottom-auto md:left-1.5 md:h-px md:w-auto" />
              )}
              <span
                className={cn(
                  "relative z-[1] mt-1 block size-2.5 rounded-full md:mt-0",
                  s.dim ? "border border-dashed border-muted-foreground bg-card" : "bg-foreground",
                )}
              />
            </div>
            <div className="col-start-3 flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] font-medium wrap-anywhere md:pr-2">
              <span className="min-w-0">{s.label}</span>
              {s.stage === 3 && entry && <span className="text-xs font-normal whitespace-nowrap text-muted-foreground">{entry}入口</span>}
              {s.warn && <Warn>{s.warn}</Warn>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

type Row = Hop & { last: number }

/** A step in round trip, in ms, that is distance and not jitter. */
const LONG_HAUL = 30

// Runs of hops that say the same thing are one row, "4–5": a carrier's
// backbone is several routers that tell a reader nothing apart.
function merge(hops: Hop[]): Row[] {
  const rows: Row[] = []
  for (const h of hops) {
    const prev = rows[rows.length - 1]
    const same =
      prev && prev.kind !== "target" && h.kind !== "target" && !h.warn &&
      prev.stage === h.stage && prev.kind === h.kind && prev.title === h.title && prev.sub === h.sub &&
      prev.location === h.location && Math.abs((h.best ?? 0) - (prev.best ?? 0)) < LONG_HAUL
    if (!same) {
      rows.push({ ...h, last: h.ttl })
      continue
    }
    prev.last = h.ttl
    prev.ips = [...new Set([...prev.ips, ...h.ips])]
    prev.sent += h.sent
    // Each hop's average covers its replies, not its unanswered probes.
    if (h.avg !== undefined && h.recv > 0) {
      prev.avg = prev.avg === undefined ? h.avg : (prev.avg * prev.recv + h.avg * h.recv) / (prev.recv + h.recv)
    }
    prev.recv += h.recv
    if (h.best !== undefined) prev.best = prev.best === undefined ? h.best : Math.min(prev.best, h.best)
  }
  return rows
}

function Hops({ hops, entered }: { hops: Hop[]; entered: boolean }) {
  const rows = merge(hops)
  const slowest = Math.max(1, ...rows.map((r) => r.best ?? 0))
  // Each row opening a stage carries that stage's heading, numbered in order.
  const opens = new Map<number, number>()
  rows.forEach((r, i) => {
    if (i === 0 || rows[i - 1].stage !== r.stage) opens.set(i, opens.size)
  })
  return (
    <table className="route-hops w-full table-fixed border-collapse text-[13px]">
      <thead>
        <tr className="border-b text-left text-xs text-muted-foreground [&>th]:px-1 [&>th]:py-1.5 [&>th]:font-medium sm:[&>th]:px-2">
          <th className="w-16">#</th>
          <th className="w-[24%]">IP</th>
          <th>说明</th>
          <th className="w-16 text-right">丢包</th>
          <th className="w-48 text-right">最好 / 平均 (ms)</th>
        </tr>
      </thead>
      <tbody className="[&>tr>td]:border-b [&>tr>td]:px-1 [&>tr>td]:py-1.5 [&>tr>td]:align-top sm:[&>tr>td]:px-2">
        {rows.map((r, i) => {
          const order = opens.get(i)
          const head =
            order !== undefined ? (
              <tr key={`s${r.ttl}`}>
                <td colSpan={5} className="bg-muted text-xs font-medium text-muted-foreground">
                  {"①②③④⑤"[order]} {stageName(r.stage, entered)}
                </td>
              </tr>
            ) : null
          const num = <td className="whitespace-nowrap tnum">{r.last > r.ttl ? `${r.ttl}–${r.last}` : r.ttl}</td>
          if (r.kind === "silent") {
            return [
              head,
              <tr key={r.ttl} className="text-xs text-muted-foreground">
                {num}
                <td className="hidden md:table-cell">*</td>
                <td colSpan={3}>无响应</td>
              </tr>,
            ]
          }
          const loss = r.sent ? Math.round(((r.sent - r.recv) / r.sent) * 100) : 0
          const ips = r.ips.join(", ")
          return [
            head,
            <tr key={r.ttl} className="hover:bg-muted/50">
              {num}
              <td className={cn("tnum break-all max-md:text-xs max-md:text-muted-foreground", r.kind === "internal" && "text-muted-foreground")} title={ips}>
                {r.ips[0] ?? "*"}
                {r.ips.slice(1).map((ip) => (
                  <span key={ip} className="block text-xs text-muted-foreground">{ip}</span>
                ))}
              </td>
              <td className="min-w-0 wrap-anywhere">
                <span className={cn("inline-flex flex-wrap items-center gap-1.5", r.kind === "target" && "font-semibold")}>
                  {r.kind === "internal" ? <Warn>局域网</Warn> : r.title}
                  {r.warn && <Warn>{r.warn}</Warn>}
                </span>
                {(r.sub || r.location) && (
                  <small className="block wrap-anywhere text-xs text-muted-foreground">
                    {[r.sub, r.location].filter(Boolean).join(" · ")}
                  </small>
                )}
              </td>
              <td className="tnum md:text-right">
                <span className="text-muted-foreground md:hidden">丢包 </span>
                {r.sent ? `${loss}%` : "—"}
              </td>
              <td className="tnum text-right whitespace-nowrap">
                <span className="text-muted-foreground md:hidden">最好 / 平均 </span>
                {r.best !== undefined && r.best >= 5 && (
                  <span
                    className="mr-1.5 hidden h-1.5 rounded-full bg-muted-foreground/70 align-middle lg:inline-block"
                    style={{ width: Math.max(4, Math.round((r.best / slowest) * 56)) }}
                  />
                )}
                {r.best !== undefined ? `${r.best.toFixed(1)} / ${(r.avg ?? r.best).toFixed(1)}` : "—"}
                {r.best !== undefined && <span className="md:hidden"> ms</span>}
              </td>
            </tr>,
          ]
        })}
      </tbody>
    </table>
  )
}

function Rated({ s }: { s: Summary }) {
  return <TierBadge level={s.level}>{s.line} {WORD[s.level]}</TierBadge>
}

function ChangeText({ c }: { c: Change }) {
  return (
    <>
      {c.after.carrier}线路 <Rated s={c.before} /> → <Rated s={c.after} />
      <b className="text-xs"> {c.kind === "down" ? "降级" : "恢复"}</b>
      {c.after.via && ` · 经 ${c.after.via}`}
    </>
  )
}

function Changes({ list, onShow }: { list: Change[]; onShow: (ts: number) => void }) {
  if (!list.length) return <p className="mt-1.5 text-[13px] text-muted-foreground">近 7 天未变化</p>
  return (
    <ul className="mt-1.5">
      {list.map((c) => (
        <li
          key={c.ts}
          className="grid items-center gap-0.5 border-t py-1.5 text-[13px] first:border-t-0 sm:grid-cols-[110px_1fr_auto] sm:gap-2.5"
        >
          <span className="text-muted-foreground tnum">{clock(c.ts)}</span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <ChangeText c={c} />
            <span className="text-xs text-muted-foreground"> · {c.until ? span(c.until - c.ts) : "至今"}</span>
          </span>
          <Button variant="ghost" size="sm" className="h-6 border justify-self-start px-2 text-xs" onClick={() => onShow(c.ts)}>
            查看
          </Button>
        </li>
      ))}
    </ul>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed px-4 py-7 text-center text-[13px] text-muted-foreground">
      {children}
    </div>
  )
}

/** How long a manual run is waited for before giving up on it. */
const RUN_WAIT = 90_000

type Run = { ts: number; deadline: number | null }
type TaskError = { taskId: number; message: string }

export function Routes({ nodeId, online, onSessionExpired }: { nodeId: number; online: boolean; onSessionExpired?: () => void }) {
  const [tasks, setTasks] = useState<Task[] | null>(null)
  const [error, setError] = useState("")
  const [picked, setPicked] = useState<number | null>(null)
  // A past trace opened from the change list, shown in place of the latest.
  const [shown, setShown] = useState<{ taskId: number; trace: Trace } | null>(null)
  const [running, setRunning] = useState<Map<number, Run>>(new Map())
  const [runError, setRunError] = useState<TaskError | null>(null)
  const lifetime = useRef<{ signal: AbortSignal; loading: boolean } | null>(null)
  const historyRequest = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    const page = lifetime.current
    // A slow status read can outlast several ticks while waiting for a trace.
    if (!page || page.signal.aborted || page.loading) return
    page.loading = true
    try {
      const next = await api<{ tasks: Task[] }>(`/nodes/${nodeId}/routes`, page.signal)
      if (page.signal.aborted) return
      setTasks(next.tasks)
      setError("")
      setRunning((r) => {
        const left = new Map([...r].filter(([id, run]) => {
          const nextTask = next.tasks.find((t) => t.id === id)
          return run.deadline === null || (nextTask && (nextTask.latest?.ts ?? -1) === run.ts)
        }))
        return left.size === r.size ? r : left
      })
    } catch (e) {
      if (page.signal.aborted) return
      if (e instanceof ApiError && e.status === 401) onSessionExpired?.()
      setError((e as Error).message)
    } finally {
      page.loading = false
    }
  }, [nodeId, onSessionExpired])

  useEffect(() => {
    const page = new AbortController()
    lifetime.current = { signal: page.signal, loading: false }
    const initial = setTimeout(load, 0)
    return () => {
      clearTimeout(initial)
      page.abort()
      historyRequest.current?.abort()
    }
  }, [load])

  const task = tasks?.find((t) => t.id === picked) ?? tasks?.[0]
  const taskId = task?.id
  // Only an accepted run has a deadline. A status refresh that just replaces
  // the task objects must not reschedule either timer.
  const nextDeadline = Math.min(...Array.from(running.values(), (run) => run.deadline ?? Infinity))
  const waiting = Number.isFinite(nextDeadline)
  useEffect(() => {
    const timer = setInterval(load, waiting ? 3_000 : 60_000)
    return () => clearInterval(timer)
  }, [waiting, load])

  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => {
      const now = Date.now()
      const expired = (run?: Run) => (run?.deadline ?? Infinity) <= now
      setRunning((r) => new Map([...r].filter(([, run]) => !expired(run))))
      if (taskId !== undefined && expired(running.get(taskId))) {
        setRunError({ taskId, message: "检测没有按时返回，稍后刷新再看" })
      }
    }, nextDeadline - Date.now())
    return () => clearTimeout(timer)
  }, [waiting, nextDeadline, running, taskId])

  if (!tasks) return error ? <p className="py-8 text-center text-sm text-destructive">{error}</p> : <Skeleton className="h-40 w-full" />
  if (!task) return <p className="py-8 text-center text-sm text-muted-foreground">这个节点没有路由任务，可在后台「路由」中添加</p>

  const historical = shown?.taskId === task.id ? shown.trace : null
  const trace = historical ?? task.latest
  const busy = running.has(task.id)

  function clearHistory() {
    historyRequest.current?.abort()
    setShown(null)
  }

  async function run() {
    const page = lifetime.current
    if (!task || busy || !page || page.signal.aborted) return
    const { id, latest } = task
    const ts = latest?.ts ?? -1
    setRunError(null)
    clearHistory()
    setRunning((r) => new Map(r).set(id, { ts, deadline: null }))
    try {
      await post(`/nodes/${nodeId}/routes/${id}/run`)
      if (page.signal.aborted) return
      const deadline = Date.now() + RUN_WAIT
      setRunning((r) => new Map(r).set(id, { ts, deadline }))
    } catch (e) {
      if (page.signal.aborted) return
      if (e instanceof ApiError && e.status === 401) onSessionExpired?.()
      setRunning((r) => new Map([...r].filter(([taskId]) => taskId !== id)))
      setRunError({ taskId: id, message: (e as Error).message })
    }
  }

  async function show(ts: number) {
    if (!task) return
    historyRequest.current?.abort()
    const request = new AbortController()
    historyRequest.current = request
    try {
      const trace = await api<Trace>(`/nodes/${nodeId}/routes/${task.id}?ts=${ts}`, request.signal)
      if (request.signal.aborted) return
      setShown({ taskId: task.id, trace })
      setRunError(null)
    } catch (e) {
      if (request.signal.aborted) return
      if (e instanceof ApiError && e.status === 401) onSessionExpired?.()
      setRunError({ taskId: task.id, message: (e as Error).message })
    } finally {
      if (historyRequest.current === request) historyRequest.current = null
    }
  }

  const runButton = (
    <Button variant="ghost" size="sm" className="h-8 border px-2.5 text-xs" disabled={busy || !online} onClick={run} title={online ? undefined : "节点离线"}>
      {busy ? "检测中…" : "立即检测"}
    </Button>
  )
  const answered = trace ? trace.hops.filter((h) => h.kind !== "silent").pop() : undefined
  const entered = !!trace?.chain.some((s) => s.stage === 3)
  const reach = trace?.reached ? trace.hops[trace.hops.length - 1]?.best : undefined

  // What the trace shown says about itself, beside how often the task runs.
  const facts = [
    `每 ${span(task.interval)}`,
    trace && !trace.error && answered && `${answered.ttl} 跳`,
    trace && !trace.error && reach !== undefined && `${ms(reach)} ms`,
    trace && clock(trace.ts),
  ].filter(Boolean).join(" · ")

  return (
    <div className="space-y-5">
      {/* Which task, and what its trace is, on one line. */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {tasks.length > 1 ? (
          <Segmented
            className="[&>button]:min-h-8 [&>button]:max-w-full [&>button]:truncate"
            options={tasks.map((t) => ({ value: t.id, label: t.name }))}
            value={task.id}
            onChange={(id) => {
              if (id === task.id) return
              setPicked(id)
              clearHistory()
              setRunError(null)
            }}
          />
        ) : (
          <h4 className="text-sm font-medium wrap-anywhere">{task.name}</h4>
        )}
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tnum">
          {historical && <span className="text-foreground">历史记录</span>}
          <span>{facts}</span>
          {historical ? (
            <Button variant="ghost" size="sm" className="h-8 border px-2.5 text-xs" onClick={clearHistory}>返回最新</Button>
          ) : runButton}
        </div>
      </div>
      {runError?.taskId === task.id && <p className="text-xs text-destructive" role="alert">{runError.message}</p>}

      {!trace ? (
        <Empty>尚未检测</Empty>
      ) : trace.error ? (
        <Empty>检测失败：{ERRORS[trace.error] ?? trace.error}</Empty>
      ) : !trace.hops.length ? (
        <Empty>整条路径都没有回应</Empty>
      ) : (
        <>
          {trace.line && (
            <div className="flex items-center gap-1.5 text-sm font-medium">
              {trace.line.carrier} {trace.line.name}
              <TierBadge level={trace.line.level}>{WORD[trace.line.level]}</TierBadge>
            </div>
          )}
          <Chain steps={trace.chain} entered={entered} entry={trace.entry} />
          <div>
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <h4 className="font-medium">逐跳详情</h4>
              {trace.ip2region && (
                <a href="https://github.com/lionsoul2014/ip2region" target="_blank" rel="noreferrer" className="underline underline-offset-2">
                  归属地数据由 ip2region 提供
                </a>
              )}
            </div>
            <Hops hops={trace.hops} entered={entered} />
          </div>
        </>
      )}

      <div>
        <h4 className="mb-1 text-xs font-medium text-muted-foreground">变化记录</h4>
        <Changes list={task.changes} onShow={show} />
      </div>
    </div>
  )
}
