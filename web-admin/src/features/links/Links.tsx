import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { EyeOff, Globe, LayoutGrid, Pencil, Plus, Radio, RefreshCw } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { ConfirmDialog } from "@/features/shared/controls"
import { api, ApiError, type Node } from "@/lib/api"
import { Canvas, Stats } from "./LinkCanvas"
import { autoPositions, bundleOf, chains, drawnNodes, validTcpPort, type LinkEdge, type LinkNode } from "./linkLayout"
import {
  AddEdgePanel, defaultMeasurer, EdgePanel, ExternalFields, IgnoredPanel, LinkStartPanel, NEW_EXTERNAL, newExternal, newId,
  NodePanel, PanelTitle, StartsPanel,
  type External, type Layout, type LinkGraph, type ManualEdge, type NewEdge, type StartHop,
} from "./LinkPanels"

// Fetched on first use, as in the default theme; see vite.config.ts.
const FLAGS = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>("/node_modules/country-flag-icons/3x2/*.svg", { query: "?url", import: "default", eager: true }),
  ).map(([path, url]) => [path.match(/([\w-]+)\.svg$/)![1], url]),
)
function flag(country: string) {
  const url = country && FLAGS[country]
  return url
    ? <img src={url} alt="" className="h-3.5 w-[21px] shrink-0 rounded-[2px] object-cover ring-1 ring-slate-400/40" />
    : <Globe className="size-3.5 shrink-0 text-slate-500" />
}

type ConflictChoice = "draft" | "latest"
type ConflictOption = { label: string; description: string }
type LayoutConflict = { key: string; label: string; draft?: ConflictOption; latest: ConflictOption }
type LayoutReview = { latest: LinkGraph; choices: Record<string, ConflictChoice> }

function sameLayoutData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameLayoutData(left[key], right[key]))
}

