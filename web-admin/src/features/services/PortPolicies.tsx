import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { bytes } from "@/lib/format"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Pencil, Plus, RotateCcw, Trash2 } from "lucide-react"
import { InlinePanel, useServiceConfirmation } from "./ServiceInteractions"
import { type ApplyIntent, type PmDraft, type PmPolicy, type PmUsage, type RootSnapshot, type Snapshot, type Status, names, pmAlerts, pmProvinces, pmTrafficBars, type PmTrafficHour, type PmTrafficBar, gb, pmDraft, newPmDraft, pmPayload, pmUsed, pmCutsOff, pmAlarmChange, pmWarnChange, ipThresholdMax, ipThresholds, readManagement } from "./model"

function sameProvinces(first: string[], second: string[]) {
  return first.length === second.length && first.every(province => second.includes(province))
}

export function PmPanel({ refreshes, node, nodeId, snapshot, view, operations, uncertain, retrying, live, writable, accessWritable, busy, feedback, refreshing, onDirtyChange, run, submit, opening, alerts = true }: {
  refreshes: number
  node: string
  nodeId: number
  alerts?: boolean
  /** Opened from an instance row: show its rule, or add one for its port, with a kept draft if any. */
  opening?: { port: number; draft?: PmDraft; seq: number }
  snapshot?: RootSnapshot
  view?: Snapshot
  operations?: Status["operations"]
  uncertain?: string
  retrying?: boolean
  live: boolean
  writable: boolean
  accessWritable: boolean
  busy: boolean
  feedback: ReactNode
  refreshing: boolean
  onDirtyChange: (dirty: boolean) => void
  run: (action: () => Promise<void>) => Promise<void>
  submit: (action: string, payload: object, revision?: string, intent?: ApplyIntent, onTracked?: (id: string, uncertain?: boolean) => void) => Promise<void>
}) {
  const { confirm, discard, confirmation } = useServiceConfirmation()
  const rules = view?.resources as PmPolicy[] | undefined
  const businesses = (["snell", "sb", "fw"] as const).flatMap(module => {
    const state = module === "snell" ? snapshot : snapshot?.modules?.[module]
    return state?.resources.map(item => ({ port: item.port, name: item.name, module, active: state.runtime?.[String(item.port)] === "active" })) ?? []
  })
  const eligible = businesses.filter(item => item.port >= 1024 && item.active)
  const candidates = eligible.filter(resource => !rules?.some(rule => rule.port === resource.port))
  function draftFor(item?: PmPolicy, port = candidates[0]?.port, draft?: PmDraft) {
    if (item) return pmDraft(item)
    if (draft) return draft
    const candidate = candidates.find(candidate => candidate.port === port)
    return candidate ? newPmDraft(candidate.port, candidate.name || "端口监控") : null
  }
  // Opened from an instance row: an existing rule is only scrolled to, a missing one starts its form.
  const [start] = useState(() => {
    if (!opening || rules?.some(item => item.port === opening.port)) return { form: null, editing: false, notice: "" }
    const form = view?.installed ? draftFor(undefined, opening.port, opening.draft) : null
    return { form, editing: false, notice: form ? "" : `端口 ${opening.port} 暂不能添加流量统计规则：实例需在运行中。` }
  })
  const openedRule = useRef<HTMLDivElement | null>(null)
  // After the page's own scroll to the module area, which is queued first.
  useEffect(() => {
    const frame = requestAnimationFrame(() => openedRule.current?.scrollIntoView({ block: "nearest", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" }))
    return () => cancelAnimationFrame(frame)
  }, [])
  const [form, setForm] = useState<PmDraft | null>(start.form)
  const [provinceDraft, setProvinceDraft] = useState<{ selected: string[]; initial: string[] } | null>(null)
  const [revision, setRevision] = useState(start.form ? view?.revision ?? "" : "")
  const [editing, setEditing] = useState(start.editing)
  const [initialForm, setInitialForm] = useState(start.form && !opening?.draft ? JSON.stringify(start.form) : "")
  const [draftNotice, setDraftNotice] = useState(start.notice)
  const [seenRefresh, setSeenRefresh] = useState(refreshes)
  if (refreshes !== seenRefresh) { setSeenRefresh(refreshes); setDraftNotice("") }
  const [pending, setPending] = useState<{ id: string; uncertain?: boolean } | null>(null)
  const formTrigger = useRef<HTMLElement | null>(null)
  const accessProvinces = view?.access_provinces
  const legacyProvinces = view?.provinces
  const provincesDirty = !!provinceDraft && !sameProvinces(provinceDraft.selected, provinceDraft.initial)
  const accessChanged = !!provinceDraft && !!accessProvinces && !sameProvinces(provinceDraft.selected, accessProvinces)
  const clearingLegacy = !!provinceDraft && !provinceDraft.selected.length && !accessProvinces?.length && !!legacyProvinces?.length
  const retryingAccess = !accessChanged && !!accessProvinces?.length && view?.access_ready === false
  const saveAccess = accessWritable && (accessChanged || clearingLegacy || retryingAccess)
  const dirty = provincesDirty || (form !== null && JSON.stringify(form) !== initialForm)
  const draftStale = (form !== null || provinceDraft !== null) && revision !== view?.revision
  const portUnavailable = form !== null && !editing && !candidates.some(candidate => candidate.port === form.port)
  const formBusy = busy || pending !== null
  useLayoutEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange(false), [onDirtyChange])
  useEffect(() => {
    if (!pending) return
    const operation = operations?.find(operation => operation.id === pending.id)
    const finished = operation && !["queued", "delivered"].includes(operation.status)
    // Recovery can release an unconfirmed request after checking it has no task.
    const released = !operation && pending.uncertain && !busy && !retrying && uncertain !== pending.id
    if (!finished && !released) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      if (operation?.status === "succeeded") {
        setForm(null)
        setProvinceDraft(null)
      }
      setPending(null)
    })
    return () => { cancelled = true }
  }, [pending, operations, uncertain, busy, retrying])

  function loadDraft(item?: PmPolicy) {
    const next = draftFor(item)
    if (!next) return
    setProvinceDraft(null)
    setEditing(!!item)
    setRevision(view?.revision ?? "")
    setInitialForm(JSON.stringify(next)); setForm(next); setDraftNotice("")
  }

  async function edit(item?: PmPolicy, trigger?: HTMLElement) {
    if (formBusy) return
    if (form && editing === !!item && (!item || form.port === item.port)) { await closeForm(); return }
    if (await discard(dirty)) { formTrigger.current = trigger ?? null; loadDraft(item) }
  }
  function loadProvinces() {
    if (!view || !accessProvinces) return
    const selected = accessProvinces.length ? accessProvinces : legacyProvinces ?? []
    setForm(null)
    setProvinceDraft({ selected, initial: selected })
    setRevision(view.revision)
    setDraftNotice("")
  }
  async function editProvinces(trigger: HTMLElement) {
    if (formBusy || !accessWritable) return
    if (provinceDraft) { await closeForm(); return }
    if (await discard(dirty)) { formTrigger.current = trigger; loadProvinces() }
  }
  function restoreFocus() { if (formTrigger.current?.isConnected) formTrigger.current.focus({ preventScroll: true }) }
  async function closeForm() {
    if (!formBusy && await discard(dirty)) {
      setForm(null)
      setProvinceDraft(null)
      requestAnimationFrame(restoreFocus)
    }
  }
  async function reloadDraft() {
    if (formBusy || !view || (!form && !provinceDraft) || !await confirm("重新载入最新配置将替换当前草稿，是否继续？", { label: "重新载入" })) return
    if (provinceDraft) { loadProvinces(); return }
    if (!form) return
    const latest = editing ? rules?.find(item => item.port === form.port) : undefined
    if (editing && !latest) { setForm(null); setDraftNotice("该流量统计规则已被删除，草稿已关闭。") }
    else if (!editing && !candidates.length) { setForm(null); setDraftNotice("暂无可用业务端口，草稿已关闭。") }
    else loadDraft(latest)
  }

  const staleNotice = draftStale && !pending && <div role="alert" className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/8 p-3 text-sm">
    <p>服务器配置已更新，当前草稿已保留。请先重新载入最新配置，再修改并保存。</p>
    <Button type="button" variant="outline" disabled={formBusy || refreshing || !view || !(provinceDraft ? accessWritable : writable)} onClick={() => { void reloadDraft() }}>重新载入最新配置</Button>
  </div>

  const provinceEditor = provinceDraft && <InlinePanel title="编辑省级白名单" testId="pm-province-editor" busy={formBusy} closable={false} embedded onClose={() => { void closeForm() }}>
    {feedback}
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault()
      if (!saveAccess || formBusy || draftStale) return
      void run(async () => {
        const selected = provinceDraft.selected
        let message = selected.length
          ? `${retryingAccess ? "重新应用" : "应用"}「${node}」的省级白名单，只允许来自${selected.join("、")}的外部来源 IP 连接全部受管 Snell、singbox 和 Realm 端口？未选地区及归属未知的外部来源将被拒绝。`
          : `关闭「${node}」的省级白名单？所有来源将不再受此名单限制。`
        if (clearingLegacy) message = `清除「${node}」保存的旧版省份选择？这将结束该名单的统计豁免，连接限制保持关闭。`
        else if (legacyProvinces?.length) message += "旧版省份名单的统计豁免将结束。"
        const label = clearingLegacy ? "确认清除旧版选择" : selected.length ? "应用白名单" : "确认关闭白名单"
        if (!await confirm(message, { destructive: true, label, realmImpact: selected.length ? { node: nodeId, access: true } : undefined })) return
        await submit("configure", { access_provinces: selected }, revision, undefined, (id, uncertain) => setPending({ id, uncertain }))
      })
    }}>
      {staleNotice}
      <p className="text-xs text-muted-foreground">适用于本节点全部受管 Snell、singbox 和 Realm 端口，含未计量端口。</p>
      <fieldset disabled={!accessWritable || formBusy} className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
        <legend className="sr-only">选择省级地区</legend>
        {pmProvinces.map(province => <label key={province} className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-sm font-medium has-checked:border-primary/45 has-checked:bg-primary/10">
          <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={provinceDraft.selected.includes(province)} onChange={event => {
            const selected = event.target.checked ? [...provinceDraft.selected, province] : provinceDraft.selected.filter(item => item !== province)
            setProvinceDraft({ ...provinceDraft, selected })
          }} />
          <span>{province}</span>
        </label>)}
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" className="min-h-11" disabled={!accessWritable || formBusy || !provinceDraft.selected.length} onClick={() => setProvinceDraft({ ...provinceDraft, selected: [] })}>清空选择</Button>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={formBusy} onClick={() => { void closeForm() }}>取消</Button>
          <Button type="submit" className="min-h-11" disabled={!saveAccess || formBusy || draftStale}>{clearingLegacy ? "清除旧版选择" : retryingAccess ? "重试应用" : !provinceDraft.selected.length && accessProvinces?.length ? "关闭白名单" : "保存白名单"}</Button>
        </div>
      </div>
    </form>
  </InlinePanel>

  // Placed as in the other modules: a new rule under its button, an edited one in its own card.
  const editor = form && <InlinePanel title={editing ? `编辑 · ${rules?.find(rule => rule.port === form.port)?.name ?? form.port}` : "新增流量统计规则"} testId="pm-policy-editor" busy={formBusy} closable={false} embedded={editing} onClose={() => { void closeForm() }}>
      {feedback}
      <form className="space-y-4" onSubmit={e => {
        e.preventDefault()
        if (!writable || formBusy || portUnavailable) return
        void run(async () => {
          if (draftStale) throw new Error("配置已更新，请先重新载入最新配置。")
          const payload = pmPayload(form)
          const warning = pmCutsOff(payload, editing ? view?.usage?.[String(form.port)] : undefined)
          if (warning && !await confirm(`应用到 ${node} 的端口 ${form.port}？${warning}`, { destructive: true, label: "应用规则" })) return
          await submit("apply", payload, revision, editing ? "update" : "create", (id, uncertain) => setPending({ id, uncertain }))
        })
      }}>
        {staleNotice}
        {/* A floated legend is laid out as a grid row inside the shaded box, not across its top edge. */}
        <fieldset disabled={formBusy} className="grid gap-3.5 rounded-xl bg-muted/35 p-3.5 sm:grid-cols-2">
          <legend className="float-left -mb-1 text-xs font-semibold text-muted-foreground sm:col-span-2">基础</legend>
          <label className="grid gap-1.5 text-sm font-medium">业务端口<select aria-label="业务端口" className="block h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm font-normal shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30" disabled={editing} value={form.port} onChange={e => setForm({ ...form, port: Number(e.target.value) })}>
            {editing ? <option value={form.port}>{form.port}</option> : <>
              {portUnavailable && <option value={form.port} disabled>{form.port} · 暂不可用</option>}
              {candidates.map(candidate => <option key={candidate.port} value={candidate.port}>{candidate.port} · {candidate.name}</option>)}
            </>}
          </select></label>
          <label className="grid gap-1.5 text-sm font-medium">名称／备注<Input required maxLength={48} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
        </fieldset>
        <PmFields form={form} setForm={setForm} busy={formBusy} alerts={alerts} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={formBusy} onClick={() => { void closeForm() }}>取消</Button>
          <Button type="submit" className="min-h-11" disabled={!writable || formBusy || draftStale || portUnavailable}>保存并应用</Button>
        </div>
      </form>
    </InlinePanel>

  return <div className="space-y-4">
    {!form && !provinceDraft && feedback}
    {draftNotice && <p role="status" className="text-sm">{draftNotice}</p>}
    <div className="space-y-3">
      {view?.blocked && <p className="text-sm text-destructive">流量统计状态需要在 VPS 核实。规则表确认已缺失时，可由 root 执行 python3 /opt/node-manager/pm.py repair --confirm-checkpoint-loss，从最近的持久检查点重建。</p>}
      {form && !view?.installed && editor}
      {!view ? <p>此管理组件尚未上报「{names.pm}」状态。绑定并升级组件后可配置。</p> :
        !view.installed ? <p className="text-sm text-muted-foreground">请先启用「{names.pm}」。</p> : <>
          <section aria-labelledby="pm-access-title" data-testid="pm-province-whitelist" className="min-w-0 space-y-3 rounded-xl border border-border/80 bg-card p-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 id="pm-access-title" className="text-sm font-semibold">节点省级白名单</h3>
              {accessProvinces && <Button type="button" variant="outline" className="min-h-10" disabled={!accessWritable || formBusy} aria-label={provinceDraft ? "收起编辑" : "设置省级白名单"} aria-expanded={provinceDraft !== null} onClick={event => { void editProvinces(event.currentTarget) }}><Pencil aria-hidden="true" />{provinceDraft ? "收起" : "设置"}</Button>}
            </div>
            {accessProvinces
              ? <p className="text-sm">{accessProvinces.length ? `${live && view.access_ready ? "仅允许" : "已选地区"} ${accessProvinces.join("、")}` : <span className="text-muted-foreground">未启用</span>}</p>
              : <p className="text-xs text-muted-foreground">升级节点管理组件后可设置。</p>}
            {!accessProvinces?.length && !!legacyProvinces?.length && <div className="space-y-1 text-xs text-muted-foreground">
              <p>旧版省份选择（待确认启用） · {legacyProvinces.join("、")}</p>
              <p>旧版选择继续豁免在线 IP 计数和阈值阻断，直到启用连接限制或清除旧版选择。</p>
            </div>}
            {live && !!accessProvinces?.length && view.access_ready !== true && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{view.access_ready === false && accessWritable ? "连接限制未通过检查，可按当前设置重试。" : "连接限制生效状态待确认，请刷新此节点。"}</p>}
            {provinceEditor}
          </section>
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <h3 className="text-sm font-semibold">端口规则 <span className="ml-1 font-normal text-muted-foreground tnum">{rules?.length ?? 0}</span></h3>
            <Button className="min-h-10 shadow-xs" disabled={!writable || formBusy || !candidates.length} aria-expanded={!!form && !editing} onClick={event => { void edit(undefined, event.currentTarget) }}><Plus aria-hidden="true" />新增流量统计规则</Button>
          </div>
          {form && (!editing || !rules?.some(rule => rule.port === form.port)) && editor}
          {!candidates.length && <p className="text-sm text-muted-foreground">{eligible.length ? "所有可用端口均已添加规则。" : "请先启动监听 1024–65535 端口的受管业务。"}</p>}
          {rules?.map(rule => {
            const business = businesses.find(item => item.port === rule.port)
            const usage = view.usage?.[String(rule.port)]
            const used = pmUsed(rule, usage)
            const percent = rule.quota_gb ? used / (rule.quota_gb * 1e9) * 100 : 0
            const alert = live ? usage?.alert ?? "normal" : undefined
            const tone = alert === "quota_warning" ? "bg-amber-500/12 text-amber-700 dark:text-amber-300" : alert === "quota_reached" || alert === "expired" ? "bg-destructive/12 text-destructive" : alert === "normal" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"
            const label = alert === undefined ? "待确认" : pmAlerts[alert] ?? alert
            return <div key={rule.port} ref={rule.port === opening?.port ? openedRule : undefined} data-testid={`pm-rule-${rule.port}`} className="min-w-0 space-y-3.5 rounded-xl border border-border/80 bg-card p-4 text-sm shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2"><strong className="break-all font-semibold">{rule.name}</strong>
                  {business ? <span className="break-all text-xs text-muted-foreground">{names[business.module]}{business.name !== rule.name && ` · ${business.name}`}</span> : <span className="text-xs text-amber-700 dark:text-amber-400">未找到关联业务</span>}
                  {rule.name !== String(rule.port) && <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs tnum text-muted-foreground">端口 {rule.port}</span>}{usage && <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${tone}`}>{label}</span>}</div>
                <div className="flex flex-wrap gap-1.5">
                  <Button variant="outline" size="sm" disabled={!writable || formBusy} aria-expanded={editing && form?.port === rule.port} onClick={event => { void edit(rule, event.currentTarget) }}><Pencil className="size-3.5" />{editing && form?.port === rule.port ? "收起编辑" : "编辑"}</Button>
                  <Button variant="outline" size="sm" disabled={!writable} onClick={() => run(async () => {
                    if (await confirm(`重置 ${node} 上端口 ${rule.port} 的用量？重置后按当前规则重新累计。`, { destructive: true, label: "确认重置用量" })) await submit("reset", { port: rule.port })
                  })}><RotateCcw className="size-3.5" />重置用量</Button>
                  <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive" disabled={!writable} onClick={() => run(async () => {
                    if (await confirm(`删除 ${node} 上端口 ${rule.port} 的流量统计规则及计数？`, { destructive: true, label: "删除规则" })) await submit("delete", { port: rule.port })
                  })}><Trash2 className="size-3.5" />删除</Button>
                </div>
              </div>
              {editing && form?.port === rule.port && editor}
              {usage ? <>
                <div className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="tabular-nums"><span className="text-muted-foreground">已用 </span><strong className="text-base font-semibold">{gb(used)}</strong><span className="text-muted-foreground">{rule.quota_gb ? ` / ${rule.quota_gb} GB` : " GB"}</span></p>
                    <span className="rounded-full bg-muted/70 px-2.5 py-0.5 text-xs tnum text-muted-foreground">{rule.quota_mode === "out_only" ? "仅出站" : "双向"} · {rule.quota_gb ? `${percent.toFixed(1)}%` : "无限额"}</span>
                  </div>
                  {rule.quota_gb > 0 && <div role="progressbar" aria-label={`${rule.name}配额用量`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, percent)} aria-valuetext={`已用 ${gb(used)} / ${rule.quota_gb} GB`} className="h-2.5 overflow-hidden rounded-full bg-muted"><div className={`h-full rounded-full transition-all ${alert === "quota_reached" || alert === "expired" ? "bg-destructive" : alert === "quota_warning" ? "bg-amber-500" : "bg-primary"}`} style={{ width: `${Math.min(100, percent)}%` }} /></div>}
                </div>
                <div className="flex flex-wrap items-center gap-2.5 text-xs">
                  <p className="inline-flex items-center gap-1.5 rounded-lg bg-muted/55 px-2.5 py-1 tabular-nums"><span aria-hidden="true" className="size-2 rounded-full bg-blue-300 dark:bg-blue-400/70" /><span className="text-muted-foreground">客户端上传 </span><span className="font-medium text-foreground">{gb(usage.rx)} GB</span></p>
                  <p className="inline-flex items-center gap-1.5 rounded-lg bg-muted/55 px-2.5 py-1 tabular-nums"><span aria-hidden="true" className="size-2 rounded-full bg-blue-600 dark:bg-blue-400" /><span className="text-muted-foreground">客户端下载 </span><span className="font-medium text-foreground">{gb(usage.tx)} GB</span></p>
                </div>
              </> : <p className="text-muted-foreground">用量未知，请核实 VPS 上的流量统计服务。</p>}
              {/* Policy Summary Always Visible */}
              <dl id={`pm-rule-details-${rule.port}`} className="grid gap-3 rounded-xl bg-muted/40 p-3.5 text-xs sm:grid-cols-3">
                <div>
                  <dt className="text-muted-foreground">配额与周期</dt>
                  <dd className="mt-0.5 font-medium text-foreground">{rule.quota_gb ? `${rule.quota_gb} GB · ${rule.quota_mode === "out_only" ? "单向-仅出站" : "双向"}` : "无限额"} · {rule.reset_day ? `每月 ${rule.reset_day} 日重置` : "不自动重置"}{rule.expiry_date ? ` · ${rule.expiry_date} 到期` : ""}{rule.egress_mbps > 0 ? ` · 限速 ${rule.egress_mbps} Mbps` : ""}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">IP 告警与阻断</dt>
                  <dd className="mt-0.5 font-medium tnum text-foreground">{rule.ip_limit ? ipThresholds(rule.ip_limit) : "未开启"}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">用量更新</dt>
                  <dd className="mt-0.5 tnum text-foreground">{usage ? new Date(usage.sampled_at * 1000).toLocaleTimeString() : "待确认"}</dd>
                </div>
                {!!rule.sources?.length && <div className="min-w-0 sm:col-span-3">
                  <dt className="text-muted-foreground">允许的来源 IP 段</dt>
                  <dd className="mt-0.5 break-all font-mono text-foreground">{rule.sources.join(", ")}</dd>
                </div>}
                {!!rule.ip_limit?.whitelist.length && <div className="min-w-0 sm:col-span-3">
                  <dt className="text-muted-foreground">旧版端口统计白名单</dt>
                  <dd className="mt-0.5 break-all font-mono text-foreground">{rule.ip_limit.whitelist.join(", ")}</dd>
                </div>}
              </dl>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <PortTraffic key={`${nodeId}:${rule.port}`} node={nodeId} port={rule.port} refreshes={refreshes} />
                {usage && <OnlineIps port={rule.port} usage={usage} live={live} />}
              </div>
            </div>
          })}
        </>}
    </div>
    {confirmation}
  </div>
}

