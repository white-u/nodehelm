import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { api, ApiError, type Node } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Activity, ArrowLeftRight, Box, Eye, Pencil, Plus, RefreshCw, Trash2, Zap } from "lucide-react"

export const moduleIcons: Record<Module, typeof Zap> = { snell: Zap, sb: Box, fw: ArrowLeftRight, pm: Activity }
import { copy } from "@/features/shared/controls"
import { PmFields, PmPanel } from "./PortPolicies"
import { InlinePanel, useServiceConfirmation } from "./ServiceInteractions"
import { type realmTargets, type ManualRefresh, type Module, type ApplyIntent, type Resource, type CoreAction, type Snapshot, type Status, type NodeStatus, type UncertainRequest, type FollowUp, type PmDraft, type PmPolicy, names, modules, moduleView, lifecycleActive, lifecycleLabels, runtimeLabels, runtimeDots, actionLabels, labels, sniChoices, quote, newResource, portOwner, restarts, pmCutsOff, editable, instancePayload, pmBlocked, pmDraft, newPmDraft, pmPayload, serviceFeedbackClass, feedbackSeconds, requestObserved } from "./model"

// An uncertain transport outcome must preserve the draft and track the original request.
class UnconfirmedOperation extends Error {}
function uncertainRequest(error: unknown) {
  return (error instanceof ApiError && (error.status === 0 || error.status >= 500 || (error.status >= 200 && error.status < 300))) || (error as Error).name === "AbortError"
}