function compareLayouts(base: Layout, draft: Layout, latest: Layout,
  choices: Record<string, ConflictChoice>, nodeKeys: ReadonlySet<string>, names: (key: string) => string) {
  const conflicts: LayoutConflict[] = []
  const describeEdge = (edge: ManualEdge) =>
    `${names(edge.from)} → ${names(edge.to)}:${edge.port}，由 ${names(`n:${edge.measurer}`)} 测量`
  function reconcile<T>(kind: string, before: Map<string, T>, ours: Map<string, T>, theirs: Map<string, T>,
    describe: (key: string, value: T) => string) {
    const result = new Map<string, T>()
    for (const id of new Set([...theirs.keys(), ...ours.keys(), ...before.keys()])) {
      const original = before.get(id), local = ours.get(id), remote = theirs.get(id)
      let value = remote
      if (!sameLayoutData(original, local) && !sameLayoutData(local, remote)) {
        if (sameLayoutData(original, remote)) value = local
        else {
          const key = `${kind}:${id}`
          conflicts.push({
            key,
            label: kind,
            draft: { label: "我的草稿", description: local === undefined ? "已删除" : describe(id, local) },
            latest: { label: "最新版本", description: remote === undefined ? "已删除" : describe(id, remote) },
          })
          if (choices[key] === "draft") value = local
        }
      }
      if (value !== undefined) result.set(id, value)
    }
    return result
  }
  function indexed<T extends { id: string }>(items: T[]) {
    return new Map(items.map((item) => [item.id, item]))
  }
  const externals = reconcile("外部节点", indexed(base.externals), indexed(draft.externals), indexed(latest.externals),
    (_, node) => [`${node.name}（${node.host}）`, node.label, node.country].filter(Boolean).join(" · "))
  const edges = reconcile("连线", indexed(base.edges), indexed(draft.edges), indexed(latest.edges),
    (_, edge) => describeEdge(edge))
  const positions = reconcile("卡片位置", new Map(Object.entries(base.positions)), new Map(Object.entries(draft.positions)),
    new Map(Object.entries(latest.positions)), (key, [x, y]) => `${names(key)}（横向 ${x}，纵向 ${y}）`)

  // A merge can remove a card while keeping a new or edited edge in the other version.
  const missingExternals = new Map<string, ManualEdge[]>()
  for (const [id, edge] of edges) {
    const missingNodes = [edge.from, edge.to, `n:${edge.measurer}`].filter((key) => key.startsWith("n:") && !nodeKeys.has(key))
    if (missingNodes.length > 0) {
      const key = `失效连线:${id}`
      conflicts.push({
        key, label: `${[...new Set(missingNodes)].map(names).join("、")} 已不存在`,
        latest: { label: "移除此连线", description: describeEdge(edge) },
      })
      if (choices[key] === "latest") edges.delete(id)
      continue
    }
    for (const key of [edge.from, edge.to]) {
      const externalId = key.slice(2)
      if (key.startsWith("x:") && !externals.has(externalId)) {
        const affected = missingExternals.get(externalId) ?? []
        affected.push(edge)
        missingExternals.set(externalId, affected)
      }
    }
  }
  for (const [id, references] of missingExternals) {
    const affected = references.filter((edge) => edges.has(edge.id))
    if (affected.length === 0) continue
    const key = `失效外部节点:${id}:${affected.map((edge) => edge.id).sort().join(",")}`
    const candidate = draft.externals.find((node) => node.id === id) ?? latest.externals.find((node) => node.id === id)
    const restore = candidate && ![...externals.values()].some((node) => node.host.toLowerCase() === candidate.host.toLowerCase())
    conflicts.push({
      key,
      label: `外部节点 ${candidate?.name ?? names(`x:${id}`)} 已删除，仍有连线引用该节点`,
      draft: restore ? { label: "恢复外部节点并保留连线", description: candidate.host } : undefined,
      latest: { label: "移除引用此节点的连线", description: affected.map(describeEdge).join("，") },
    })
    if (restore && choices[key] === "draft") externals.set(id, candidate)
    if (choices[key] === "latest") for (const edge of affected) edges.delete(edge.id)
  }
  // The starts, their hops and the ignored hops each go as one choice: the draft's where it changed them.
  const starts = sameLayoutData(base.starts, draft.starts) ? latest.starts : draft.starts
  const ignored = sameLayoutData(base.ignored, draft.ignored) ? latest.ignored : draft.ignored
  const start_hops = (sameLayoutData(base.start_hops, draft.start_hops) ? latest.start_hops : draft.start_hops)
    .filter((hop) => starts.includes(hop.task))
  return {
    conflicts,
    layout: {
      rev: latest.rev, externals: [...externals.values()], edges: [...edges.values()], positions: Object.fromEntries(positions),
      starts, ignored, start_hops,
    },
  }
}

function draftTarget(edge: ManualEdge, host: string) {
  if (!host || !validTcpPort(edge.port)) return ""
  return `${host.includes(":") ? `[${host}]` : host}:${edge.port}`
}

/**
 * What the canvas shows while editing: the saved graph with the draft's
 * externals and manual hops in place of the saved ones. A manual hop keeps its
 * figures while unchanged; a new or changed one waits for the save.
 */
