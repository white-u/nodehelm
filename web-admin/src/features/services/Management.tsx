import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { api, ApiError, inGroup, type Node } from "@/lib/api"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { GroupFilter, useGroupFilter } from "@/features/nodes/NodeControls"
import { Input } from "@/components/ui/input"
import { ArrowLeft, PanelLeftClose, PanelLeftOpen, RefreshCw, Search, SlidersHorizontal } from "lucide-react"
import { ManagementDetail, NodeManagement, moduleIcons } from "./ServiceDetail"
import { useServiceConfirmation } from "./ServiceInteractions"
import { type ManualRefresh, type UncertainRequest, type FollowUp, type Module, type PmDraft, type Status, type NodeStatus, names, modules, moduleView, lifecycleActive, lifecycleLabels, defaultHost, realmTargets, readManagement, feedbackSeconds, requestObserved } from "./model"

function scrollToNode(id: number) {
  document.getElementById(`node-row-${id}`)?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" })
}

const noRefresh: ManualRefresh = { count: 0 }

export function Management({ nodes, registerLeaveGuard }: { nodes: Node[]; registerLeaveGuard: (guard: () => Promise<boolean>) => () => void }) {
  const { discard, confirmation } = useServiceConfirmation()
  const [selectedNode, setNode] = useState(0)
  const [module, setModule] = useState<Module>("snell")
  const [search, setSearch] = useState("")
  // Whether the selected module's configuration is shown in the detail workspace.
  const [open, setOpen] = useState(true)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false)
  // A node row to bring into view once the expanded configuration has rendered.
  const reveal = useRef(0)
  // A node enrolled from 未接入, to bring into view once 已接入 is showing.
  const enrolledNode = useRef(0)
  const [managedNode, setManagedNode] = useState(0)
  const nodeManagementTrigger = useRef<HTMLElement | null>(null)
  const [dirty, onDirtyChange] = useState(false)
  useLayoutEffect(() => {
    if (!dirty) return
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    const guard = async () => {
      const { scrollX, scrollY } = window
      if (!await discard(true)) {
        requestAnimationFrame(() => window.scrollTo({ top: scrollY, left: scrollX, behavior: "instant" }))
        return false
      }
      removeEventListener("beforeunload", beforeUnload)
      unregister()
      onDirtyChange(false)
      return true
    }
    const unregister = registerLeaveGuard(guard)
    addEventListener("beforeunload", beforeUnload)
    return () => {
      removeEventListener("beforeunload", beforeUnload)
      unregister()
    }
  }, [dirty, discard, registerLeaveGuard])
  const uncertainRequests = useRef(new Map<number, UncertainRequest>())
  const retrying = useRef(new Set<number>())
  const [chosenFilter, setFilter] = useState<"bound" | "unbound" | "all">()
  const [records, setRecords] = useState<Record<number, NodeStatus>>({})
  const [group, setGroup] = useGroupFilter(nodes)
  const grouped = inGroup(nodes, group)
  const bound = grouped.filter(n => records[n.id]?.status?.bound).length
  const loaded = grouped.every(n => records[n.id]?.status || records[n.id]?.error)
  // With nothing bound yet, default to 全部 so 接入管理 is reachable.
  const filter = chosenFilter ?? (grouped.length && loaded && !bound ? "all" : "bound")
  const unbound = grouped.filter(n => records[n.id]?.status && !records[n.id]?.status?.bound).length
  // Nodes not read yet, or unreadable, are listed under 全部 only.
  const matches = (n: Node, value = filter) => value === "all" || (value === "bound") === !!records[n.id]?.status?.bound && !!records[n.id]?.status
  // Until a node is chosen, the workspace shows the first one in the current list.
  const selected = nodes.find(n => n.id === selectedNode)
  // A live update can move the edited node out of its group. Keep its draft mounted.
  if (selected && !grouped.includes(selected)) {
    if (dirty || managedNode === selected.id) setGroup("all")
    else setNode(0)
  }
  const node = (selected && grouped.includes(selected) ? selected : grouped.find(n => matches(n)))?.id ?? 0
  if (!selectedNode && node && (dirty || managedNode === node)) setNode(node)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [settingsError, setSettingsError] = useState("")
  const [enabling, setEnabling] = useState(false)
  const [enableError, setEnableError] = useState("")
  const enablingRequest = useRef(false)
  // Whether PM alerts are pushed anywhere; unknown counts as yes, so no false warning.
  const [alerts, setAlerts] = useState(true)
  const alive = useRef(false)
  const sequences = useRef(new Map<number, number>())
  const pending = useRef(new Map<number, Promise<void>>())
  const settingsSequence = useRef(0)
  const watches = useRef(new Map<number, { deadline: number; operation?: string; timer?: ReturnType<typeof setTimeout> }>())
  const stopped = useRef(new Set<number>())
  const refreshRef = useRef<(id: number) => Promise<void>>(async () => {})
  const [notices, setNotices] = useState<Record<number, string>>({})
  // Two-step changes by node: the step the hub queues after the watched operation
  // (`next`), or that step itself once queued (`final`). The hub runs it either way.
  const chains = useRef(new Map<number, { operation: string; next?: FollowUp; final?: FollowUp }>())
  // What the page shows of a chain; "1/2" or "2/2" while it runs, which keeps writes locked.
  const [progress, setProgress] = useState<Record<number, { text: string; status: string; action?: string }>>({})
  // Manual refreshes by node: each successful one clears the results already shown.
  const [refreshes, setRefreshes] = useState<Record<number, ManualRefresh>>({})
  const latestStatus = useRef(new Map<number, Status>())
  const manualReads = useRef(new Map<number, { before?: Status; clearProgress: boolean }>())
  // Set while the node management panel waits for its enrollment command to be run.
  const enrolling = useRef(false)
  const setEnrolling = useCallback((waiting: boolean) => { enrolling.current = waiting }, [])
  // PM drafts whose step did not go through, by "node:port", for "添加流量统计".
  const keptDrafts = useRef(new Map<string, PmDraft>())
  const [pmOpening, setPmOpening] = useState<{ node: number; port: number; draft?: PmDraft; seq: number } | null>(null)
  const endChain = useCallback((id: number, text: string, failed = true, outcome = failed ? "failed" : "succeeded") => {
    const chain = chains.current.get(id)
    chains.current.delete(id)
    const step = chain?.next ?? chain?.final
    if (failed && step?.draft) keptDrafts.current.set(`${id}:${step.draft.port}`, step.draft)
    const resume = failed && step?.draft ? "可在实例行点击“添加流量统计”继续，已保留填写的参数。" : ""
    const entry = { text: text + resume, status: outcome, action: step?.action }
    setProgress(previous => ({ ...previous, [id]: entry }))
    // A finished chain's success note goes after a few seconds; failures stay until the next action.
    if (outcome === "succeeded") setTimeout(() => setProgress(previous => {
      if (previous[id] !== entry) return previous
      const { [id]: _, ...rest } = previous
      return rest
    }), feedbackSeconds * 1000)
  }, [])
  const stopWatching = useCallback((id: number, notice = "", suspend = false) => {
    const watch = watches.current.get(id)
    if (watch?.timer) clearTimeout(watch.timer)
    watches.current.delete(id)
    if (suspend) stopped.current.add(id)
    const chain = chains.current.get(id)
    if (suspend && chain) {
      // Keep the operation and the draft available for the next successful read.
      const { next, final } = chain
      const text = next ? `${next.steps[0]}成功后后台会继续${next.steps[1]}。` : `${final?.steps[1]}结果尚未确认。`
      setProgress(previous => ({ ...previous, [id]: { text, status: "pending" } }))
    }
    setNotices(previous => ({ ...previous, [id]: notice }))
  }, [])
  const schedule = useCallback((id: number) => {
    const watch = watches.current.get(id)
    if (!watch) return
    if (watch.timer) clearTimeout(watch.timer)
    if (Date.now() >= watch.deadline) {
      stopWatching(id, "自动确认已达两分钟，结果尚未确认。请手动刷新配置查看结果，勿重复提交。", true)
      return
    }
    watch.timer = setTimeout(() => { void refreshRef.current(id) }, Math.min(3000, watch.deadline - Date.now()))
  }, [stopWatching])
  const submitted = useCallback((id: number, operation: string, next?: FollowUp) => {
    if (!alive.current) return
    stopWatching(id)
    stopped.current.delete(id)
    chains.current.delete(id)
    if (next) chains.current.set(id, { operation, next })
    setProgress(previous => ({ ...previous, [id]: { text: next ? `1/2 ${next.steps[0]}…` : "", status: "pending" } }))
    watches.current.set(id, { deadline: Date.now() + 120_000, operation })
    schedule(id)
  }, [schedule, stopWatching])
  /** The watched operation has a result. True while the page keeps watching
   *  the second step, which the hub queued when the first succeeded. */
  const advance = useCallback((id: number, status: Status, result: { id: string; status: string; message: string }) => {
    const finish = (step: FollowUp, outcome: typeof result) => {
      if (outcome.status === "succeeded") endChain(id, step.done, false)
      else if (step.action === "delete") endChain(id, "实例已删除，统计规则清理未确认。请到端口流量统计核实并清理。")
      else endChain(id, `${step.steps[1]}未成功：${(outcome.message || "请展开操作记录查看详情").replace(/。$/, "")}。`)
    }
    const chain = chains.current.get(id)
    if (chain?.final) { finish(chain.final, result); return false }
    const next = chain?.next
    if (!next) return false
    if (result.status !== "succeeded") { endChain(id, `${next.steps[0]}未成功，未${next.steps[1]}。${result.message}`, false, "failed"); return false }
    const follow = status.operations?.find(operation => operation.after === result.id)
    if (!follow) { endChain(id, next.action === "delete" ? "实例已删除，未执行统计规则清理。请到端口流量统计核实并清理。" : `${next.steps[0]}已完成，${next.steps[1]}未执行。`); return false }
    chains.current.set(id, { operation: follow.id, final: next })
    if (!["queued", "delivered"].includes(follow.status)) { finish(next, follow); return false }
    const suspended = stopped.current.has(id)
    const text = suspended ? `${next.steps[1]}结果尚未确认。` : `2/2 ${next.steps[1]}…`
    setProgress(previous => ({ ...previous, [id]: { text, status: "pending" } }))
    if (!suspended) {
      const timer = watches.current.get(id)?.timer
      if (timer) clearTimeout(timer)
      watches.current.set(id, { deadline: Date.now() + 120_000, operation: follow.id })
    }
    return true
  }, [endChain])
  const detail = useRef<HTMLDivElement>(null)
  const ids = nodes.map(n => n.id).join(",")

  const refreshSettings = useCallback(async () => {
    const sequence = ++settingsSequence.current
    try {
      const settings = await readManagement<{ enabled: boolean; alerts?: boolean }>("/management")
      if (alive.current && sequence === settingsSequence.current) { setEnabled(settings.enabled); setAlerts(settings.alerts !== false); setSettingsError("") }
    } catch (e) {
      if (alive.current && sequence === settingsSequence.current) setSettingsError(String(e))
    }
  }, [])
  /** Starts a read of the node's status; the returned sequence identifies it in `settle`. */
  const begin = useCallback((id: number, force: boolean, manual: boolean, clearProgress = manual) => {
    if (manual) {
      // A refresh restarts the watch but keeps a running chain's operation.
      const operation = chains.current.get(id)?.operation
      stopWatching(id); stopped.current.delete(id)
      if (operation) watches.current.set(id, { deadline: Date.now() + 120_000, operation })
      manualReads.current.set(id, { before: latestStatus.current.get(id), clearProgress: clearProgress && !operation })
    }
    const sequence = (sequences.current.get(id) ?? 0) + 1
    sequences.current.set(id, sequence)
    // Background reads retain the current presentation. Only first load or an
    // explicit refresh should show a loading state and disable refresh controls.
    setRecords(previous => ({ ...previous, [id]: { ...previous[id], loading: force || !previous[id]?.status } }))
    return sequence
  }, [stopWatching])
  /** Applies a read's outcome unless a later read of the node has started. */
  const settle = useCallback((id: number, sequence: number, manual: boolean, outcome: Status | Error) => {
    if (!alive.current || sequences.current.get(id) !== sequence) return
    if (outcome instanceof Error) {
      setRecords(previous => ({ ...previous, [id]: { ...previous[id], loading: false, error: String(outcome) } }))
      if (watches.current.has(id)) stopWatching(id, "读取失败，已停止自动确认。请手动刷新配置查看结果。", true)
      return
    }
    const status = outcome
    const manualRead = manual ? manualReads.current.get(id) : undefined
    if (manualRead) {
      setRefreshes(previous => ({ ...previous, [id]: { count: (previous[id]?.count ?? 0) + 1, before: manualRead.before } }))
      if (manualRead.clearProgress && !chains.current.has(id)) setProgress(previous => {
        const { [id]: _, ...rest } = previous
        return rest
      })
    }
    latestStatus.current.set(id, status)
    const uncertain = uncertainRequests.current.get(id)
    if (uncertain && requestObserved(status, uncertain)) uncertainRequests.current.delete(id)
    const updatedAt = Date.now()
    setRecords(previous => ({ ...previous, [id]: { status, loading: false, updatedAt, refreshed: manual, uncertain: uncertainRequests.current.get(id), retrying: retrying.current.has(id) } }))
    if (manual) setTimeout(() => setRecords(previous => previous[id]?.updatedAt === updatedAt ? { ...previous, [id]: { ...previous[id], refreshed: false } } : previous), feedbackSeconds * 1000)
    const active = status.operations?.find(operation => ["queued", "delivered"].includes(operation.status))
    const blocked = status.snapshot?.blocked || Object.values(status.snapshot?.modules ?? {}).some(view => view.blocked)
    const watch = watches.current.get(id)
    const operationId = chains.current.get(id)?.operation ?? watch?.operation
    const tracked = operationId ? status.operations?.find(operation => operation.id === operationId) : active
    const result = tracked && !["queued", "delivered"].includes(tracked.status) ? tracked : undefined
    // PM can remain blocked after accepting an independent delete or an access change.
    const independent = status.snapshot?.modules?.pm?.access_only && tracked
      && ((tracked.module === "pm" && tracked.action === "configure")
        || (tracked.module !== "pm" && tracked.action === "delete" && !chains.current.has(id)))
    const following = result && advance(id, status, result)
    if (status.lifecycle && ["paused", "interrupted"].includes(status.lifecycle.status)) stopWatching(id, "卸载尚未完成，请查看管理页中的进度和恢复提示。", true)
    else if (blocked && !independent) stopWatching(id, "配置待核实，已停止自动确认。核实后请手动刷新。", true)
    else if (!status.bound && !lifecycleActive(status.lifecycle)) stopWatching(id, watch && status.lifecycle?.status !== "succeeded" ? "管理绑定尚未确认，请安装完成后手动刷新配置。" : "", chains.current.has(id))
    else if ((result && !following) || (watch?.operation && status.lifecycle?.id === watch.operation && status.lifecycle.status === "succeeded")) stopWatching(id)
    else if ((following || active || lifecycleActive(status.lifecycle) || watch?.operation) && !stopped.current.has(id)) {
      if (!watches.current.has(id)) watches.current.set(id, { deadline: Date.now() + 120_000, operation: independent ? tracked.id : undefined })
      schedule(id)
    } else if (watch) stopWatching(id)
  }, [advance, schedule, stopWatching])
  const refreshNode = useCallback((id: number, force = false, manual = false): Promise<void> => {
    const running = pending.current.get(id)
    if (running && !force) return running
    const sequence = begin(id, force, manual)
    const request = (async () => {
      try {
        settle(id, sequence, manual, await readManagement<Status>(`/management/${id}`))
      } catch (e) {
        settle(id, sequence, manual, e instanceof Error ? e : new Error(String(e)))
      } finally {
        if (sequences.current.get(id) === sequence) pending.current.delete(id)
      }
    })()
    pending.current.set(id, request)
    return request
  }, [begin, settle])
  useLayoutEffect(() => { refreshRef.current = refreshNode }, [refreshNode])
  // Every node in one request; a node the hub could not read carries its own error.
  // `current` is the node on screen: another node's result stays until it has been seen.
  const refreshAll = useCallback(async (manual = false, current = 0) => {
    const queue = ids ? ids.split(",").map(Number) : []
    if (!queue.length) return
    const started = queue.map(id => [id, begin(id, manual, manual, id === current)] as const)
    const request = (async () => {
      try {
        const all = await readManagement<Record<string, Status & { error?: string }>>("/management/nodes")
        for (const [id, sequence] of started) {
          const entry = all[id]
          settle(id, sequence, manual, !entry ? new Error("节点不存在，可能已被删除") : entry.error ? new Error(entry.error) : entry)
        }
      } catch (e) {
        for (const [id, sequence] of started) settle(id, sequence, manual, e instanceof Error ? e : new Error(String(e)))
      } finally {
        for (const [id, sequence] of started) if (sequences.current.get(id) === sequence) pending.current.delete(id)
      }
    })()
    for (const [id] of started) pending.current.set(id, request)
    await request
  }, [ids, begin, settle])
  const invalidate = useCallback(() => {
    alive.current = false
    settingsSequence.current++
    sequences.current.forEach((sequence, id) => sequences.current.set(id, sequence + 1))
    pending.current.clear()
    watches.current.forEach(watch => { if (watch.timer) clearTimeout(watch.timer) })
    watches.current.clear()
    chains.current.clear()
  }, [])
  useEffect(() => { alive.current = true; return invalidate }, [invalidate])
  useEffect(() => {
    const first = setTimeout(() => { void refreshSettings(); void refreshAll() }, 0)
    return () => clearTimeout(first)
  }, [module, refreshAll, refreshSettings])
  useEffect(() => {
    const first = setTimeout(() => { if (node) void refreshNode(node) }, 0)
    return () => clearTimeout(first)
  }, [node, refreshNode])
  async function select(id: number, nextModule = module, scroll = true) {
    const changing = id !== node || nextModule !== module
    if (changing && !await discard(dirty)) return false
    if (changing) { onDirtyChange(false); setPmOpening(null) }
    setNode(id); setModule(nextModule); setOpen(true); setMobileDetailOpen(true)
    const targetStatus = records[id]?.status
    if (targetStatus && !targetStatus.bound) {
      setManagedNode(id)
    } else {
      setManagedNode(0)
    }
    if (scroll) reveal.current = id
    return true
  }
  async function collapse() {
    if (!await discard(dirty)) return false
    onDirtyChange(false); setPmOpening(null)
    setMobileDetailOpen(false)
    return true
  }
  // After the commit, so the row is placed after any row above it has collapsed.
  useEffect(() => {
    const id = reveal.current
    if (!id) return
    reveal.current = 0
    detail.current?.focus({ preventScroll: true })
    scrollToNode(id)
  })
  // Keyed on the filter: the card only has its place in 已接入 once that list has rendered.
  useEffect(() => {
    const id = enrolledNode.current
    if (!id || chosenFilter !== "bound") return
    enrolledNode.current = 0
    scrollToNode(id)
  }, [chosenFilter])
  const query = search.trim().toLocaleLowerCase()
  const shown = grouped.filter(n => matches(n) && ((open && n.id === node) || n.id === managedNode || [n.name, n.group, ...(n.addresses ?? []).map(item => item.address), n.hostname].some(value => value?.toLocaleLowerCase().includes(query))))
  const online = grouped.filter(n => records[n.id]?.status?.online && !records[n.id]?.error).length
  const record = records[node]
  const managementTarget = nodes.find(n => n.id === managedNode)
  // Keep an open card during search. Switching groups may leave its workspace.
  async function chooseGroup(value: string) {
    const next = inGroup(nodes, value)
    if (!next.some(n => n.id === node)) {
      if (enrolling.current) {
        toast.info("节点正在等待接入，请先收起接入面板再切换分组")
        return
      }
      if (!await discard(dirty)) return
      onDirtyChange(false)
      setPmOpening(null)
      setManagedNode(0)
      setNode(0)
    }
    setGroup(value)
  }
  async function chooseFilter(value: typeof filter) {
    // A pending enrollment must stay mounted while switching status tabs.
    if (enrolling.current) {
      setFilter(value)
      return
    }
    const selectedTarget = nodes.find(n => n.id === node)
    if (open && selectedTarget && !matches(selectedTarget, value)) {
      if (!await discard(dirty)) return
      onDirtyChange(false); setPmOpening(null)
      const next = grouped.find(n => matches(n, value))
      setNode(next?.id ?? 0)
      if (next) {
        const nextStatus = records[next.id]?.status
        setManagedNode(nextStatus && !nextStatus.bound ? next.id : 0)
      }
    }
    if (managementTarget && !matches(managementTarget, value)) setManagedNode(0)
    setFilter(value)
  }
  async function openPm(port: number) {
    if (!await select(node, "pm")) return
    const key = `${node}:${port}`
    setPmOpening({ node, port, draft: keptDrafts.current.get(key), seq: Date.now() })
    keptDrafts.current.delete(key)
  }
  // A node just enrolled from 未接入 no longer belongs there; follow it to 已接入.
  const enrolled = useCallback((id: number) => {
    if (chosenFilter !== "unbound") return
    enrolledNode.current = id
    setFilter("bound")
  }, [chosenFilter])
  function openNodeManagement(id: number, trigger: HTMLElement) {
    // The entry toggles, as the module entries do.
    if (managedNode === id) { setManagedNode(0); return }
    nodeManagementTrigger.current = trigger
    setManagedNode(id)
    void refreshNode(id)
  }

  const nodeManagement = managementTarget && <NodeManagement key={managementTarget.id} node={managementTarget} record={records[managementTarget.id]} notice={notices[managementTarget.id]} enabled={enabled} settingsError={settingsError} onSubmitted={operation => submitted(managementTarget.id, operation)} onUncertain={request => rememberUncertain(managementTarget.id, request)} refresh={refreshes[managementTarget.id] ?? noRefresh} onEnrolling={setEnrolling} onClose={() => setManagedNode(0)} onEnrolled={enrolled} restoreFocus={() => {
      if (nodeManagementTrigger.current?.isConnected) nodeManagementTrigger.current.focus()
      else {
        const trigger = document.getElementById(`node-manage-${managementTarget.id}`)
        if (trigger) trigger.focus()
        else detail.current?.focus({ preventScroll: true })
      }
    }} reload={async (manual = false) => { await Promise.all([refreshSettings(), refreshNode(managementTarget.id, true, manual)]) }} read={refreshNode} />
  function rememberUncertain(id: number, request: UncertainRequest) {
    if (!alive.current) return
    uncertainRequests.current.set(id, request)
    setRecords(previous => ({ ...previous, [id]: { ...previous[id], loading: true, uncertain: request } }))
  }
  async function retryUncertain(id: number) {
    const request = uncertainRequests.current.get(id)
    if (!request || retrying.current.has(id)) return
    retrying.current.add(id)
    setRecords(previous => ({ ...previous, [id]: { ...previous[id], retrying: true } }))
    let submittedRetry = false
    try {
      const status = await readManagement<Status>(`/management/${id}`)
      if (!requestObserved(status, request)) {
        if ((lifecycleActive(status.lifecycle) && !(request.kind === "lifecycle" && status.lifecycle?.id === request.id && request.attempt !== undefined)) || status.operations?.some(operation => ["queued", "delivered"].includes(operation.status))) throw new Error("节点有待完成操作，请先核实结果。")
        // Explicit recovery only: never assign a fresh id or regenerate the payload.
        submittedRetry = true
        const result = await api<{ id?: string; lifecycle?: Status["lifecycle"] }>(`/management/${id}/${request.kind === "lifecycle" ? "lifecycle" : "operations"}`, { method: "POST", signal: AbortSignal.timeout(15_000), body: request.body })
        if (request.kind === "lifecycle" ? !result?.lifecycle || !requestObserved({ ...status, lifecycle: result.lifecycle }, request) : result?.id !== request.id) throw new Error("操作回执无法核实。")
      }
      uncertainRequests.current.delete(id)
      if (alive.current) setRecords(previous => ({ ...previous, [id]: { ...previous[id], uncertain: undefined } }))
      submitted(id, request.id, request.next)
    } catch (error) {
      let message = `原请求仍未确认：${error instanceof Error ? error.message : String(error)}`
      if (submittedRetry && error instanceof ApiError && error.status >= 400 && error.status < 500) {
        // A rejected retry is not evidence that the original request failed.
        // Only release local recovery after a successful read finds no such task.
        try {
          const status = await readManagement<Status>(`/management/${id}`)
          if (!requestObserved(status, request)) {
            uncertainRequests.current.delete(id)
            if (alive.current) setRecords(previous => ({ ...previous, [id]: { ...previous[id], uncertain: undefined } }))
            stopWatching(id)
            message = request.kind === "lifecycle" ? `本次重试被拒绝，未确认卸载请求已受理。请核对状态后重新操作：${error.message}` : `本次重试被拒绝，未查到原请求。请核对配置后重新编辑：${error.message}`
            if (chains.current.has(id)) { endChain(id, message, false, "failed"); message = "" }
          }
        } catch (readError) {
          message += `；结果读取失败：${readError instanceof Error ? readError.message : String(readError)}`
        }
      }
      setNotices(previous => ({ ...previous, [id]: message }))
    } finally {
      await refreshNode(id, true)
      retrying.current.delete(id)
      if (alive.current) setRecords(previous => ({ ...previous, [id]: { ...previous[id], retrying: false } }))
    }
  }
  const activeNodeObj = nodes.find(n => n.id === node)
  const activeRecord = records[node]
  const activeStatus = activeRecord?.status
  const activeWorking = activeStatus?.lifecycle?.scope === "all" && lifecycleActive(activeStatus.lifecycle) ? lifecycleLabels[activeStatus.lifecycle.status] ?? "卸载待确认" : ""

  const moduleDetail = <div ref={detail} hidden={!!managementTarget || record?.status?.bound === false} id="service-detail" tabIndex={-1} aria-label={`${activeNodeObj?.name ?? "节点"} · ${names[module]}配置`} className="focus:outline-none" data-testid="node-detail" data-node-id={node}>
      <ManagementDetail key={`${node}/${module}`} node={node} module={module} selectedName={activeNodeObj?.name ?? ""} targetsFor={port => realmTargets(nodes, records, node, port)} record={record} refresh={refreshes[node] ?? noRefresh} defaultAddress={defaultHost(activeNodeObj)} notice={notices[node]} progress={progress[node]?.text} progressStatus={progress[node]?.status} progressAction={progress[node]?.action} alerts={alerts} onSubmitted={(operation, next) => submitted(node, operation, next)} onUncertain={request => rememberUncertain(node, request)} onOpenPm={port => { void openPm(port) }} pmOpening={pmOpening?.node === node && module === "pm" ? pmOpening : undefined} onDirtyChange={onDirtyChange} onNodeManagement={trigger => openNodeManagement(node, trigger)} enabled={enabled} settingsError={settingsError} reload={async (manual = false) => { await Promise.all([refreshSettings(), node ? refreshNode(node, true, manual) : Promise.resolve()]) }} />
    </div>

  return <section className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div><h1 className="text-xl font-semibold tracking-tight sm:text-2xl">节点服务管理</h1><p className="mt-1 text-sm text-muted-foreground">选择节点与服务模块，查看和管理配置。</p></div>
      <Button className="min-h-10" variant="outline" onClick={() => { void refreshSettings(); void refreshAll(true, open ? node : 0) }} disabled={nodes.length > 0 && nodes.every(n => records[n.id]?.loading)}><RefreshCw aria-hidden="true" />刷新全部</Button>
    </div>
    {enabled === false && <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/8 p-4"><p className="text-sm">服务管理尚未启用，现有监控不受影响。</p><Button variant="outline" disabled={enabling} onClick={async () => {
      if (enablingRequest.current) return
      enablingRequest.current = true; setEnabling(true); setEnableError("")
      try { await api("/management", { method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify({ enabled: true }) }); await refreshSettings() }
      catch (e) { setEnableError(String(e)) }
      finally { enablingRequest.current = false; setEnabling(false) }
    }}>{enabling ? "正在启用…" : "启用服务管理"}</Button></div>}
    {enabled === false && enableError && <p role="alert" className="text-sm text-destructive">启用失败：{enableError}</p>}
    {!open && !managementTarget && settingsError && <p role="alert" className="text-sm text-destructive">管理设置读取失败：{settingsError}</p>}

    {!nodes.length ? <p className="text-sm text-muted-foreground">请先在节点管理中添加监控节点。</p> : (
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start" data-testid="management-overview">
        {/* Left Master Node List */}
        {(!activeNodeObj || !sidebarCollapsed || !mobileDetailOpen) && (
          <aside className={`${mobileDetailOpen && activeNodeObj ? "hidden lg:block" : "block"} ${sidebarCollapsed && activeNodeObj ? "lg:hidden" : "w-full lg:w-72 lg:shrink-0"} space-y-2.5`}>
            <div className="flex items-center justify-between px-0.5 text-xs">
              <div><span className="font-semibold text-foreground">我的节点</span> <span className="tnum text-muted-foreground">{grouped.length}</span> <span className="text-muted-foreground">· {online} 台在线</span></div>
              {!mobileDetailOpen && activeNodeObj && (
                <button type="button" onClick={() => setSidebarCollapsed(true)} className="hidden items-center gap-1 rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:inline-flex" title="收起节点栏">
                  <PanelLeftClose className="size-3.5" />收起
                </button>
              )}
            </div>

            <div role="group" aria-label="按接入状态筛选" className="grid grid-cols-3 gap-1 rounded-lg bg-muted/80 p-1 text-xs">
              {([["bound", "已接入", bound], ["unbound", "未接入", unbound], ["all", "全部", grouped.length]] as const).map(([value, label, count]) => (
                <button key={value} type="button" aria-pressed={filter === value} onClick={() => { void chooseFilter(value) }} className={`whitespace-nowrap rounded-md px-2 py-1.5 transition-all focus-visible:outline-2 focus-visible:outline-ring ${filter === value ? "bg-card font-medium text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}>
                  {label} <span className="tnum text-muted-foreground">{count}</span>
                </button>
              ))}
            </div>

            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
                <Search aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
                <Input aria-label="搜索服务器" placeholder={nodes.some(n => n.group) ? "搜索节点或 IP" : "搜索节点、分组或 IP"} className="h-9 bg-card pl-9 text-sm" value={search} onChange={e => setSearch(e.target.value)} />
              </div>
              <GroupFilter nodes={nodes} value={group} onChange={value => void chooseGroup(value)} className="h-9 w-28 shrink-0 bg-card" />
            </div>

            {!shown.length ? (
              <p className="rounded-xl border border-border/70 bg-card p-4 text-center text-xs text-muted-foreground">{!grouped.length ? "该分组暂无节点。" : query ? "没有匹配的服务器。" : !loaded ? "正在读取节点状态…" : filter === "bound" ? "没有已接入的节点。" : "没有未接入的节点。"}</p>
            ) : (
              <div className="space-y-1.5">
                {shown.map(n => {
                  const row = records[n.id]
                  const status = row?.status
                  const working = status?.lifecycle?.scope === "all" && lifecycleActive(status.lifecycle) ? lifecycleLabels[status.lifecycle.status] ?? "卸载待确认" : ""
                  const [dot, tag, tagClass] = row?.error ? ["bg-destructive ring-4 ring-destructive/15", "读取失败", "bg-destructive/10 text-destructive"] : !status ? ["bg-muted-foreground/30", "读取中", "text-muted-foreground"]
                    : !status.bound ? ["bg-amber-500 ring-4 ring-amber-500/15", "未绑定", "bg-amber-500/12 text-amber-700 dark:text-amber-300"] : status.online ? ["bg-emerald-500 ring-4 ring-emerald-500/15", "", ""] : ["bg-muted-foreground/40", "离线", "bg-muted text-muted-foreground"]
                  const selected = node === n.id
                  const addr = n.addresses?.[0]?.address || n.hostname || `节点 #${n.id}`
                  return (
                    <button
                      key={n.id}
                      id={`node-row-${n.id}`}
                      type="button"
                      data-testid={`node-card-${n.id}`}
                      onClick={() => { void select(n.id, module, false) }}
                      className={`flex w-full min-w-0 items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-all focus-visible:outline-2 focus-visible:outline-ring ${selected ? "border-primary/45 bg-card shadow-sm ring-2 ring-primary/10" : "border-border/70 bg-card/75 hover:border-border hover:bg-card"}`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${dot}`} />
                        <span className={`truncate text-sm ${selected ? "font-semibold text-foreground" : "font-medium text-foreground"}`}>{n.name}</span>
                        {(tag || working) && <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium ${tag ? tagClass : "bg-muted text-muted-foreground"}`}>{[tag, working].filter(Boolean).join(" · ")}</span>}
                      </div>
                      <span className="shrink-0 font-mono text-xs tnum text-muted-foreground">{addr}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </aside>
        )}

        {/* Right Detail Workspace */}
        {activeNodeObj && (
          <div className={`${mobileDetailOpen ? "block" : "hidden lg:block"} min-w-0 flex-1 space-y-4`}>
            <div className="rounded-2xl border border-border/80 bg-card p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" className="lg:hidden" onClick={() => { void collapse() }}>
                    <ArrowLeft className="size-3.5" />节点
                  </Button>
                  {sidebarCollapsed && (
                    <div className="hidden min-w-0 items-center gap-2 lg:flex">
                      <Button type="button" variant="outline" size="sm" onClick={() => setSidebarCollapsed(false)}>
                        <PanelLeftOpen className="size-3.5" />节点栏
                      </Button>
                      <select
                        aria-label="切换节点"
                        value={node}
                        onChange={event => { void select(Number(event.target.value), module, false) }}
                        className="h-8 min-w-0 max-w-full truncate rounded-md border border-input bg-background px-2.5 text-sm font-medium shadow-xs"
                      >
                        {grouped.map(n => <option key={n.id} value={n.id}>{n.name} ({n.addresses?.[0]?.address || n.hostname || `#${n.id}`})</option>)}
                      </select>
                    </div>
                  )}
                  <div className={`flex min-w-0 items-center gap-2 ${sidebarCollapsed ? "lg:hidden" : ""}`}>
                    <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-full ${activeRecord?.error ? "bg-destructive" : !activeStatus ? "bg-muted-foreground/30" : !activeStatus.bound ? "bg-amber-500" : activeStatus.online ? "bg-emerald-500" : "bg-muted-foreground/40"}`} />
                    <h2 className="truncate text-base font-semibold tracking-tight">{activeNodeObj.name}</h2>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${activeRecord?.error ? "bg-destructive/10 text-destructive" : !activeStatus ? "bg-muted text-muted-foreground" : !activeStatus.bound ? "bg-amber-500/12 text-amber-700 dark:text-amber-300" : activeStatus.online ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                      {activeRecord?.error ? "读取失败" : !activeStatus ? "读取中" : !activeStatus.bound ? "未绑定" : activeStatus.online ? "在线已接入" : "离线"}
                    </span>
                    {activeWorking && <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs text-destructive">{activeWorking}</span>}
                  </div>
                  <span className="max-w-full truncate rounded-full bg-muted/70 px-2.5 py-0.5 font-mono text-xs tnum text-muted-foreground">
                    {[activeNodeObj.group, activeNodeObj.addresses?.[0]?.address || activeNodeObj.hostname].filter(Boolean).join(" · ") || `节点 #${activeNodeObj.id}`}
                  </span>
                </div>
              </div>

              {/* Module Tabs Strip */}
              <div className="mt-3 flex items-center gap-1.5 overflow-x-auto pb-0.5" aria-label={`${activeNodeObj.name}的模块`}>
                {activeStatus && !activeStatus.bound ? (
                  <button
                    type="button"
                    data-testid={`node-manage-${activeNodeObj.id}`}
                    aria-expanded={managedNode === activeNodeObj.id}
                    onClick={event => openNodeManagement(activeNodeObj.id, event.currentTarget)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary/10 px-3 py-1.5 text-xs font-semibold text-primary ring-1 ring-primary/35"
                  >
                    <SlidersHorizontal className="size-3.5" />接入管理
                  </button>
                ) : (
                  <>
                    {modules.map(id => {
                      const Icon = moduleIcons[id]
                      const view = moduleView(activeStatus, id)
                      const active = activeStatus?.operations?.some(o => o.module === id && ["queued", "delivered"].includes(o.status))
                      const removing = lifecycleActive(activeStatus?.lifecycle) && (activeStatus?.lifecycle?.scope === id || activeStatus?.lifecycle?.scope === "all")
                      const stateText = !activeStatus ? "读取中" : !activeStatus.bound ? "待绑定" : !view ? "未上报" : view.blocked ? "待核实" : removing ? "卸载待确认" : active ? "执行中" : !view.installed ? "未安装" : `${view.resources.length} 项`
                      const selected = !managementTarget && open && module === id
                      return (
                        <button
                          key={id}
                          type="button"
                          data-testid={`node-module-${activeNodeObj.id}-${id}`}
                          aria-label={`${activeNodeObj.name} · ${names[id]} · ${stateText}`}
                          aria-pressed={selected}
                          aria-controls="service-detail"
                          onClick={() => { void select(activeNodeObj.id, id, false) }}
                          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-all focus-visible:outline-2 focus-visible:outline-ring ${selected ? "bg-primary/10 font-semibold text-primary shadow-xs ring-1 ring-primary/35" : "bg-muted/55 text-muted-foreground hover:bg-muted hover:text-foreground"}`}
                        >
                          <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                          <span>{names[id]}</span>
                          <span className={`tnum ${selected ? "text-primary/80" : "opacity-75"}`}>{stateText}</span>
                        </button>
                      )
                    })}
                    <button
                      id={`node-manage-${activeNodeObj.id}`}
                      type="button"
                      data-testid={`node-manage-${activeNodeObj.id}`}
                      aria-expanded={managedNode === activeNodeObj.id}
                      onClick={event => openNodeManagement(activeNodeObj.id, event.currentTarget)}
                      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-all focus-visible:outline-2 focus-visible:outline-ring ${managedNode === activeNodeObj.id ? "bg-primary/10 font-semibold text-primary shadow-xs ring-1 ring-primary/35" : "bg-muted/55 text-muted-foreground hover:bg-muted hover:text-foreground"}`}
                    >
                      <SlidersHorizontal aria-hidden="true" className="size-3.5 shrink-0" />节点管理
                    </button>
                  </>
                )}
              </div>
            </div>

            {activeRecord?.uncertain && (
              <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/8 px-4 py-2.5 text-sm">
                <span>请求结果未确认。</span>
                <Button variant="outline" disabled={activeRecord.retrying || activeRecord.loading || !!activeRecord.error} onClick={() => { void retryUncertain(activeNodeObj.id) }}>{activeRecord.retrying ? "正在核实…" : "按原请求重试"}</Button>
              </div>
            )}

            {managementTarget?.id === activeNodeObj.id && <div>{nodeManagement}</div>}
            {!managementTarget && activeStatus && !activeStatus.bound && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card p-4 shadow-xs"><p className="text-sm text-muted-foreground">节点尚未接入管理。</p><Button onClick={event => openNodeManagement(activeNodeObj.id, event.currentTarget)}>接入管理</Button></div>}
            {open && moduleDetail}
          </div>
        )}
      </div>
    )}

    <p className="text-xs text-muted-foreground">显示上次读取的状态；按需刷新，仅操作待确认时自动查询。仅管理本后台创建的服务。</p>
    {confirmation}
  </section>
}