/** The PM policy fields, shared by the PM form and the new-instance form. */
export function PmFields({ form, setForm, busy, alerts = true }: { form: PmDraft; setForm: (form: PmDraft) => void; busy: boolean; alerts?: boolean }) {
  return <>
    <fieldset disabled={busy} className="grid gap-3.5 rounded-xl bg-muted/35 p-3.5 sm:grid-cols-2">
      <legend className="float-left -mb-1 text-xs font-semibold text-muted-foreground sm:col-span-2">配额与周期</legend>
      <label className="grid gap-1.5 text-sm font-medium">配额（GB，0 关闭）<Input className="block tnum" type="number" required min={0} max={8589934591} value={form.quota_gb} onChange={e => setForm({ ...form, quota_gb: Number(e.target.value) })} /></label>
      <label className="grid gap-1.5 text-sm font-medium">计费方向<select aria-label="计费方向" className="block h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-base font-normal shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-input/30" value={form.quota_mode} onChange={e => setForm({ ...form, quota_mode: e.target.value as PmPolicy["quota_mode"] })}><option value="in_out">双向</option><option value="out_only">单向-仅出站</option></select></label>
      <label className="grid gap-1.5 text-sm font-medium">每月重置日（0 关闭）<Input className="block tnum" type="number" required min={0} max={31} value={form.reset_day} onChange={e => setForm({ ...form, reset_day: Number(e.target.value) })} /></label>
      <label className="grid gap-1.5 text-sm font-medium">到期日期（可选）<Input type="date" value={form.expiry_date} onChange={e => setForm({ ...form, expiry_date: e.target.value })} /></label>
      <label className="grid gap-1.5 text-sm font-medium">出站超速丢包（Mbps，0 关闭）<Input className="block tnum" type="number" required min={0} max={10000} value={form.egress_mbps} onChange={e => setForm({ ...form, egress_mbps: Number(e.target.value) })} /></label>
      <p className="text-xs text-muted-foreground sm:col-span-2">计费方向按商家选择，配额直接填分给此端口的商家流量；双向按客户端流量的 2 倍计。按 UTC 重置，缺少指定日时取月末。到期日结束后阻断。</p>
    </fieldset>
    <fieldset disabled={busy} className="grid gap-3.5 rounded-xl bg-muted/35 p-3.5">
      <legend className="float-left -mb-1 text-xs font-semibold text-muted-foreground">访问来源</legend>
      <label className="grid gap-1.5 text-sm font-medium">允许的来源 IP 段（留空不限制）<textarea aria-label="允许的来源 IP 段（留空不限制）" rows={2} spellCheck={false} autoCapitalize="none" className="block w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 font-mono text-base font-normal shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-input/30" value={form.sources} onChange={e => setForm({ ...form, sources: e.target.value })} /></label>
      <p className="text-xs text-muted-foreground">每行一个，如 172.31.11.0/24，也可填单个 IP。其他来源无法连接此端口。已启用省级白名单时须同时符合。</p>
    </fieldset>
    <fieldset disabled={busy} className="grid gap-3.5 rounded-xl bg-muted/35 p-3.5 sm:grid-cols-2">
      <legend className="float-left -mb-1 text-xs font-semibold text-muted-foreground sm:col-span-2">IP 告警与阻断</legend>
      <label className="grid gap-1.5 text-sm font-medium">告警：在线 IP 超过（0 关闭）<Input className="block tnum" aria-label="告警：在线 IP 超过（0 关闭）" type="number" required min={0} max={ipThresholdMax} value={form.max_ips} onChange={e => setForm(pmWarnChange(form, Number(e.target.value)))} /></label>
      <label className="grid gap-1.5 text-sm font-medium">报警：在线 IP 超过<Input className="block tnum" aria-label="报警：在线 IP 超过" type="number" required min={Math.max(1, form.max_ips)} max={ipThresholdMax} disabled={!form.max_ips} value={form.alarm_ips} onChange={e => setForm(pmAlarmChange(form, Number(e.target.value)))} /></label>
      <label className="grid gap-1.5 text-sm font-medium">重复提醒间隔（分钟）<Input className="block tnum" type="number" required min={1} max={525600} disabled={!form.max_ips} value={form.cooldown_min} onChange={e => setForm({ ...form, cooldown_min: Number(e.target.value) })} /></label>
      <div className="grid gap-2 rounded-xl border border-border/70 bg-card p-3.5 sm:col-span-2">
        <label className="flex items-center gap-2 font-medium"><input type="checkbox" className="size-4 accent-primary" disabled={!form.max_ips} checked={form.max_ips > 0 && form.block} onChange={e => setForm({ ...form, block: e.target.checked })} />超过阈值时阻断新增 IP</label>
        {!form.max_ips && <p className="text-xs text-muted-foreground">请先设置告警阈值。</p>}
        {form.max_ips > 0 && form.block && <p className="text-xs text-muted-foreground">超出阈值的新增 IP 将被阻断 30 分钟（TCP 和 UDP）。</p>}
        {form.max_ips > 0 && form.block && <label className="grid gap-1.5 text-sm font-medium">阻断：在线 IP 超过<Input className="block tnum sm:max-w-48" aria-label="阻断：在线 IP 超过" type="number" required min={form.alarm_ips} max={ipThresholdMax} value={form.block_ips} onChange={e => setForm({ ...form, block_ips: Number(e.target.value) })} /></label>}
      </div>
      {form.max_ips > 0 && <p className="text-xs text-muted-foreground sm:col-span-2">{ipThresholds(form)}</p>}
      <details className="text-xs text-muted-foreground sm:col-span-2"><summary className="cursor-pointer">统计与阻断说明</summary><p className="mt-2">每分钟检查一次，连续两次在线才计数。扫描和 Reality 验证失败不计入。告警和报警仅提醒，超限时按设置的间隔重复推送。</p><p className="mt-2">阻断保留最早在线的 IP，新增 IP 可能有 1–2 分钟可用。修改阈值后下一分钟重新判断。重启会清空临时阻断。</p><p className="mt-2">用量约每分钟保存一次，异常重启可能丢失上次保存后的用量。</p></details>
    </fieldset>
    {!alerts && (form.quota_gb > 0 || form.max_ips > 0) && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">提醒推送未启用，可在“通知”页配置。</p>}
  </>
}

const countries = new Intl.DisplayNames(["zh-CN"], { type: "region", fallback: "none" })

function ipRegion(country: string, province: string, city: string) {
  const domestic = country === "CN" || country === "中国"
  const name = /^[A-Z]{2}$/.test(country) ? countries.of(country) : country
  const local = [province, city].map(part => part.replace(/(特别行政区|省|市)$/, ""))
  const parts = domestic ? local : [name, city || province]
  return [...new Set(parts.filter(Boolean))].join(" · ") || name || "未知"
}

const detailToggle = "cursor-pointer inline-flex items-center gap-1 rounded-md bg-muted/50 px-2.5 py-1 transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"

/** Both toggles stay in the first row while their panels take the full width below. */
function OnlineIps({ usage, port, live }: { usage: PmUsage; port: number; live: boolean }) {
  const [open, setOpen] = useState(false)
  if (usage.ip_count == null) return null
  if (!live) return <span className="text-muted-foreground">TCP 在线 IP 待确认</span>
  const list = usage.ip_list ?? []
  const tone = usage.ip_level === 2 ? "text-destructive" : usage.ip_level === 1 ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground hover:text-foreground"
  const label = `TCP 在线 IP ${usage.ip_count} 个${usage.ip_level === 2 ? " · 报警" : usage.ip_level === 1 ? " · 告警" : ""}`
  if (!list.length) return <span className={tone}>{label}</span>
  return <>
    <button type="button" aria-expanded={open} aria-controls={`pm-ips-${port}`} className={`${detailToggle} ${tone}`} onClick={() => setOpen(!open)}>
      <span aria-hidden="true">{open ? "▾" : "▸"}</span><span>{label}</span>
    </button>
    <div id={`pm-ips-${port}`} hidden={!open} className="@container order-1 mt-1 min-w-0 basis-full">
      <ul className="divide-y rounded-lg border px-3">
        {list.map(ip => {
          const [country = "", province = "", city = "", isp] = usage.ip_info?.[ip] ?? []
          return <li key={ip} className="grid grid-cols-2 items-baseline gap-x-3 gap-y-1 py-2 @md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <code className="col-span-2 select-all break-all @md:col-span-1">{ip}</code>
            <span className="break-words">{ipRegion(country, province, city)}</span>
            <span className="break-words text-right text-muted-foreground">{isp || "未知运营商"}</span>
          </li>
        })}
      </ul>
      <p className="mt-1.5 text-muted-foreground">{usage.ip_count > list.length && `显示前 ${list.length} 个。 `}连续两次检测在线 · 归属地来自 ip2region</p>
    </div>
  </>
}

/** Lazy, bounded history: seven UTC days and a complete 24-hour drill-down. */
function PortTraffic({ node, port, refreshes }: { node: number; port: number; refreshes: number }) {
  const [hours, setHours] = useState<PmTrafficHour[] | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [day, setDay] = useState("")
  const [now, setNow] = useState(() => Date.now() / 1000)
  const [open, setOpen] = useState(false)
  const request = useRef(false)
  const load = useCallback(async () => {
    if (request.current) return
    request.current = true; setLoading(true); setError("")
    try {
      const data = await readManagement<{ hours: PmTrafficHour[] }>(`/management/${node}/traffic?port=${port}`)
      setHours(data.hours); setNow(Date.now() / 1000)
    } catch (e) { setError((e as Error).message) }
    finally { request.current = false; setLoading(false) }
  }, [node, port])
  // A manual refresh reads the open chart again; a closed one reads when next opened.
  const seenRefresh = useRef(refreshes)
  useEffect(() => {
    if (refreshes === seenRefresh.current) return
    seenRefresh.current = refreshes
    queueMicrotask(() => {
      if (open) void load()
      else { setHours(null); setError("") }
    })
  }, [refreshes, open, load])
  const days = pmTrafficBars(hours ?? [], now)
  const chosen = days.find(item => item.key === day)
  const items = chosen ? pmTrafficBars(hours ?? [], now, chosen.key) : days
  return <>
    <button type="button" aria-expanded={open} aria-controls={`pm-traffic-${port}`} className={`${detailToggle} text-muted-foreground hover:text-foreground`} onClick={() => { setOpen(!open); if (!open && hours === null) void load() }}><span aria-hidden="true">{open ? "▾" : "▸"}</span> 用量详情（近 7 天）</button>
    <div id={`pm-traffic-${port}`} hidden={!open} className="order-1 mt-1 min-w-0 basis-full space-y-3 rounded-xl bg-muted/35 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <span>{chosen ? `${chosen.key} · 小时用量` : "近 7 天用量"} <span className="text-muted-foreground">UTC</span></span>
          {chosen && <Button size="sm" variant="ghost" onClick={() => setDay("")}>返回近 7 天</Button>}
        </div>
        <Button size="sm" variant="ghost" disabled={loading} onClick={() => void load()}>{loading ? "读取中…" : "刷新"}</Button>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {hours !== null && <>
        <TrafficBars key={chosen?.key ?? "days"} items={items} hourly={!!chosen} onSelect={chosen ? undefined : setDay} />
        <p className="tabular-nums text-muted-foreground">{chosen ? "当日已记录" : "近 7 天已记录"} 上传 {bytes(items.reduce((sum, d) => sum + d.rx, 0))} · 下载 {bytes(items.reduce((sum, d) => sum + d.tx, 0))}</p>
        <details className="text-muted-foreground"><summary className="cursor-pointer">统计口径</summary><p className="mt-2">图表为客户端与本端口之间的实际流量，未乘 2。统计 IPv4 和 IPv6 的 TCP/UDP 流量；配额、到期和出站超速策略以丢包执行，被丢弃的流量不计入用量和配额。</p><p className="mt-2">按 UTC 和后台收到上报的时间归集；离线期间的增量计入恢复上报的小时。仅保留滚动 7 天，不补齐首次记录前的数据；账期切换或计数重置可能丢失部分增量。无记录不代表零用量，图表合计不等于当前账期用量。</p></details>
      </>}
    </div>
  </>
}

function TrafficBars({ items, hourly, onSelect }: { items: PmTrafficBar[]; hourly: boolean; onSelect?: (key: string) => void }) {
  const [selected, setSelected] = useState(() => Math.max(0, items.findLastIndex(item => item.state === "recorded")))
  const top = Math.max(1, ...items.flatMap(item => [item.rx, item.tx]))
  const current = items[selected] ?? items[0]
  const stateLabel = (item: PmTrafficBar) => item.state === "future" ? "未到时间" : item.state === "missing" ? "无记录" : `上传 ${bytes(item.rx)} · 下载 ${bytes(item.tx)}`
  const caption = (item: PmTrafficBar) => `${item.label}${hourly ? `–${String(Number(item.key) + 1).padStart(2, "0")}:00` : ""}`
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
      <span>流量{hourly ? " · 每组 1 小时" : " · 点击日期查看小时"}</span>
      <div className="flex gap-4"><span className="flex items-center gap-1"><i className="size-2 rounded-sm bg-blue-300 dark:bg-blue-400/60" />上传</span><span className="flex items-center gap-1"><i className="size-2 rounded-sm bg-blue-600 dark:bg-blue-400" />下载</span></div>
    </div>
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2">
      <div aria-hidden="true" className="flex h-40 flex-col justify-between text-right text-[11px] tabular-nums text-muted-foreground"><span>{bytes(top)}</span><span>{bytes(top / 2)}</span><span>0</span></div>
      <div className="min-w-0">
        <div className="relative h-40 border-b border-border/80" role="group" aria-label={hourly ? "24 小时上传与下载用量" : "近 7 天上传与下载用量"}>
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-border/60" /><div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border/60" />
          <div className="relative grid h-full gap-px" style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}>
            {items.map((item, index) => <button key={item.key} type="button" aria-label={`${caption(item)} ${stateLabel(item)}${item.partial ? "（时段未完整覆盖）" : ""}`} aria-pressed={index === selected} className={`relative flex h-full min-w-0 items-end justify-center gap-px px-px outline-offset-2 transition-colors hover:bg-muted focus-visible:bg-muted ${index === selected ? "bg-muted/70" : ""}`} onMouseEnter={() => setSelected(index)} onFocus={() => setSelected(index)} onClick={() => { setSelected(index); onSelect?.(item.key) }}>
              {item.state === "recorded" ? <><span aria-hidden="true" className="w-2/5 rounded-t bg-blue-300 dark:bg-blue-400/60" style={{ height: `${item.rx / top * 100}%`, minHeight: item.rx ? 2 : 0 }} /><span aria-hidden="true" className="w-2/5 rounded-t bg-blue-600 dark:bg-blue-400" style={{ height: `${item.tx / top * 100}%`, minHeight: item.tx ? 2 : 0 }} /></> : <span aria-hidden="true" className={`mb-1 size-1 rounded-full ${item.state === "missing" ? "bg-muted-foreground/60" : "border border-muted-foreground/50"}`} />}
            </button>)}
          </div>
        </div>
        <div aria-hidden="true" className="mt-2 grid text-center text-[11px] text-muted-foreground" style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}>{items.map((item, index) => <span key={item.key} className="relative">{!hourly || [0, 6, 12, 18, 23].includes(index) ? <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">{hourly ? item.key.padStart(2, "0") : item.label}</span> : null}</span>)}</div>
      </div>
    </div>
    <div className="pt-3">
      {hourly && <label className="mb-2 flex items-center gap-2 text-muted-foreground">小时<select className="h-9 rounded-md border border-input bg-card px-2.5 text-sm text-foreground shadow-xs" aria-label="查看小时用量" value={selected} onChange={event => setSelected(Number(event.target.value))}>{items.map((item, index) => <option key={item.key} value={index}>{caption(item)}</option>)}</select></label>}
      <p aria-live="polite" className="rounded-lg border border-border/60 bg-card p-3 tabular-nums">{caption(current)} · {stateLabel(current)}{current.partial && current.state !== "future" ? " · 时段未完整覆盖" : ""}</p>
    </div>
  </div>
}