function merged(graph: LinkGraph, draft: Layout, monitored: Node[]): { nodes: LinkNode[]; edges: LinkEdge[] } {
  const savedNodes = new Map(graph.nodes.map((n) => [n.key, n]))
  // A start stays while the draft keeps it; a newly chosen one is there to link at once.
  const kept = (n: LinkNode) => n.kind === "node" || (n.kind === "origin" && draft.starts.includes(Number(n.key.slice(2))))
  const nodes = new Map(graph.nodes.filter(kept).map((n) => [n.key, n]))
  for (const start of graph.candidates.filter((c) => draft.starts.includes(c.id) && !nodes.has(`l:${c.id}`))) {
    nodes.set(`l:${start.id}`, { key: `l:${start.id}`, kind: "origin", name: start.name, address: "", label: "", country: "", managed: false, services: [] })
  }
  const externalByHost = new Map<string, string>()
  for (const x of draft.externals) {
    const key = `x:${x.id}`
    externalByHost.set(x.host.toLowerCase(), key)
    nodes.set(key, { key, kind: "external", name: x.name, address: x.host, label: x.label, country: x.country, managed: false, services: [] })
  }
  // An ignored hop leaves the editor; a restored one is back, to be measured once saved.
  const derived = [...graph.edges.filter((e) => e.auto || e.ping), ...graph.ignored.map((e) => ({ ...e, pending: true }))]
    .filter((e) => !draft.ignored.includes(e.key))
  // A start hop follows the draft's measuring node; a link the draft dropped goes, a new one waits for the save.
  const startHop = (task: number, to: string) => draft.start_hops.find((h) => h.task === task && `n:${h.node}` === to)
  const waiting = (e: LinkEdge, measurer: number): LinkEdge =>
    ({ ...e, measurer, measurer_online: undefined, last: null, latency: null, loss: null, baseline: null, state: "unknown", pending: true })
  const starts = derived.flatMap((e) => {
    if (!e.ping) return [e]
    const hop = startHop(e.ping.task, e.to)
    if (e.ping.linked && !hop) return []
    const measurer = hop?.measurer ?? Number(e.to.slice(2))
    return [measurer === e.measurer ? e : waiting(e, measurer)]
  })
  for (const h of draft.start_hops) {
    const key = `p:${h.task}:${h.node}`
    if (starts.some((e) => e.key === key) || draft.ignored.includes(key)) continue
    starts.push({
      key, auto: false, from: `l:${h.task}`, to: `n:${h.node}`, port: 0, name: nodes.get(`l:${h.task}`)?.name ?? "", target: "",
      measurer: h.measurer, service: null, issue: null, probe: null, last: null, latency: null, loss: null, baseline: null,
      state: "unknown", pending: true, ping: { task: h.task, interval: 60, linked: true },
    })
  }
  // Realm keeps forwarding to its configured host while names and external addresses are edited.
  const edges = starts.map((e) => {
    const target = savedNodes.get(e.to)
    if (!target || target.kind === "node") return e
    const host = target.address.toLowerCase()
    const to = externalByHost.get(host) ?? `h:${host}`
    if (!nodes.has(to)) {
      nodes.set(to, { key: to, kind: "target", name: host, address: host, label: "", country: "", managed: false, services: [] })
    }
    return { ...e, to }
  })
  const saved = new Map(graph.layout.edges.map((e) => [e.id, e]))
  for (const m of draft.edges) {
    for (const key of [m.from, m.to]) {
      const id = Number(key.slice(2))
      const n = key.startsWith("n:") && monitored.find((n) => n.id === id)
      if (n && !nodes.has(key)) {
        nodes.set(key, { key, kind: "node", id, name: n.name, address: n.addresses?.[0]?.address ?? "", label: n.group ?? "", country: n.country, online: n.online, managed: false, services: [] })
      }
    }
    const host = nodes.get(m.to)?.address ?? ""
    const savedHost = savedNodes.get(m.to)?.address ?? ""
    const before = saved.get(m.id)
    const same = before && before.from === m.from && before.to === m.to && host === savedHost
      && before.port === m.port && before.measurer === m.measurer
    const known = same ? graph.edges.find((e) => e.key === `m:${m.id}`) : undefined
    edges.push(known ?? {
      key: `m:${m.id}`, auto: false, from: m.from, to: m.to, port: m.port,
      name: "", target: draftTarget(m, host), measurer: m.measurer,
      service: null, issue: null, probe: null, last: null, latency: null, loss: null, baseline: null, state: "unknown", pending: true,
    })
  }
  // Match the Hub's key order so opening the editor preserves automatic card positions.
  const ordered = [...nodes.keys()].sort().map((key) => nodes.get(key)!)
  return { nodes: ordered, edges: edges.filter((e) => nodes.has(e.from) && nodes.has(e.to)) }
}