export function ManagementDetail({ node, module, selectedName, targets, record, refresh, defaultAddress, notice, progress = "", progressStatus = "pending", progressAction, alerts = true, onSubmitted, onUncertain, onOpenPm, pmOpening, onDirtyChange, onNodeManagement, enabled, settingsError, reload }: {
  targets: ReturnType<typeof realmTargets>
  node: number; module: Module; selectedName: string; record?: NodeStatus; refresh: ManualRefresh; defaultAddress: string; notice?: string
  /** A two-step change's progress; "1/2" or "2/2" while it runs. */
  progress?: string
  progressStatus?: string
  progressAction?: string
  /** False when PM alerts reach no channel. */
  alerts?: boolean
  onUncertain: (request: UncertainRequest) => void
  onSubmitted: (operation: string, next?: FollowUp) => void; onOpenPm: (port: number) => void; pmOpening?: { port: number; draft?: PmDraft; seq: number }; onDirtyChange: (dirty: boolean) => void; onNodeManagement: (trigger: HTMLElement) => void; enabled: boolean | null; settingsError: string; reload: (manual?: boolean) => Promise<void>
}) {
  const status = record?.status
  const fetchError = record?.error ?? ""
  const { confirm, discard, confirmation, confirmationFor } = useServiceConfirmation()
  const [maintenanceOpen, setMaintenanceOpen] = useState(false)
  const formTrigger = useRef<HTMLElement | null>(null)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [submittedOperation, setSubmittedOperation] = useState("")
  const [checks, setChecks] = useState<Record<number, { target: string; id?: string; error?: string }>>({})
  const [busy, setBusy] = useState(false)
  const configSequence = useRef(0)
  const [configLoading, setConfigLoading] = useState<number | null>(null)
  const [configError, setConfigError] = useState("")
  const [clientConfig, setClientConfig] = useState<{ text: string; revision?: string; port: number } | null>(null)
  const [form, setForm] = useState<Resource | null>(null)
  // The saved port of the instance being edited: its identity while the form may hold a new one.
  const [editPort, setEditPort] = useState<number | null>(null)
  const editing = editPort !== null
  // Kept apart from the values: while a port is typed they can be equal for a moment.
  const clientPortFollows = useRef(true)
  const [pendingUninstall, setPendingUninstall] = useState("")
  const [pendingForm, setPendingForm] = useState<{ id: string; uncertain?: boolean; show?: number } | null>(null)
  const [baseRevision, setBaseRevision] = useState("")
  const [initialForm, setInitialForm] = useState("")
  const [clientExpanded, setClientExpanded] = useState(false)
  // PM fields of a new instance, when "同时启用流量统计" is ticked.
  const [withPm, setWithPm] = useState<PmDraft | null>(null)
  const dirty = form !== null && (JSON.stringify(form) !== initialForm || withPm !== null)
  useLayoutEffect(() => { if (module !== "pm" || !status?.bound) onDirtyChange(module !== "pm" && dirty) }, [dirty, module, onDirtyChange, status?.bound])
  const pmDirty = useRef(false)
  const reportPmDirty = useCallback((value: boolean) => { pmDirty.current = value; onDirtyChange(value) }, [onDirtyChange])
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  async function run(action: () => Promise<void>) {
    if (running.current) return
    running.current = true
    setBusy(true); setError(""); setMessage(""); setSubmittedOperation("")
    try { await action(); if (mounted.current) await reload() } catch (e) { if (mounted.current && !(e instanceof UnconfirmedOperation)) setError(String(e)) } finally { running.current = false; if (mounted.current) setBusy(false) }
  }
  const view = moduleView(status, module)
  const submittedRecord = status?.operations?.find(operation => operation.id === submittedOperation)
  const submittedResult = submittedRecord && !["queued", "delivered"].includes(submittedRecord.status) ? submittedRecord : undefined
  // A manual refresh shows the node as it is now: finished results go, unconfirmed work stays.
  const [seenRefresh, setSeenRefresh] = useState(refresh.count)
  if (refresh.count !== seenRefresh) {
    setSeenRefresh(refresh.count)
    setError(""); setConfigError("")
    const { before } = refresh
    const finished = (id: string) => before?.operations?.some(operation => operation.id === id && !["queued", "delivered"].includes(operation.status))
    if (!submittedOperation || finished(submittedOperation) || (before?.lifecycle?.id === submittedOperation && !lifecycleActive(before.lifecycle))) { setMessage(""); setSubmittedOperation("") }
    setChecks(previous => Object.fromEntries(Object.entries(previous).filter(([, check]) => check.id && !check.error && !finished(check.id))))
  }
  // A confirmed success clears itself; failures stay until the next action.
  useEffect(() => {
    if (submittedResult?.status !== "succeeded") return
    const timer = setTimeout(() => { setMessage(""); setSubmittedOperation("") }, feedbackSeconds * 1000)
    return () => clearTimeout(timer)
  }, [submittedResult?.status])
  const openConfiguration = useRef<(port: number) => Promise<void>>(async () => {})
  useLayoutEffect(() => { openConfiguration.current = showConfiguration })
  const pendingResult = status?.operations?.find(operation => operation.id === pendingForm?.id)
  useEffect(() => {
    if (!pendingForm) return
    let cancelled = false
    // Synchronize the retained editor with the agent's asynchronous receipt.
    queueMicrotask(() => {
      if (cancelled) return
      if (pendingResult && !["queued", "delivered"].includes(pendingResult.status)) {
        setPendingForm(null)
        if (pendingResult.status === "succeeded") {
          setForm(null); setWithPm(null)
          // New credentials are what the client needs next.
          if (pendingForm.show) void openConfiguration.current(pendingForm.show)
          requestAnimationFrame(() => { if (formTrigger.current?.isConnected) formTrigger.current.focus({ preventScroll: true }) })
        }
      } else if (pendingForm.uncertain && !record?.uncertain && !record?.retrying && !busy && !pendingResult) {
        setPendingForm(null)
      }
    })
    return () => { cancelled = true }
  }, [pendingForm, pendingResult, record?.uncertain, record?.retrying, busy])
  useEffect(() => {
    if (!pendingUninstall || status?.lifecycle?.id !== pendingUninstall) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setForm(null); setWithPm(null); setPendingUninstall("")
    })
    return () => { cancelled = true }
  }, [pendingUninstall, status?.lifecycle?.id])
  const formBusy = busy || !!pendingForm
  const draftStale = form !== null && baseRevision !== view?.revision
  const conflict = form && form.port !== editPort ? portOwner(status?.snapshot, form.port) : ""
  const chaining = /^[12]\/2/.test(progress)
  const active = !!record?.retrying || !!record?.uncertain || chaining || lifecycleActive(status?.lifecycle) || status?.operations?.some(o => ["queued", "delivered"].includes(o.status))
  const readyToWrite = Boolean(enabled && !settingsError && !fetchError && status?.bound && status.online && status.compatible && view && !active && !busy)
  const writable = readyToWrite && !status?.snapshot?.blocked && !view?.blocked
  const pmView = moduleView(status, "pm")
  const accessOnly = module === "pm" && pmView?.access_only === true
  const meteringOnly = module !== "pm" && status?.snapshot?.blocked && pmView?.blocked && pmView.access_only
    && pmView.access_provinces && (!pmView.access_provinces.length || pmView.access_ready === true)
    && !status.snapshot.modules?.sb?.blocked && !status.snapshot.modules?.fw?.blocked
  const accessWritable = module === "pm" && !!view?.installed && !!view.access_provinces && readyToWrite && (writable || accessOnly)
  const configurationAvailable = clientConfig?.revision === view?.revision && !active && !fetchError && !settingsError && !status?.snapshot?.blocked && !view?.blocked
  async function submit(action: string, payload: object, revision = view?.revision, intent?: ApplyIntent, target: Module = module, next?: FollowUp, onTracked?: (id: string, uncertain?: boolean) => void) {
    const canSubmit = target === "pm" && action === "configure" ? accessWritable
      : action === "delete" && target === module && !next && "port" in payload && typeof payload.port === "number"
        ? canDelete(payload.port) : writable
    if (!canSubmit || !revision) throw new Error("当前配置不可写，请刷新并核实节点状态")
    const id = crypto.randomUUID().replaceAll("-", "")
    const then = next && { module: next.module, action: next.action, payload: next.payload, intent: next.intent, revision: next.revision }
    const body = JSON.stringify({ id, action, payload, revision, intent, then, ...(target !== "snell" ? { module: target } : {}) })
    try {
      const result = await api<{ id: string }>(`/management/${node}/operations`, { method: "POST", signal: AbortSignal.timeout(15_000), body })
      if (result?.id !== id) throw new ApiError(200, "操作回执无法核实")
    } catch (error) {
      if (!uncertainRequest(error)) throw error
      onUncertain({ id, body, next })
      onSubmitted(id, next)
      onTracked?.(id, true)
      if (mounted.current) {
        setSubmittedOperation(id)
        setMessage("操作已提交，正在确认结果。")
        await reload()
      }
      throw new UnconfirmedOperation()
    }
    onSubmitted(id, next)
    onTracked?.(id)
    if (mounted.current) { setSubmittedOperation(id); setMessage("操作已提交，正在确认结果。") }
  }
  async function uninstall() {
    if (!await discard(dirty || pmDirty.current)) return
    const operation = await requestUninstall(node, selectedName, status, module, false, onSubmitted, reload, (message, options) => confirm(message, { ...options, placement: "maintenance" }), request => { setPendingUninstall(request.id); onUncertain(request) })
    if (operation && mounted.current) {
      setForm(null); onDirtyChange(false)
      setSubmittedOperation(operation)
      setMessage("卸载请求已提交；以节点实际确认结果为准。")
    }
  }
  async function install() {
    const question = module === "pm" ? `在 ${selectedName} 启用「${names.pm}」？目标 VPS 需预装 nftables，启用会创建独立的规则表和定时任务。` : `在 ${selectedName} 安装独立的 ${names[module]} 核心？不接管旧服务、不修改防火墙。`
    if (await confirm(question, { label: module === "pm" ? `启用${names.pm}` : `安装 ${names[module]}` })) await submit("install", {})
  }
  async function showConfiguration(port: number) {
    if (configLoading !== null) return
    if (clientConfig?.port === port && clientConfig.revision === view?.revision) { setClientConfig(null); return }
    const sequence = ++configSequence.current
    setClientConfig(null); setConfigLoading(port); setConfigError("")
    const revision = view?.revision
    try {
      const response = await fetch(`/api/management/${node}/export?format=${module === "sb" ? "share" : "surge"}&port=${port}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) })
      if (!response.ok) throw new Error(await response.text())
      const text = await response.text()
      if (mounted.current && sequence === configSequence.current) setClientConfig({ text, revision, port })
    } catch (e) {
      if (mounted.current && sequence === configSequence.current) setConfigError(`配置读取失败：${String(e)}`)
    } finally { if (mounted.current && sequence === configSequence.current) setConfigLoading(null) }
  }
  function loadDraft(item?: Resource) {
    const next = item ? editable(module, item) : newResource(module, defaultAddress, status?.snapshot)
    setClientExpanded(next.public_port !== next.port || !next.host)
    clientPortFollows.current = next.public_port === next.port
    setEditPort(item?.port ?? null); setBaseRevision(view?.revision ?? ""); setInitialForm(JSON.stringify(next)); setForm(next); setWithPm(null)
    configSequence.current++; setConfigLoading(null); setClientConfig(null); setConfigError("")
  }
  function restoreFormFocus() { if (formTrigger.current?.isConnected) formTrigger.current.focus({ preventScroll: true }) }
  async function edit(item?: Resource, trigger?: HTMLElement) {
    if (busy) return
    if (form && editPort === (item?.port ?? null)) { await closeForm(); return }
    if (await discard(dirty) && mounted.current) { formTrigger.current = trigger ?? null; loadDraft(item) }
  }
  async function closeForm() {
    if (!formBusy && await discard(dirty) && mounted.current) { setForm(null); requestAnimationFrame(restoreFormFocus) }
  }
  function showNodeManagement(trigger: HTMLElement) { onNodeManagement(trigger) }
  const pmRule = (port: number) => (pmView?.resources as PmPolicy[] | undefined)?.find(rule => rule.port === port)
  function pmLink(item: Resource, first = false) {
    const linked = !!pmRule(item.port)
    if (!linked && (item.port < 1024 || view?.runtime?.[String(item.port)] !== "active")) return null
    const online = status?.online && !fetchError ? pmView?.usage?.[String(item.port)]?.ip_count : undefined
    return <>{first ? "" : " · "}<button type="button" className="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary transition-colors hover:bg-primary/18" onClick={() => onOpenPm(item.port)}>{linked ? "已统计流量" : "添加流量统计"}</button>{linked && online != null && ` · 在线 IP ${online}`}</>
  }
  function canDelete(port: number) {
    return writable || Boolean(readyToWrite && meteringOnly && status?.unmetered_delete && !pmRule(port))
  }
  async function remove(item: Resource) {
    const rule = pmRule(item.port)
    const question = `删除 ${selectedName} 上的 ${item.name}（${item.port}）？将停止服务并删除实例。${rule ? "确认实例删除后，再删除该端口的流量统计规则及计数。" : ""}`
    if (!await confirm(question, { destructive: true, label: module === "fw" ? "删除规则" : "删除实例", realmImpact: module === "pm" ? undefined : { node, module, port: item.port } })) return
    if (!rule) { await submit("delete", { port: item.port }); return }
    await submit("delete", { port: item.port }, view?.revision, undefined, module, { module: "pm", revision: pmView?.revision, action: "delete", payload: { port: item.port }, steps: ["删除实例", "删除流量统计规则"], done: "流量统计规则和实例已删除。" })
  }
  async function reloadDraft() {
    if (formBusy || !view || !form || !await confirm("重新载入最新配置将替换当前草稿，是否继续？") || !mounted.current) return
    const latest = editing ? view.resources.find(item => item.port === editPort) : undefined
    if (editing && !latest) { setForm(null); setMessage("原实例已被删除，草稿已关闭。") }
    else loadDraft(latest)
    setError("")
  }
  function changePort(port: number) {
    if (!form) return
    // An instance named after its port keeps doing so.
    const initialName = view?.resources.find(item => item.port === editPort)?.name
    setForm({ ...form, port, ...(initialName === String(editPort) && form.name === String(form.port) ? { name: String(port) } : {}), ...(module === "fw" ? { target_port: !form.target_host && form.target_port === form.port ? port : form.target_port } : { public_port: clientPortFollows.current ? port : form.public_port }) })
  }
  const feedback = <>
    {record?.refreshed && !record.loading && !fetchError && !settingsError && <p role="status" className={`rounded-lg border border-border/60 bg-card px-3 py-2 text-sm ${serviceFeedbackClass("succeeded", "refresh")}`}>配置已刷新</p>}
    {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">操作失败：{error}</p>}
    {fetchError && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">配置读取失败：{fetchError}{status ? " · 显示上次读取的配置，已暂停写入和配置查看。" : ""}</p>}
    {settingsError && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">管理设置读取失败：{settingsError}</p>}
    {notice && <p role="status" className={`rounded-lg border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-sm ${serviceFeedbackClass("warning")}`}>{notice}</p>}
    {progress && <p role={progressStatus === "failed" ? "alert" : "status"} className={`rounded-lg border border-border/60 bg-card px-3 py-2 text-sm ${serviceFeedbackClass(progressStatus, progressAction)}`} data-testid="chain-progress">{progress}</p>}
    {message && !Object.values(checks).some(check => check.id === submittedOperation) && !progress && !record?.uncertain && (!submittedOperation || submittedRecord || status?.lifecycle?.id === submittedOperation) && !(submittedOperation && status?.lifecycle?.id === submittedOperation && status.lifecycle.status === "succeeded") && <p role={submittedResult && ["rejected", "rolled_back", "recovery_failed"].includes(submittedResult.status) ? "alert" : "status"} className={`rounded-lg border border-border/60 bg-card px-3 py-2 text-sm ${serviceFeedbackClass(submittedResult?.status ?? "pending", submittedResult?.action)}`}>{submittedResult ? submittedResult.message || labels[submittedResult.status] || submittedResult.status : submittedOperation && notice ? "操作已提交，结果尚未确认，请手动刷新。" : message}</p>}
  </>
  const availability = <>
    {enabled === false && <p className="text-sm text-muted-foreground">尚未启用管理写入。后台需要配置 HTTPS 公网地址；现有监控不受此开关控制。</p>}
    {status?.bound && status.online && !status.compatible && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">管理组件与后台版本不一致，已暂停写入。节点服务不受影响，请升级组件后继续。</p>}
    {status?.bound && !status.online && <p className="text-sm text-muted-foreground">管理组件离线，配置只读。请检查 VPS 上的管理组件。</p>}
    {status?.snapshot?.blocked && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">{accessOnly ? "端口计量状态需要核实，此模块只允许修改省级白名单。" : meteringOnly ? (status.unmetered_delete ? "端口计量状态需要核实，仅可删除未关联统计规则的实例。" : "计量异常时删除未计量实例需要先升级节点管理组件。") : "配置漂移或有未完成恢复，已暂停写入及配置查看。请在 VPS 运行 nodehelm；外部修改需先人工核实。"}</p>}
    {view?.blocked && !status?.snapshot?.blocked && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">此模块配置需要核实，已暂停写入和配置查看。</p>}
    {status?.lifecycle && status.lifecycle.status !== "succeeded" ? <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-card px-3.5 py-2.5 text-sm shadow-xs" data-testid="lifecycle-summary"><span className={serviceFeedbackClass(status.lifecycle.status, "uninstall")}>{lifecycleLabels[status.lifecycle.status] ?? "卸载结果待确认"} · {status.lifecycle.scope === "all" ? "此节点全部受管服务" : names[status.lifecycle.scope]}</span><Button variant="ghost" onClick={event => showNodeManagement(event.currentTarget)}>查看进度</Button></div> : active && !chaining && !(submittedOperation && !submittedResult) && <p role="status" className="text-sm text-muted-foreground">节点有待完成操作，核实结果后可继续修改。</p>}
  </>
  const portLocked = editPort !== null && !!pmRule(editPort)
  const formPanel = form && <InlinePanel title={editing ? `编辑 · ${view?.resources.find(item => item.port === editPort)?.name ?? editPort}` : module === "fw" ? "新增转发规则" : "新增实例"} testId="service-instance-editor" busy={busy} closable={false} embedded={editing} onClose={() => { void closeForm() }}>
    {feedback}
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault()
      if (!writable || formBusy) return
      void run(async () => {
        if (draftStale) throw new Error("配置已更新，请先重新载入最新配置。")
        const payload = instancePayload(module, form)
        if (!editing && withPm && pmBlocked(status?.snapshot, form.port)) throw new Error(pmBlocked(status?.snapshot, form.port))
        const pm = !editing && withPm ? pmPayload({ ...withPm, port: payload.port, name: payload.name }) : null
        const original = editing ? view?.resources.find(item => item.port === editPort) : undefined
        const running = !!original && view?.runtime?.[String(editPort)] === "active"
        const moved = editing && payload.port !== editPort
        const warning = [
          moved ? `监听端口将由 ${editPort} 改为 ${payload.port}，现有连接会断开；请同步修改${module === "fw" ? "" : "客户端、"}防火墙和端口映射。` : original && running && restarts(original, payload) ? "该实例将重启，现有连接会断开。" : "",
          payload.rotate ? "将更换密钥，旧的客户端配置随即失效，需重新导入。" : "",
          pm ? pmCutsOff(pm) : "",
        ].filter(Boolean).join("")
        if (warning && !await confirm(`应用到 ${selectedName} 的 ${editPort ?? form.port}？${warning}`, { label: "确认应用", realmImpact: moved && module !== "pm" ? { node, module, port: editPort } : undefined })) return
        const next: FollowUp | undefined = pm ? { module: "pm", action: "apply", payload: pm, intent: "create", steps: ["创建实例", "应用流量统计规则"], done: "实例和流量统计规则已完成。", draft: pmDraft(pm) } : undefined
        await submit("apply", moved ? { ...payload, port: editPort, new_port: payload.port } : payload, baseRevision, editing ? "update" : "create", module, next, (id, uncertain) => setPendingForm({ id, uncertain, show: module !== "fw" && (!editing || moved || payload.rotate) ? form.port : undefined }))
      })
    }}>
      {draftStale && !pendingForm && <div role="alert" className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/8 p-3 text-sm"><p>服务器配置已更新，当前草稿已保留。请先重新载入最新配置，再修改并保存。</p><Button type="button" variant="outline" disabled={formBusy || !!fetchError || !view || record?.loading} onClick={() => { void reloadDraft() }}>重新载入最新配置</Button></div>}
      <fieldset disabled={formBusy} className="grid gap-3.5 sm:grid-cols-2">
        <label className="grid gap-1.5 text-sm font-medium">{module === "fw" ? "名称／备注" : "名称（可选）"}<Input required={module === "fw"} maxLength={48} placeholder={module === "fw" ? "输入名称" : "留空使用监听端口"} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></label>
        <label className="grid gap-1.5 text-sm font-medium">监听端口<Input type="number" required min={1} max={65535} readOnly={portLocked} className={`block tnum ${portLocked ? "cursor-not-allowed bg-muted/60 text-muted-foreground shadow-none focus-visible:ring-0 dark:bg-muted/60" : ""}`} value={form.port} onChange={event => { if (!portLocked) changePort(Number(event.target.value)) }} />{portLocked && <span className="text-xs font-normal text-muted-foreground">修改端口前，请先删除该端口的流量统计规则。</span>}</label>
        {module === "sb" && <><label className="grid gap-1.5 text-sm font-medium">协议<select aria-label="协议" className="block h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm font-normal shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30" disabled={editing} value={form.protocol} onChange={event => setForm({ ...form, protocol: event.target.value, sni: "", psk: "" })}><option value="reality">VLESS Reality</option><option value="tls">VLESS TLS Vision</option><option value="ss2022">Shadowsocks 2022</option></select></label>{form.protocol === "reality" && <label className="grid gap-1.5 text-sm font-medium">SNI 地址<Input list="reality-targets" required autoComplete="off" placeholder="例如：www.microsoft.com" value={form.sni ?? ""} onChange={event => setForm({ ...form, sni: event.target.value })} /><datalist id="reality-targets">{sniChoices.map(sni => <option key={sni} value={sni} />)}</datalist></label>}{form.protocol === "tls" && <label className="grid gap-1.5 text-sm font-medium">证书域名<Input required autoComplete="off" placeholder="例如：node.example.com" value={form.sni ?? ""} onChange={event => setForm({ ...form, sni: event.target.value })} /><span className="mt-1 block text-xs font-normal text-muted-foreground">读取 /home/ssl/fullchain.pem 与 privkey.pem，证书须包含此域名；证书更新后实例自动重启。</span></label>}</>}
        {module === "fw" && targets.length > 0 && <label className="grid min-w-0 gap-1.5 text-sm font-medium sm:col-span-2">从受管实例填入目标
          <select className="h-9 w-full min-w-0 truncate rounded-md border border-input bg-transparent px-3 font-normal shadow-xs" value="" onChange={event => {
            const target = targets.find(item => item.key === event.target.value)
            if (target) setForm({ ...form, target_host: target.host, target_port: target.port })
          }}>
            <option value="" disabled>选择 Snell 或 singbox 实例（可选）</option>
            {targets.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
        </label>}
        {module === "fw" && <><label className="grid gap-1.5 text-sm font-medium">目标地址（域名或 IPv4）<Input required value={form.target_host ?? ""} onChange={event => setForm({ ...form, target_host: event.target.value })} /></label><label className="grid gap-1.5 text-sm font-medium">目标端口<Input className="block tnum" type="number" required min={1} max={65535} value={form.target_port} onChange={event => setForm({ ...form, target_port: Number(event.target.value) })} /></label></>}
      </fieldset>
      {module !== "fw" && <details className="rounded-xl bg-muted/45 p-3.5 text-sm" open={clientExpanded} onToggle={event => setClientExpanded(event.currentTarget.open)}><summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">客户端地址与端口</summary><div className="mt-3 space-y-2.5"><label className="grid gap-1.5 text-sm font-medium">客户端访问地址<Input required maxLength={253} disabled={formBusy} value={form.host ?? ""} onChange={event => setForm({ ...form, host: event.target.value })} /></label>{defaultAddress && form.host !== defaultAddress && <Button type="button" variant="ghost" disabled={formBusy} onClick={() => setForm({ ...form, host: defaultAddress })}>采用当前节点地址</Button>}<label className="grid gap-1.5 text-sm font-medium">客户端访问端口<Input className="block tnum" type="number" required min={1} max={65535} disabled={formBusy} aria-describedby="client-port-hint" value={form.public_port} onChange={event => { const public_port = Number(event.target.value); clientPortFollows.current = public_port === form.port; setForm({ ...form, public_port }) }} /></label><p id="client-port-hint" className="break-all text-xs text-muted-foreground">{form.host && form.public_port !== form.port ? `${form.host.includes(":") ? `[${form.host}]` : form.host}:${form.public_port || "?"} → 监听 ${form.port || "?"}` : "默认与监听端口相同；写入客户端配置和分享链接。"}</p></div></details>}
      {editing && module !== "fw" && <label className="flex items-center gap-2.5 rounded-xl bg-muted/45 p-3.5 text-sm font-medium"><input type="checkbox" className="size-4 accent-primary" disabled={formBusy} checked={!!form.rotate} onChange={event => setForm({ ...form, rotate: event.target.checked || undefined })} />更换密钥<span className="text-xs font-normal text-muted-foreground">{form.protocol === "reality" || form.protocol === "tls" ? "重新生成 UUID" : "重新生成密钥"}，旧客户端将无法连接</span></label>}
      {!editing && <PmOption port={form.port} blocked={pmBlocked(status?.snapshot, form.port)} draft={withPm} busy={formBusy} onChange={setWithPm} name={form.name} alerts={alerts} enable={form.port >= 1024 && !pmView?.installed && !!pmView ? () => { void run(async () => { if (await confirm(`在 ${selectedName} 启用「${names.pm}」？目标 VPS 需预装 nftables。`, { label: `启用${names.pm}` })) await submit("install", {}, pmView.revision, undefined, "pm") }) } : undefined} canEnable={Boolean(writable) && !pmView?.blocked} />}
      {conflict && !pendingForm && <p role="alert" className="text-sm text-destructive">端口 {form.port} 已被 {conflict} 使用。</p>}
      {module !== "fw" && !form.host && <p role="alert" className="text-sm text-destructive">请填写客户端访问地址。</p>}
      <div className="flex flex-wrap items-center justify-end gap-3"><div className="flex flex-wrap gap-2"><Button type="button" variant="outline" disabled={formBusy} onClick={() => { void closeForm() }}>取消</Button><Button type="submit" disabled={!writable || !!pendingForm || draftStale || !!conflict || (!editing && !!withPm && !!pmBlocked(status?.snapshot, form.port)) || (module !== "fw" && !form.host)}>保存并应用</Button></div></div>
    </form>
  </InlinePanel>
  // 详情 expands under its row: the instance's access settings, then its client configuration.
  const instanceDetail = (item: Resource) => clientConfig?.port === item.port && configurationAvailable && <div className="space-y-3 border-t border-border/60 pt-3" data-testid="instance-detail">
    <dl className="grid grid-cols-2 gap-3 rounded-xl bg-muted/45 p-3.5 text-xs sm:grid-cols-4">
      <div><dt className="text-muted-foreground">访问地址</dt><dd className="mt-0.5 break-all font-mono text-foreground">{item.host || "-"}</dd></div>
      <div><dt className="text-muted-foreground">访问端口 / 监听端口</dt><dd className="mt-0.5 font-mono tnum text-foreground">{item.public_port ?? item.port} / {item.port}</dd></div>
      {item.protocol && <div><dt className="text-muted-foreground">协议</dt><dd className="mt-0.5 text-foreground">{item.protocol}</dd></div>}
      {item.sni && <div><dt className="text-muted-foreground">SNI / 域名</dt><dd className="mt-0.5 break-all font-mono text-foreground">{item.sni}</dd></div>}
      {item.mode && <div><dt className="text-muted-foreground">模式</dt><dd className="mt-0.5 font-mono text-foreground">{item.mode}</dd></div>}
    </dl>
    <ClientConfiguration text={clientConfig.text} />
  </div>
  const panelTools = <>{record?.updatedAt && <span className={`text-xs tabular-nums ${record.refreshed ? serviceFeedbackClass("succeeded", "refresh") : "text-muted-foreground"}`}>{record.refreshed ? "已刷新于 " : "读取于 "}{new Date(record.updatedAt).toLocaleTimeString()}</span>}<Button variant="ghost" className="min-h-11" aria-label="刷新此节点" disabled={busy || record?.loading} onClick={() => { void reload(true) }}><RefreshCw aria-hidden="true" />{record?.loading ? "正在刷新…" : "刷新"}</Button></>
  return <div className="space-y-4" data-testid={`management-selection-${node}-${module}`}>
    {configError && <p role="alert" className="text-sm text-destructive">{configError}</p>}
    <div className="space-y-4" data-testid="instance-config">
      {status?.bound && view?.installed ? <div data-testid="module-maintenance"><CorePanel node={selectedName} module={module} view={view} writable={Boolean(writable)} expanded={maintenanceOpen} toggle={() => setMaintenanceOpen(value => !value)} run={run} submit={submit} uninstall={() => { void run(uninstall) }} tools={panelTools} uninstallConfirmation={confirmationFor("maintenance")} /></div>
        : <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="font-medium">{names[module]}</h2><div className="flex flex-wrap items-center gap-2">{panelTools}</div></div>}
      {!(module === "pm" && status?.bound && view?.installed) && !form && feedback}{availability}
      {form && (!status?.bound || !view?.installed) && formPanel}
      {!status && !fetchError && <p role="status" className="text-sm text-muted-foreground">正在读取配置…</p>}
      {status?.bound && !status.snapshot && <p className="text-sm text-muted-foreground">等待首次上报，请稍后刷新。</p>}
      {status?.bound && status.snapshot && !view && <p className="text-sm text-muted-foreground">此管理组件尚未支持 {names[module]}，请升级组件。</p>}
      {status?.bound && view && !view.installed && <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border/70 bg-card p-4 shadow-xs">
        <h3 className="text-sm font-semibold">{module === "pm" ? "尚未启用" : "尚未安装"}</h3>
        <Button className="min-h-11" disabled={!writable} onClick={() => { void run(install) }}>{module === "pm" ? `启用${names.pm}` : `安装 ${names[module]}`}</Button>
      </div>}
      {status?.bound && view?.installed && <>
        {module === "pm" ? <PmPanel refreshes={refresh.count} key={`${node}/${status.lifecycle?.id ?? ""}/${pmOpening?.seq ?? ""}`} node={selectedName} nodeId={node} live={Boolean(status.online && !fetchError)} snapshot={status.snapshot} view={view} writable={writable} accessWritable={accessWritable} busy={busy} feedback={feedback} refreshing={Boolean(record?.loading)} onDirtyChange={reportPmDirty} run={run} submit={(action, payload, revision, intent, tracked) => submit(action, payload, revision, intent, "pm", undefined, tracked)} operations={status.operations} uncertain={record?.uncertain?.id} retrying={record?.retrying} opening={pmOpening} alerts={alerts} /> : <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-xs font-medium text-muted-foreground">{module === "fw" ? "转发规则" : "实例"} · <span className="tnum">{view.resources.length}</span></span><Button className="min-h-10 shadow-xs" disabled={!writable} aria-expanded={!!form && !editing} onClick={event => { void edit(undefined, event.currentTarget) }}><Plus aria-hidden="true" />{`新增${module === "fw" ? "转发规则" : "实例"}`}</Button></div>
          {form && (!editing || !view.resources.some(item => item.port === editPort)) && formPanel}
          {view.resources.map(item => <div key={item.port} data-testid={`instance-${item.port}`} className="space-y-2.5 rounded-xl border border-border/80 bg-card p-3.5 shadow-xs transition-colors hover:border-border">
            <div className="flex flex-wrap items-center justify-between gap-3"><div className="min-w-0">{(() => {
              const state = status.online ? view.runtime?.[String(item.port)] ?? "unknown" : ""
              const link = pmLink(item, true)
              return <div className="flex flex-wrap items-center gap-2">
                <strong className="break-all font-semibold">{item.name}</strong>
                <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs ${state === "active" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}><span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${runtimeDots[state] ?? "bg-muted-foreground/40"}`} />{state ? runtimeLabels[state] ?? runtimeLabels.unknown : "运行状态待确认"}</span>
                {module === "fw" ? (
                  <span className="rounded-md bg-muted/60 px-2 py-0.5 font-mono text-xs tnum text-muted-foreground">{item.port} → {item.target_host}:{item.target_port} · TCP/UDP</span>
                ) : (
                  <span className="rounded-md bg-muted/60 px-2 py-0.5 font-mono text-xs tnum text-muted-foreground">
                    {item.public_port && item.public_port !== item.port ? `公网 ${item.public_port} → ${item.port}` : `端口 ${item.port}`}
                  </span>
                )}
                {link && <span className="text-xs text-muted-foreground">{link}</span>}
              </div>
            })()}</div><div className="flex flex-wrap gap-1.5">
              {(module === "snell" || module === "sb") && <Button variant="outline" size="sm" disabled={busy || configLoading !== null || !!active || !!fetchError || !!settingsError || status.snapshot?.blocked || view.blocked} aria-expanded={configurationAvailable && clientConfig?.port === item.port} aria-busy={configLoading === item.port} onClick={() => { void showConfiguration(item.port) }}><Eye className="size-3.5" />{configLoading === item.port ? "读取中…" : configurationAvailable && clientConfig?.port === item.port ? "收起详情" : "详情"}</Button>}
              {module === "fw" && <Button variant="outline" size="sm" disabled={!writable} onClick={() => { void run(async () => {
                const target = `${item.target_host}:${item.target_port}`
                setChecks(previous => ({ ...previous, [item.port]: { target } }))
                try { await submit("check", { port: item.port }, undefined, undefined, "fw", undefined, id => setChecks(previous => ({ ...previous, [item.port]: { target, id } }))) }
                catch (failure) { if (!(failure instanceof UnconfirmedOperation)) setChecks(previous => ({ ...previous, [item.port]: { target, error: String(failure) } })) }
              }) }}>{checks[item.port]?.target === `${item.target_host}:${item.target_port}` && !checks[item.port].error && (!checks[item.port].id || status.operations?.some(operation => operation.id === checks[item.port].id && ["queued", "delivered"].includes(operation.status))) ? "正在测试…" : "测试目标 TCP"}</Button>}
              <Button variant="outline" size="sm" disabled={!writable} aria-expanded={!!form && editPort === item.port} onClick={event => { void edit(item, event.currentTarget) }}><Pencil className="size-3.5" />{form && editPort === item.port ? "收起编辑" : "编辑"}</Button>
              <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive" disabled={!canDelete(item.port)} onClick={() => { void run(() => remove(item)) }}><Trash2 className="size-3.5" />删除</Button>
            </div></div>
            {module === "fw" && checks[item.port] && (() => {
              const check = checks[item.port]
              if (check.target !== `${item.target_host}:${item.target_port}`) return null
              const operation = status.operations?.find(operation => operation.id === check.id)
              if (!check.error && (!operation || ["queued", "delivered"].includes(operation.status)) && !(check.id && record?.uncertain?.id === check.id) && !notice && (busy || operation)) return null
              const failed = !!check.error || ["rejected", "rolled_back", "expired", "cancelled"].includes(operation?.status ?? "")
              return <p role={failed ? "alert" : "status"} className={`rounded-lg bg-muted/45 px-3 py-2 text-xs ${serviceFeedbackClass(check.error ? "failed" : operation?.status ?? "pending", "check")}`}>{check.error || (operation && !["queued", "delivered"].includes(operation.status) ? operation.message || labels[operation.status] : (check.id && record?.uncertain?.id === check.id) || notice ? "测试结果尚未确认，请刷新核实。" : check.id && !operation && !busy ? "未确认测试结果，请重新测试。" : "正在测试目标 TCP…")}</p>
            })()}
            {form && editPort === item.port && formPanel}
            {instanceDetail(item)}
          </div>)}
          {!view.resources.length && <p className="rounded-xl border border-dashed border-border/80 bg-card/50 p-6 text-center text-sm text-muted-foreground">{module === "fw" ? "暂无转发规则" : "暂无实例"}</p>}
        </div>}
      </>}
    </div>
    <OperationHistory status={status} />
    {confirmation}
  </div>
}