// ---- page ----

export function Links({ nodes: monitored, registerLeaveGuard }: {
  nodes: Node[]
  registerLeaveGuard: (guard: () => Promise<boolean>) => () => void
}) {
  const [graph, setGraph] = useState<LinkGraph | null>(null)
  const [loadError, setLoadError] = useState("")
  const [draft, setDraft] = useState<Layout | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const detail = useRef<HTMLDivElement>(null)
  const [listing, setListing] = useState<"starts" | "ignored" | null>(null)
  const [adding, setAdding] = useState<External | null>(null)
  const [edgeForm, setEdgeForm] = useState<NewEdge | null>(null)
  const [linking, setLinking] = useState<StartHop | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const [review, setReview] = useState<LayoutReview | null>(null)
  const [checkedNodes, setCheckedNodes] = useState<Node[] | null>(null)
  const [leaving, setLeaving] = useState<((leave: boolean) => void) | null>(null)
  const readVersion = useRef(0)
  const editing = draft !== null
  const formOpen = adding !== null || edgeForm !== null || linking !== null
  const editorBusy = saving || review !== null
  const availableNodes = checkedNodes ?? monitored

  const load = useCallback(() => {
    const request = ++readVersion.current
    return api<LinkGraph>("/links")
      .then((next) => {
        if (request !== readVersion.current) return
        setGraph(next)
        setLoadError("")
      })
      .catch((e: Error) => {
        if (request === readVersion.current) setLoadError(e.message)
      })
  }, [])
  const invalidateReads = useCallback(() => { readVersion.current++ }, [])
  useEffect(() => {
    if (editing) return
    void load()
    const timer = setInterval(load, 30_000)
    return () => {
      clearInterval(timer)
      invalidateReads()
    }
  }, [editing, invalidateReads, load])

  const dirty = editing && graph !== null && !sameLayoutData(draft, graph.layout)
  const pending = dirty || formOpen
  useLayoutEffect(() => {
    if (!pending) return
    const beforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = true
    }
    addEventListener("beforeunload", beforeUnload)
    const unregister = registerLeaveGuard(() => saving ? Promise.resolve(false) : new Promise<boolean>((resolve) => setLeaving(() => resolve)))
    return () => {
      removeEventListener("beforeunload", beforeUnload)
      unregister()
    }
  }, [pending, registerLeaveGuard, saving])

  const view = useMemo(() => {
    if (!graph) return null
    const shown = draft ? merged(graph, draft, availableNodes) : { nodes: drawnNodes(graph.nodes, graph.edges, graph.ignored), edges: graph.edges }
    const layout = draft ?? graph.layout
    return { nodes: shown.nodes, edges: shown.edges, positions: layout.positions }
  }, [graph, draft, availableNodes])
  const paths = useMemo(() => (view && !draft ? chains(view.edges) : []), [view, draft])

  if (!graph || !view) return loadError ? (
    <div className="space-y-2">
      <p role="alert" className="text-sm text-destructive">{loadError}</p>
      <Button variant="outline" onClick={load}>重试</Button>
    </div>
  ) : <Skeleton className="h-64" />

  const openEditor = () => {
    invalidateReads()
    setCheckedNodes(null)
    setDraft(structuredClone(graph.layout))
  }

  const beginEdge = (from = "", to = "") => {
    if (!availableNodes.length || editorBusy || formOpen) return
    // A start links to a node only, read from a node running its monitor.
    if (from.startsWith("l:")) {
      if (!to.startsWith("n:")) {
        toast.error("起点只能连到节点")
        return
      }
      const task = Number(from.slice(2)), node = Number(to.slice(2))
      const runs = graph.candidates.find((c) => c.id === task)?.nodes ?? []
      const known = view.edges.find((e) => e.key === `p:${task}:${node}`)
      setListing(null)
      if (known) setSelected(known.key)
      else {
        setSelected(null)
        setLinking({ task, node, measurer: runs.includes(node) ? node : runs[0] ?? 0 })
      }
      return
    }
    const layout = draft ?? graph.layout
    if (!draft) openEditor()
    const onlyNode = availableNodes.length === 1 ? String(availableNodes[0].id) : ""
    const source = from || (onlyNode ? `n:${onlyNode}` : "")
    const target = view.nodes.find((n) => n.key === to && n.kind === "target")
    const addExternal = target !== undefined || (!to && onlyNode !== "" && layout.externals.length === 0)
    setSelected(null)
    setEdgeForm({
      from: source,
      to: addExternal ? NEW_EXTERNAL : to,
      port: "",
      measurerOverride: "",
      external: newExternal(target?.address),
    })
  }

  function connect() {
    if (!draft || !edgeForm) return
    const { from, to, port, measurerOverride, external } = edgeForm
    const measurer = Number(measurerOverride || defaultMeasurer(from, availableNodes))
    const id = newId()
    const target = to === NEW_EXTERNAL ? `x:${external.id}` : to
    setDraft({
      ...draft,
      externals: to === NEW_EXTERNAL ? [...draft.externals, external] : draft.externals,
      edges: [...draft.edges, { id, from, to: target, port: Number(port), measurer }],
    })
    setEdgeForm(null)
    setSelected(`m:${id}`)
  }

  const nameOf = (key: string) => view.nodes.find((node) => node.key === key)?.name
    ?? graph.nodes.find((node) => node.key === key)?.name
    ?? review?.latest.nodes.find((node) => node.key === key)?.name
    ?? draft?.externals.find((node) => `x:${node.id}` === key)?.name
    ?? monitored.find((node) => `n:${node.id}` === key)?.name ?? key
  const nodeKeys = new Set(availableNodes.map((node) => `n:${node.id}`))
  const comparison = review && draft ? compareLayouts(graph.layout, draft, review.latest.layout, review.choices, nodeKeys, nameOf) : null
  const unresolved = comparison?.conflicts.some(({ key, draft }) =>
    review?.choices[key] !== "latest" && !(draft && review?.choices[key] === "draft"))
  const draftKeys = new Set([...nodeKeys, ...(draft?.externals ?? []).map((node) => `x:${node.id}`)])
  const invalidReferences = checkedNodes ? draft?.edges.filter((edge) =>
    !draftKeys.has(edge.from) || !draftKeys.has(edge.to) || !nodeKeys.has(`n:${edge.measurer}`)) ?? [] : []

  function finishSave(next: LinkGraph) {
    setGraph(next)
    setDraft(null)
    setReview(null)
    setCheckedNodes(null)
    setListing(null)
    setSaveError("")
    toast.success("拓扑已保存")
  }

  async function checkLatest(base: Layout, current: Layout) {
    try {
      const [next, { nodes }] = await Promise.all([api<LinkGraph>("/links"), api<{ nodes: Node[] }>("/nodes")])
      setCheckedNodes(nodes)
      if (sameLayoutData(base, next.layout)) {
        setGraph(next)
        return
      }
      const merged = compareLayouts(base, current, next.layout, {}, new Set(nodes.map((node) => `n:${node.id}`)), nameOf)
      if (merged.conflicts.length === 0 && sameLayoutData(merged.layout, next.layout)) finishSave(next)
      else setReview({ latest: next, choices: {} })
    } catch (e) {
      setSaveError(`核对拓扑失败 · ${(e as Error).message}`)
    }
  }

  async function reviewSave() {
    if (!draft || !graph || editorBusy || formOpen) return
    setSaving(true)
    await checkLatest(graph.layout, draft)
    setSaving(false)
  }

  function applyReview() {
    if (!review || !comparison || unresolved) return
    setGraph(review.latest)
    setDraft(comparison.layout)
    setReview(null)
    setSaveError("")
  }

  async function save() {
    if (!draft || !graph || formOpen || editorBusy || invalidReferences.length > 0) return
    const invalid = draft.edges.find((edge) => !validTcpPort(edge.port))
    if (invalid) {
      setSelected(`m:${invalid.id}`)
      setSaveError("请先修正连线的目标 TCP 端口。")
      return
    }
    setSaving(true)
    setSaveError("")
    try {
      const next = await api<LinkGraph>("/links/layout", { method: "PUT", body: JSON.stringify(draft) })
      finishSave(next)
    } catch (e) {
      setSaveError((e as Error).message)
      if (e instanceof ApiError && e.status === 409) await checkLatest(graph.layout, draft)
    } finally {
      setSaving(false)
    }
  }

  function linkStart() {
    if (!draft || !linking) return
    const others = draft.start_hops.filter((h) => !(h.task === linking.task && h.node === linking.node))
    setDraft({ ...draft, start_hops: [...others, linking] })
    setLinking(null)
    setSelected(`p:${linking.task}:${linking.node}`)
  }

  function stop() {
    setDraft(null)
    setReview(null)
    setCheckedNodes(null)
    setAdding(null)
    setEdgeForm(null)
    setLinking(null)
    setListing(null)
    setSaveError("")
    setSelected(null)
  }

  const selectedEdge = view.edges.find((e) => e.key === selected)
  const selectedNode = view.nodes.find((n) => n.key === selected)
  const panel = draft && listing === "starts" ? (
    <StartsPanel draft={draft} candidates={graph.candidates} setDraft={setDraft} onClose={() => setListing(null)} />
  ) : draft && listing === "ignored" ? (
    <IgnoredPanel graph={graph} draft={draft} setDraft={setDraft} onClose={() => setListing(null)} />
  ) : draft && linking ? (
    <LinkStartPanel value={linking} title={`${nameOf(`l:${linking.task}`)} → ${nameOf(`n:${linking.node}`)}`} monitored={availableNodes}
      runs={graph.candidates.find((c) => c.id === linking.task)?.nodes ?? []}
      onChange={setLinking} onConnect={linkStart} onClose={() => setLinking(null)} />
  ) : draft && edgeForm ? (
    <AddEdgePanel value={edgeForm} monitored={availableNodes} externals={draft.externals}
      services={view.nodes.find((node) => node.key === edgeForm.to)?.services.filter((service) => service.running === true) ?? []}
      onChange={setEdgeForm} onConnect={connect} onClose={() => setEdgeForm(null)} />
  ) : draft && adding ? (
    <div className="space-y-4">
      <PanelTitle title="添加外部节点" onClose={() => setAdding(null)} />
      <ExternalFields value={adding} onChange={(patch) => setAdding({ ...adding, ...patch })} />
      <Button
        disabled={!adding.name.trim() || !adding.host}
        onClick={() => {
          setDraft({ ...draft, externals: [...draft.externals, adding] })
          setSelected(`x:${adding.id}`)
          setAdding(null)
        }}
      >
        添加
      </Button>
    </div>
  ) : selectedEdge ? (
    <EdgePanel edges={editing ? [selectedEdge] : bundleOf(view.edges, selectedEdge.key)} nodes={view.nodes} monitored={availableNodes}
      candidates={graph.candidates} editing={editing} draft={draft ?? graph.layout} setDraft={setDraft} onClose={() => setSelected(null)} />
  ) : selectedNode ? (
    <NodePanel node={selectedNode} editing={editing} draft={draft ?? graph.layout} setDraft={setDraft}
      onClose={() => setSelected(null)} onSelect={setSelected} onConnectFrom={editing && availableNodes.length > 0 ? beginEdge : undefined} />
  ) : null
  const canvasEditing = editing && !editorBusy && !formOpen
  // Viewing, the details sit under the topology so it keeps its full width.
  const below = !editing && view.nodes.length > 0
  const detailCard = panel && (
    <Card ref={detail} tabIndex={-1} role="region" aria-label="拓扑详情" inert={editorBusy} className={`w-full min-w-0 shrink-0 gap-4 p-4 ${view.nodes.length === 0 ? "sm:max-w-md" : below ? "lg:max-w-2xl" : "lg:w-80"} ${formOpen ? "order-first lg:order-none" : ""}`}>
      {panel}
    </Card>
  )
  const nodesPage = (
    <Button asChild variant="outline"><a href="/admin/nodes">前往节点页</a></Button>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {editing ? (
          <p className="text-sm text-muted-foreground">
            {view.nodes.length > 0 ? "拖动卡片调整位置；从卡片右侧圆点拖到另一张卡片连线。" : "添加连线或外部节点开始绘制拓扑。"}
          </p>
        ) : (
          <div title={`每段由测量节点做 TCP 握手，每 ${graph.interval} 秒一次，取近 ${graph.window / 60} 分钟中位数`}>
            {graph.nodes.length > 0 && <Stats edges={view.edges} paths={paths} />}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {editing ? (
            <>
              <Button variant="ghost" onClick={stop} disabled={saving}>取消</Button>
              <Button onClick={save} disabled={editorBusy || formOpen || !dirty || invalidReferences.length > 0} aria-label="保存拓扑" aria-busy={saving}>
                {saving ? "保存拓扑中…" : "保存拓扑"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" size="icon" onClick={load} aria-label="刷新" title="刷新"><RefreshCw /></Button>
              {view.nodes.length > 0 && monitored.length === 0 && nodesPage}
              <Button variant="outline" onClick={openEditor}><Pencil /> 编辑拓扑</Button>
              {view.nodes.length > 0 && monitored.length > 0 && (
                <Button onClick={() => beginEdge()}><Plus /> 添加连线</Button>
              )}
            </>
          )}
        </div>
      </div>
      {/* Editing tools, by what they act on: hops and cards, starts and ignored hops, then the layout. */}
      {editing && (
        <div role="toolbar" aria-label="编辑工具" className="flex flex-wrap items-center gap-1 rounded-lg border bg-muted/40 p-1">
          {availableNodes.length > 0
            ? <Button variant="ghost" size="sm" disabled={editorBusy || formOpen} onClick={() => beginEdge()}><Plus /> 添加连线</Button>
            : nodesPage}
          <Button variant="ghost" size="sm" disabled={editorBusy || formOpen} onClick={() => { setSelected(null); setListing(null); setAdding(newExternal()) }}>
            <Globe /> 外部节点
          </Button>
          <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
          <Button variant="ghost" size="sm" disabled={editorBusy || formOpen} aria-pressed={listing === "starts"} className="aria-pressed:bg-background aria-pressed:shadow-sm"
            onClick={() => { setSelected(null); setListing(listing === "starts" ? null : "starts") }}>
            <Radio /> 链路起点
          </Button>
          {(draft.ignored.length > 0 || listing === "ignored") && (
            <Button variant="ghost" size="sm" disabled={editorBusy || formOpen} aria-pressed={listing === "ignored"} className="aria-pressed:bg-background aria-pressed:shadow-sm"
              onClick={() => { setSelected(null); setListing(listing === "ignored" ? null : "ignored") }}>
              <EyeOff /> 已忽略 {draft.ignored.length}
            </Button>
          )}
          <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
          {/* Lays the cards out afresh, by their links; kept only once saved. */}
          <Button variant="ghost" size="sm" disabled={editorBusy || formOpen || view.nodes.length < 2} onClick={() =>
            setDraft((current) => current && ({ ...current, positions: { ...current.positions, ...autoPositions(view.nodes, view.edges) } }))}>
            <LayoutGrid /> 自动排列
          </Button>
        </div>
      )}

      {(saveError || loadError) && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{saveError || loadError}</p>
          {editing && saveError && !review && <Button variant="outline" size="sm" disabled={saving || formOpen} onClick={reviewSave}>核对最新拓扑</Button>}
        </div>
      )}
      {review && comparison && (
        <section aria-label="核对拓扑修改" className="space-y-3 rounded-lg border p-4">
          <h3 className="text-sm font-medium">核对拓扑修改</h3>
          {comparison.conflicts.length === 0 ? (
            <p className="text-sm text-muted-foreground">两边的修改可以合并。应用后可继续编辑，再保存拓扑。</p>
          ) : comparison.conflicts.map((conflict) => (
            <fieldset key={conflict.key} className="space-y-2">
              <legend className="text-xs font-medium">{conflict.label}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(["draft", "latest"] as const).map((value) => {
                  const option = conflict[value]
                  return option && (
                    <label key={value} className="flex cursor-pointer items-start gap-2 rounded-md border p-2 text-sm">
                      <input type="radio" name={conflict.key} className="mt-1 accent-primary"
                        checked={review.choices[conflict.key] === value}
                        onChange={() => setReview({ ...review, choices: { ...review.choices, [conflict.key]: value } })} />
                      <span className="min-w-0 wrap-anywhere"><span className="block text-xs text-muted-foreground">{option.label}</span>{option.description}</span>
                    </label>
                  )
                })}
              </div>
            </fieldset>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={applyReview} disabled={unresolved}>应用合并</Button>
            <Button variant="ghost" size="sm" onClick={() => setReview(null)}>返回草稿</Button>
          </div>
        </section>
      )}
      {draft && !review && invalidReferences.length > 0 && (
        <section aria-label="失效连线" className="space-y-2 rounded-lg border p-4">
          <p role="alert" className="text-sm text-destructive">以下连线引用的端点或测量节点已不存在。请处理后保存。</p>
          <ul className="space-y-1 text-sm">
            {invalidReferences.map((edge) => (
              <li key={edge.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="wrap-anywhere">{nameOf(edge.from)} → {nameOf(edge.to)}:{edge.port}，由 {nameOf(`n:${edge.measurer}`)} 测量</span>
                <Button variant="ghost" size="sm" disabled={saving || formOpen} onClick={() => {
                  setDraft({ ...draft, edges: draft.edges.filter((item) => item.id !== edge.id) })
                  setSaveError("")
                }}>移除此连线</Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="flex flex-col gap-4 lg:flex-row">
        {view.nodes.length === 0 ? !panel && (
          <div className="min-w-0 flex-1 space-y-3 rounded-xl border px-4 py-12 text-center">
            <p className="text-sm text-muted-foreground">
              {monitored.length > 0 ? "还没有链路。" : "至少需要一个监控节点才能测量链路。"}
            </p>
            {monitored.length > 0
              ? <Button onClick={() => beginEdge()}><Plus /> 添加连线</Button>
              : nodesPage}
          </div>
        ) : (
          <div className="min-w-0 flex-1">
            <Canvas
              nodes={view.nodes}
              edges={view.edges}
              positions={view.positions}
              flag={flag}
              measurers={monitored}
              showAddress
              editing={canvasEditing}
              selected={selected}
              onSelect={editorBusy || formOpen ? undefined : (key) => {
                setListing(null)
                setSelected(key)
                if (key) requestAnimationFrame(() => detail.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }))
              }}
              onMove={canvasEditing ? (placed) => setDraft((current) => current && ({ ...current, positions: { ...current.positions, ...placed } })) : undefined}
              onConnect={canvasEditing ? beginEdge : undefined}
            />
          </div>
        )}
        {!below && detailCard}
      </div>
      {below && detailCard}

      {leaving && (
        <ConfirmDialog
          title="放弃未保存的拓扑修改？"
          description="离开后，本次对外部节点、连线和位置的修改都会丢失。"
          confirmLabel="放弃修改"
          onClose={() => { leaving(false); setLeaving(null) }}
          onConfirm={() => { leaving(true); setLeaving(null); stop() }}
        />
      )}
    </div>
  )
}