async function requestUninstall(node: number, name: string, status: Status | undefined, scope: Module | "all", resume: boolean, onSubmitted: (operation: string) => void, reload: () => Promise<void>, confirm: ReturnType<typeof useServiceConfirmation>["confirm"], onUncertain: (request: UncertainRequest) => void) {
  if (!status?.bound || !status.online || !status.compatible) throw new Error("节点离线或组件版本不一致，请上线并升级组件后重试。")
  if (resume && (!status.lifecycle || status.lifecycle.scope !== scope)) throw new Error("卸载进度已更新，请刷新后重试。")
  const target = scope === "all" ? "全部受管业务、配置和管理组件"
    : scope === "pm" ? "端口规则、计数和运行环境" : `${names[scope]} 全部实例、关联受管流量统计规则及核心`
  const realmImpact = scope === "pm" ? undefined : { node, module: scope === "all" ? undefined : scope }
  if (!await confirm(`${resume ? "继续" : "确认"}卸载「${name}」的${target}？已删除内容不会自动恢复。监控探针将保留。`, { destructive: true, label: resume ? "继续卸载" : "确认卸载", expectedName: scope === "all" && !resume ? name : undefined, realmImpact })) return
  const id = resume ? status.lifecycle!.id : crypto.randomUUID().replaceAll("-", "")
  const revisions = Object.fromEntries(modules.map(module => [module, moduleView(status, module)?.revision ?? ""]))
  const request: UncertainRequest = { id, kind: "lifecycle", attempt: resume ? status.lifecycle!.attempt : undefined, body: JSON.stringify({ id, scope, revisions, resume, ...(resume ? { attempt: status.lifecycle!.attempt } : {}) }) }
  try {
    const result = await api<{ lifecycle: Status["lifecycle"] }>(`/management/${node}/lifecycle`, { method: "POST", signal: AbortSignal.timeout(15_000), body: request.body })
    if (!result?.lifecycle || !requestObserved({ ...status, lifecycle: result.lifecycle }, request)) throw new ApiError(200, "卸载回执无法核实")
    if (request.attempt !== undefined && result.lifecycle.attempt <= request.attempt && !lifecycleActive(result.lifecycle)) { await reload(); return }
  } catch (error) {
    if (uncertainRequest(error)) {
      onUncertain(request)
      onSubmitted(id)
      await reload()
      throw new UnconfirmedOperation()
    }
    throw error
  }
  onSubmitted(id)
  return id
}

function LifecycleProgress({ status, busy, fetchError, resume }: { status?: Status; busy: boolean; fetchError: boolean; resume: () => void }) {
  const lifecycle = status?.lifecycle
  if (!lifecycle || lifecycle.status === "succeeded") return null
  return <div className="space-y-2 rounded-xl border border-border/70 bg-card p-3.5 shadow-xs" role="status" data-testid="lifecycle-progress"><h3 className={`text-sm font-medium ${serviceFeedbackClass(lifecycle.status, "uninstall")}`}>{lifecycleLabels[lifecycle.status] ?? "卸载结果待确认"} · {lifecycle.scope === "all" ? "此节点全部受管服务" : names[lifecycle.scope]}</h3><p className={`text-sm ${serviceFeedbackClass(lifecycle.status, "uninstall")}`}>{lifecycle.message}</p>{["paused", "interrupted"].includes(lifecycle.status) && <><p className="text-xs text-muted-foreground">已完成步骤保留，不会自动恢复已删除业务。请先排除错误；失联不代表卸载成功。</p>{lifecycle.status === "paused" || lifecycle.underlying_status === "paused" ? <Button variant="outline" disabled={busy || fetchError || !status?.online || !status.bound || !status.compatible} onClick={resume}>继续卸载</Button> : <p className="text-xs text-muted-foreground">等待节点恢复连接后核实进度；请勿重复发起卸载。</p>}</>}</div>
}

function OperationHistory({ status }: { status?: Status }) {
  const count = (status?.operations?.length ?? 0) + (status?.lifecycle ? 1 : 0)
  if (!count) return null
  return <details className="space-y-2.5 border-t border-border/60 pt-3" data-testid="operation-history"><summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">节点操作记录 · <span className="tnum">{count}</span> 条</summary>
    {status?.lifecycle && <div className="space-y-1 rounded-xl bg-muted/40 p-3 text-sm" data-testid="lifecycle-history"><p className={serviceFeedbackClass(status.lifecycle.status, "uninstall")}>{lifecycleLabels[status.lifecycle.status] ?? "卸载结果待确认"} · {status.lifecycle.scope === "all" ? "此节点全部受管服务" : names[status.lifecycle.scope]}</p><p className="text-xs text-muted-foreground">{status.lifecycle.message}</p></div>}
    {status?.operations?.map(operation => <OperationRow key={operation.id} operation={operation} />)}
  </details>
}

export function NodeManagement({ node: target, record, refresh, onEnrolling, notice, enabled, settingsError, onSubmitted, onUncertain, onClose, onEnrolled, restoreFocus, reload, read }: { node: Node; record?: NodeStatus; refresh: ManualRefresh; onEnrolling: (waiting: boolean) => void; notice?: string; enabled: boolean | null; settingsError: string; onSubmitted: (operation: string) => void; onUncertain: (request: UncertainRequest) => void; onClose: () => void; onEnrolled: (id: number) => void; restoreFocus: () => void; reload: (manual?: boolean) => Promise<void>; read: (id: number) => Promise<void> }) {
  const { confirm, confirmation, confirmationFor } = useServiceConfirmation()
  const node = target.id
  const selectedName = target.name
  const status = record?.status
  const fetchError = record?.error ?? ""
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [command, setCommand] = useState("")
  // Until when the shown command is watched for: its code's ten minutes, on this browser's clock.
  const [deadline, setDeadline] = useState(0)
  const [expired, setExpired] = useState(false)
  const [submittedLifecycle, setSubmittedLifecycle] = useState("")
  const [bindingCheck, setBindingCheck] = useState(false)
  const [busy, setBusy] = useState(false)
  const [seenRefresh, setSeenRefresh] = useState(refresh.count)
  if (refresh.count !== seenRefresh) {
    setSeenRefresh(refresh.count)
    setError("")
    const { before } = refresh
    if (!bindingCheck && (!submittedLifecycle || (before?.lifecycle?.id === submittedLifecycle && !lifecycleActive(before.lifecycle)))) { setMessage(""); setSubmittedLifecycle("") }
  }
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const active = bindingCheck || !!record?.retrying || !!record?.uncertain || lifecycleActive(status?.lifecycle) || status?.operations?.some(operation => ["queued", "delivered"].includes(operation.status))
  const blocked = status?.snapshot?.blocked || Object.values(status?.snapshot?.modules ?? {}).some(view => view.blocked)
  const writable = enabled && !settingsError && !fetchError && status?.bound && status.online && status.compatible && !active && !blocked && !busy
  // `close`: once the node is no longer bound the panel has nothing left to do, so it
  // closes and the card follows the list's filter.
  async function run(action: () => Promise<void | false>, close = false) {
    if (running.current) return
    running.current = true; setBusy(true); setError(""); setMessage(""); setSubmittedLifecycle("")
    try { const done = await action() !== false; if (close || mounted.current) await reload(); if (mounted.current && close && done) { onClose(); requestAnimationFrame(restoreFocus) } }
    catch (failure) {
      if (close && uncertainRequest(failure)) {
        if (mounted.current) { setBindingCheck(true); setMessage("撤销结果尚未确认，正在核实。") }
        await reload()
      } else if (mounted.current && !(failure instanceof UnconfirmedOperation)) setError(String(failure))
    } finally { running.current = false; if (mounted.current) setBusy(false) }
  }
  useEffect(() => {
    if (!bindingCheck || busy || record?.loading || fetchError || !status) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setBindingCheck(false)
      if (!status.bound && !lifecycleActive(status.lifecycle)) { onClose(); requestAnimationFrame(restoreFocus) }
      else setMessage(status.bound ? "撤销结果未确认，节点仍显示已绑定；请核实后再操作。" : "操作结果未确认，仍有待确认的卸载任务；请核实后再操作。")
    })
    return () => { cancelled = true }
  }, [bindingCheck, busy, record?.loading, fetchError, status, onClose, restoreFocus])
  async function uninstall(resume = false) {
    const operation = await requestUninstall(node, selectedName, status, resume ? status!.lifecycle!.scope : "all", resume, onSubmitted, reload, (message, options) => confirm(message, { ...options, placement: resume ? "lifecycle" : "uninstall" }), onUncertain)
    if (operation && mounted.current) { setSubmittedLifecycle(operation); setMessage("卸载请求已提交；以节点实际确认结果为准。") }
  }
  // While the command is shown, the binding it makes is picked up without a manual refresh.
  const reported = !!status?.bound && !!status.online && !!status.snapshot
  // Closing now would lose the command and stop watching for the node to report.
  const waiting = !!command && !expired && !reported
  useEffect(() => {
    onEnrolling(waiting)
    return () => onEnrolling(false)
  }, [waiting, onEnrolling])
  useEffect(() => {
    if (!command || reported || expired) return
    const timer = setInterval(() => { if (Date.now() < deadline) void read(node); else { setExpired(true); clearInterval(timer) } }, 5000)
    return () => clearInterval(timer)
  }, [command, reported, expired, deadline, node, read])
  // Once per command: the list may be switched back by hand while this panel stays open.
  const enrolledBy = useRef("")
  useEffect(() => {
    if (!command || !reported || enrolledBy.current === command) return
    enrolledBy.current = command
    onEnrolled(node)
  }, [command, reported, node, onEnrolled])
  async function enroll() {
    const started = Date.now()
    const data = await api<{ site: string; node: number; enrollment: string }>(`/management/${node}/enrollment`, { method: "POST" })
    const server = data.site.replace(/\/$/, "")
    if (!mounted.current) return
    // The hub's enroll.sh checks install.py against its digest; the code is an argument, never in the URL.
    setCommand(`curl -fsS ${quote(server + "/management-files/enroll.sh")} | sh -s -- ${data.enrollment}`)
    setExpired(false)
    setDeadline(started + 600_000)
  }
  return <InlinePanel title={`${selectedName} · 节点管理`} description="此节点的管理绑定、卸载进度和授权管理" testId="node-management-panel" busy={busy} onClose={() => { onClose(); requestAnimationFrame(restoreFocus) }} footer={<Button variant="outline" disabled={busy || record?.loading} onClick={() => { void reload(true) }}>{record?.loading ? "正在刷新…" : "刷新此节点"}</Button>}>
    <div className="space-y-5" data-testid="node-maintenance" data-node-id={node}>
      {record?.refreshed && !record.loading && !fetchError && !settingsError && <p role="status" className={`text-sm ${serviceFeedbackClass("succeeded", "refresh")}`}>配置已刷新</p>}
      {error && <p role="alert" className="text-sm text-destructive">操作失败：{error}</p>}
      {fetchError && <p role="alert" className="text-sm text-destructive">配置读取失败：{fetchError} · 刷新成功后才能继续操作。</p>}
      {settingsError && <p role="alert" className="text-sm text-destructive">管理设置读取失败：{settingsError}</p>}
      {notice && <p role="status" className={`text-sm ${serviceFeedbackClass("warning")}`}>{notice}</p>}
      {message && !(submittedLifecycle && status?.lifecycle?.id === submittedLifecycle && status.lifecycle.status === "succeeded") && <p role="status" className={`text-sm ${serviceFeedbackClass(message === "安装命令已复制" ? "succeeded" : "pending")}`}>{message}</p>}
      {confirmation}
      <dl className="space-y-2.5 rounded-xl bg-muted/45 p-3.5 text-sm"><div className="flex justify-between gap-3"><dt className="text-muted-foreground">节点地址</dt><dd className="min-w-0 break-all font-mono tnum">{target.ipv4 || target.ip || target.hostname || "暂无地址"}</dd></div><div className="flex justify-between gap-3"><dt className="text-muted-foreground">管理绑定</dt><dd>{!status ? "正在读取…" : status.bound ? "已绑定" : "未绑定"}</dd></div><div className="flex justify-between gap-3"><dt className="text-muted-foreground">状态</dt><dd>{fetchError ? "读取失败" : !status ? "正在读取…" : !status.bound ? "未接入" : status.online ? "上次读取在线" : "上次读取离线"}</dd></div>{status?.last_seen ? <div className="flex flex-wrap justify-between gap-3 text-xs"><dt className="text-muted-foreground">组件最后通信</dt><dd className="tabular-nums">{new Date(status.last_seen * 1000).toLocaleString()}</dd></div> : null}</dl>
      <LifecycleProgress status={status} busy={busy || bindingCheck || !!record?.uncertain || !!record?.retrying} fetchError={!!fetchError || !!settingsError} resume={() => { void run(() => uninstall(true)) }} />
      {confirmationFor("lifecycle")}
      {status && !status.bound && <div className="space-y-3"><p className="text-xs text-muted-foreground">重新接入请在 VPS 运行 nodehelm rebind，输入后台地址和命令末尾的接入码。</p><Button disabled={!enabled || !!settingsError || !!fetchError || busy || !!active} onClick={() => { void run(enroll) }}>{expired ? "重新生成命令" : "安装并接入此节点"}</Button></div>}
      {command && !expired && !status?.bound && !active && <div className="space-y-3"><p className="text-sm">在目标 VPS 以 root 执行。一次性命令 10 分钟内有效，请勿分享。需 Python 3.10+、curl、sha256sum 和 systemd。</p><pre className="max-h-72 overflow-auto rounded bg-muted p-3 text-xs">{command}</pre><Button variant="outline" onClick={() => { void run(async () => { if (Date.now() >= deadline) { setExpired(true); return } await navigator.clipboard.writeText(command); if (mounted.current) setMessage("安装命令已复制") }) }}>复制命令</Button></div>}
      {status?.bound && <>
        {!!status.last_seen && (!status.compatible || status.component_current === false) && (
          <p role={status.compatible ? "status" : "alert"} className={status.compatible ? "text-xs text-muted-foreground" : "text-sm text-destructive"} data-testid="component-outdated">
            {status.compatible ? "组件版本不同或未知。" : "管理组件与后台版本不一致。"}升级后台后，以 root 在 VPS 执行 <code className="break-all">nodehelm upgrade</code> <Button type="button" variant="outline" size="xs" onClick={() => copy("nodehelm upgrade")}>复制</Button>
          </p>
        )}
        <div className="space-y-3 border-t pt-4"><Button variant="outline" className="text-destructive" disabled={!writable} onClick={() => { void run(() => uninstall()) }}>全部卸载此节点</Button>{confirmationFor("uninstall")}{!status.online && <p className="text-sm text-muted-foreground">节点离线，无法执行卸载；已有请求保持未确认，恢复在线后继续。</p>}</div>
        <details className="space-y-3 border-t pt-3"><summary className="cursor-pointer text-sm text-muted-foreground">紧急撤销授权</summary><p className="text-xs text-muted-foreground">仅撤销管理凭据，保留业务服务。</p><Button variant="outline" className="text-destructive" disabled={busy || !!active || !!fetchError || !!settingsError} onClick={() => { void run(async () => { if (!await confirm(`撤销 ${selectedName} 的管理绑定？业务服务保留，重新接入时在 VPS 运行 nodehelm rebind。`, { destructive: true })) return false; await api(`/management/${node}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) }) }, true) }}>撤销管理绑定</Button></details>
      </>}
      {status?.abandonable && <details className="space-y-3 border-t pt-3" data-testid="abandon-node"><summary className="cursor-pointer text-sm text-muted-foreground">节点已不存在？</summary><p className="text-xs text-muted-foreground">此节点已离线超过 10 分钟。仅在 VPS 已销毁、已重装或确定不再恢复时使用：后台放弃待确认的任务和卸载进度并撤销授权。此操作不会清理 VPS 上的任何内容；若 VPS 之后恢复，在本机运行 nodehelm rebind 重新接入。</p><Button variant="outline" className="text-destructive" disabled={busy || !!fetchError || !!settingsError} onClick={() => { void run(async () => { if (!await confirm(`放弃对 ${selectedName} 的管理？此操作不清理 VPS 上的内容。`, { destructive: true, expectedName: selectedName })) return false; await api(`/management/${node}/abandon`, { method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify({ name: selectedName }) }) }, true) }}>确认节点已失效</Button></details>}
      <OperationHistory status={status} />
    </div>
  </InlinePanel>
}

function ClientConfiguration({ text }: { text: string }) {
  const [copyStatus, setCopyStatus] = useState("")
  const [copying, setCopying] = useState(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  async function copy() {
    setCopying(true); setCopyStatus("")
    try {
      await navigator.clipboard.writeText(text)
      if (mounted.current) setCopyStatus("配置已复制")
    } catch {
      if (mounted.current) setCopyStatus("复制失败，请选中配置文本手动复制。")
    } finally { if (mounted.current) setCopying(false) }
  }
  return <div className="space-y-2.5 rounded-xl border border-border/60 bg-muted/45 p-3.5" data-testid="client-configuration">
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-medium text-foreground">客户端配置 / 分享链接</span>
      <Button variant="outline" size="xs" disabled={copying} onClick={() => { void copy() }}>{copying ? "正在复制…" : copyStatus === "配置已复制" ? "已复制" : "复制"}</Button>
    </div>
    <pre tabIndex={0} aria-label="客户端配置内容" className="min-w-0 select-all whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-foreground">{text}</pre>
    {copyStatus && copyStatus !== "配置已复制" && <p role="alert" className="text-xs text-destructive">{copyStatus}</p>}
  </div>
}

function OperationRow({ operation: o }: { operation: NonNullable<Status["operations"]>[number] }) {
  return <div className="space-y-1 rounded-xl border border-border/60 bg-card p-3 text-sm shadow-xs"><span className={`font-medium ${serviceFeedbackClass(o.status, o.action)}`}>{o.module ? names[o.module as Module] ?? o.module : "历史任务"}{o.action ? ` · ${actionLabels[o.action] ?? o.action}` : ""} · {labels[o.status] ?? o.status}</span><p className={serviceFeedbackClass(o.status, o.action)}>{o.message || "请等待管理组件核实，勿重复执行。"}</p><p className="break-all text-xs tnum text-muted-foreground">{new Date(o.created * 1000).toLocaleString()} · {o.id}</p></div>
}

/** The panel's header row: module, core version and its maintenance, with the
 *  read time and refresh passed in as `tools`. */
function CorePanel({ node, module, view, writable, expanded, toggle, run, submit, uninstall, tools, uninstallConfirmation }: {
  node: string
  tools: ReactNode
  uninstallConfirmation: ReactNode
  module: Module
  view: Snapshot
  writable: boolean
  expanded: boolean
  toggle: () => void
  run: (action: () => Promise<void>) => Promise<void>
  submit: (action: CoreAction, payload: object) => Promise<void>
  uninstall: () => void
}) {
  const { confirm, confirmation, confirmationFor } = useServiceConfirmation()
  const [selectedVersion, setSelectedVersion] = useState("")
  const core = view.core

  const version = core?.candidates.includes(selectedVersion) ? selectedVersion : core?.candidates[0]
  const previous = core?.previous_version
  const title = names[module]
  function maintain(action: CoreAction, target?: string) {
    void run(async () => {
      const detail = target
        ? `${core?.version} → ${target}。本模块运行中的全部实例将重启，连接会短暂中断。`
        : "将删除本后台安装的核心或规则运行环境。请先清理所有实例、转发规则及相关流量统计规则。"
      if (!await confirm(`在 ${node} 对 ${title} 执行「${actionLabels[action]}」？${detail}`, { label: actionLabels[action], placement: action === "core_rollback" ? "maintenance" : undefined })) return
      await submit(action, target ? { version: target } : {})
    })
  }

  const Icon = moduleIcons[module]
  const summary = module === "pm" ? "" : !core ? "升级管理组件后可查看和维护此模块的核心。"
    : `核心 ${core.version ?? "未知"} · ${version ? `可升级到 ${version}` : core.version ? "已是最新" : "请在 VPS 核实核心文件及版本"}`
  return <div className="space-y-3" data-testid="core-maintenance">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5"><span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon aria-hidden="true" className="size-4" /></span><h2 className="font-semibold tracking-tight">{title}</h2>{summary && <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs tnum text-muted-foreground">{summary}</span>}</div>
      <div className="flex flex-wrap items-center gap-2">
        {tools}
        {module !== "pm" && version && <>
          {core!.candidates.length > 1 && <select aria-label="可信升级版本" className="h-9 rounded-md border border-input bg-card px-2.5 text-sm shadow-xs" value={version} disabled={!writable} onChange={e => setSelectedVersion(e.target.value)}>{core!.candidates.map(v => <option key={v} value={v}>{v}</option>)}</select>}
          <Button variant="outline" className="min-h-11 border-primary/35 text-primary hover:bg-primary/10 hover:text-primary" disabled={!writable} onClick={() => maintain("core_upgrade", version)}>升级核心</Button>
        </>}
        {core && <Button variant="ghost" className="min-h-11" aria-expanded={expanded} disabled={!!confirmation || !!confirmationFor("maintenance") || !!uninstallConfirmation} onClick={toggle}>{expanded ? "收起维护" : "模块维护"}</Button>}
      </div>
    </div>
    {confirmation}
    {expanded && <div className="space-y-3 rounded-xl border border-border/70 bg-card p-3.5 shadow-xs"><div className="flex flex-wrap gap-2">
      {previous && <Button variant="outline" disabled={!writable} onClick={() => maintain("core_rollback", previous)}>回退至 {previous}</Button>}
      <Button variant="outline" disabled={!writable} onClick={uninstall}>卸载 {title}</Button>
    </div>
    {confirmationFor("maintenance")}{uninstallConfirmation}
    {view.resources.length > 0 && <p className="text-sm text-muted-foreground">{module === "pm" ? "卸载会删除端口规则、计数和运行环境。" : "卸载会先删除此模块的实例，再清理关联流量统计规则和计数，最后移除核心。"}</p>}
    </div>}
  </div>
}

/** "同时启用流量统计" in the new-instance form. The rule takes the instance's
 *  port and name, and is applied once the instance runs. */
function PmOption({ port, name, blocked, draft, busy, alerts, onChange, enable, canEnable }: { enable?: () => void; canEnable: boolean; port: number; name: string; blocked: string; draft: PmDraft | null; busy: boolean; alerts: boolean; onChange: (draft: PmDraft | null) => void }) {
  const on = !!draft
  return <div className="space-y-3 text-sm">
    {enable ? (
      <div className="rounded-xl bg-muted/45 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <span className="text-sm text-muted-foreground">{names.pm}未启用</span>
          <Button type="button" variant="outline" size="sm" disabled={busy || !canEnable} onClick={enable}>启用{names.pm}</Button>
        </div>
      </div>
    ) : (
      <label className="flex items-center gap-2.5 rounded-xl bg-muted/45 p-3.5 font-medium"><input type="checkbox" className="size-4 accent-primary" disabled={busy || (!on && !!blocked)} checked={on} onChange={event => onChange(event.target.checked ? newPmDraft(port, name) : null)} /><span>同时启用流量统计</span>{blocked && <span className="text-xs font-normal text-muted-foreground">（{blocked}）</span>}</label>
    )}
    {on && <PmFields form={draft} setForm={onChange} busy={busy} alerts={alerts} />}
  </div>
}
