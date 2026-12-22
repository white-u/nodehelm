import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createServer } from "vite"

// The panel and the default theme draw links from the same two files.
for (const file of ["LinkCanvas.tsx", "linkLayout.ts"]) {
  const admin = new URL(`../src/features/links/${file}`, import.meta.url)
  const theme = new URL(`../../web-theme/src/components/${file}`, import.meta.url)
  assert.equal(await readFile(admin, "utf8"), await readFile(theme, "utf8"), file)
}

const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null },
})

try {
  const { autoPositions, awaitingMeasurer, bundleOf, bundles, drawnNodes, CARD_H, CARD_W, cellAt, chains, COL, gridCells, PAD, ROW, handshake, latencyText, sampling, through, totalOf, usesAlternateMeasurer, validTcpPort } =
    await vite.ssrLoadModule("/src/features/links/linkLayout.ts")
  const { Canvas, Stats } = await vite.ssrLoadModule("/src/features/links/LinkCanvas.tsx")
  for (const port of [1, 443, 65535]) assert.equal(validTcpPort(port), true)
  for (const port of [0, -1, 65536, 22.5, NaN, Infinity]) assert.equal(validTcpPort(port), false)
  const unsampled = { probe: 1, state: "unknown", last: null }
  assert.equal(awaitingMeasurer(unsampled, false), true)
  assert.equal(awaitingMeasurer(unsampled, true), false)
  assert.equal(awaitingMeasurer(unsampled, undefined), false)
  assert.equal(awaitingMeasurer({ ...unsampled, probe: null }, false), false)
  assert.equal(awaitingMeasurer({ ...unsampled, state: "ok", last: 20 }, false), false)
  assert.equal(awaitingMeasurer({ ...unsampled, state: "down", last: -1 }, false), false)
  const hop = (key, from, to, port, listen) => ({
    key, from, to, port, listen, measurer: from.startsWith("n:") ? Number(from.slice(2)) : 1, auto: listen !== undefined,
    latency: 20, loss: 0, state: "ok", probe: 1, issue: null,
  })
  const entry = hop("a", "n:1", "n:2", 443, 1000)
  const anotherEntry = hop("b", "n:2", "n:3", 443, 2000)
  assert.deepEqual(chains([entry, anotherEntry]), [[entry], [anotherEntry]])
  const returnsToFirstNode = { ...anotherEntry, to: "n:1" }
  assert.deepEqual(chains([entry, returnsToFirstNode]), [[entry], [returnsToFirstNode]])
  assert.deepEqual(through(chains([entry, anotherEntry]), [entry, anotherEntry], "b").paths, [[anotherEntry]])

  const returnHop = { ...returnsToFirstNode, listen: 443, port: 3000 }
  const landingHop = hop("c", "n:1", "n:3", 443, 3000)
  assert.deepEqual(chains([entry, returnHop, landingHop]), [[entry, returnHop, landingHop]])

  const manualEntry = hop("m:1", "x:external", "n:2", 2000)
  const manualHop = hop("m:2", "n:2", "x:landing", 443)
  assert.deepEqual(chains([entry, anotherEntry, manualEntry, manualHop]), [[entry], [manualEntry, anotherEntry], [manualHop]])
  for (const terminal of [
    { ...manualEntry, issue: "ambiguous_target" },
    { ...manualEntry, service: "Snell" },
    { ...manualEntry, service: "singbox" },
  ]) {
    assert.deepEqual(chains([terminal, anotherEntry]), [[terminal], [anotherEntry]], "stop at uncertain or service terminals")
  }

  const loop = [{ ...entry, issue: "loop" }, { ...returnHop, port: 1000, issue: "loop" }]
  assert.deepEqual(chains(loop), [loop])
  assert.equal(totalOf(loop).state, "down")

  const many = Array.from({ length: 101 }, (_, i) => ({ ...manualHop, key: `m:${i}` }))
  assert.equal(chains(many).length, many.length)

  const disabled = { ...entry, issue: "forward_down" }
  assert.equal(latencyText(disabled), "20 ms", "the downstream TCP handshake still answered")
  assert.deepEqual(totalOf([disabled]), { text: "异常", state: "down", ms: null })
  assert.deepEqual(totalOf([entry, { ...anotherEntry, issue: "service_down" }]), { text: "异常", state: "down", ms: null })
  assert.deepEqual(totalOf([{ ...entry, issue: "no_service" }]), { text: "≈ 20 ms", state: "ok", ms: 20 })
  assert.equal(totalOf([{ ...entry, issue: "ambiguous_target" }]).state, "unknown")
  assert.equal(totalOf([{ ...entry, management_stale: "source" }]).state, "unknown")
  assert.deepEqual(totalOf([{ ...manualHop, management_stale: "target" }]), { text: "≈ 20 ms", state: "ok", ms: 20 })
  assert.equal(totalOf([{ ...entry, issue: "over_limit", latency: null }]).state, "unknown")
  assert.deepEqual(totalOf([entry, { ...anotherEntry, state: "high" }]), { text: "≈ 40 ms", state: "high", ms: 40 })

  const stats = renderToStaticMarkup(createElement(Stats, { edges: [disabled], paths: [[disabled]] })).replace(/<[^>]+>/g, "")
  assert.match(stats, /0 \/ 1 条链路正常/)
  assert.doesNotMatch(stats, /估算均值/)
  assert.match(stats, /1 段异常/)

  const nodes = [
    { key: "n:1", id: 1, name: "入口", kind: "node", online: true },
    { key: "n:2", id: 2, name: "中转", kind: "node", online: true },
    { key: "x:landing", name: "站点", kind: "external" },
  ]
  const canvasProps = {
    nodes,
    positions: { "n:1": [36, 36], "n:2": [332, 36], "x:landing": [628, 36] },
    flag: () => null,
    selected: "n:1",
    onSelect: () => {},
  }
  const localForward = hop("a:local", "n:1", "n:1", 1000, 9000)
  const layoutEdges = [entry, manualHop]
  assert.deepEqual(autoPositions(nodes, [localForward, ...layoutEdges]), autoPositions(nodes, layoutEdges),
    "a same-node port handoff leaves the following hosts in route order")
  const canvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [entry, { ...manualHop, issue: "no_service" }] }))
  assert.match(canvas, /role="region" aria-label="链路拓扑" tabindex="0"/)
  assert.match(canvas, /<button type="button" aria-label="入口" aria-pressed="true"/)
  assert.match(canvas, /stroke-dasharray="5 4"/)
  assert.match(canvas, /<span>20 ms<\/span>/, "the topology draws latency only")
  assert.doesNotMatch(canvas, />TCP · /)
  assert.match(canvas, /aria-label="入口 → 中转 · realm 转发 · 监听 1000 · 目标端口 443/)
  assert.match(canvas, /aria-label="中转 → 站点 · 手动测量 · 目标端口 443 · TCP 握手正常 · 中位 20 ms · 未识别到目标端口的受管服务/)

  const pending = { ...manualHop, port: 0, latency: null, state: "unknown", pending: true }
  const pendingCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [pending] }))
  assert.match(pendingCanvas, /aria-label="中转 → 站点 · 手动测量 · 目标端口未填写 · 待保存/)
  assert.doesNotMatch(pendingCanvas, /TCP · 0/)

  // A hop as the canvas describes it, and a route's estimate from its hops.
  const hopDetails = (edge) => renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [edge] }))
    .match(/<button[^>]*aria-label="([^"]*)"[^>]*aria-pressed/g).filter((tag) => tag.includes(" → ") && tag.includes("目标端口")).join("\n")
  const lastHop = { ...manualHop, port: 8443, listen: 443, auto: true }
  assert.deepEqual(totalOf([entry, lastHop]), { text: "≈ 40 ms", state: "ok", ms: 40 })
  const down = { ...lastHop, state: "down", loss: 100, latency: null }
  assert.equal(totalOf([entry, down]).state, "down")
  assert.match(hopDetails(down), /TCP 握手全部失败/)
  assert.equal(totalOf([entry, down]).ms, null)
  const partial = { ...lastHop, state: "down", loss: 60, latency: 0 }
  assert.equal(latencyText(partial), "<1 ms")
  assert.equal(latencyText({ latency: null }), "—")
  assert.equal(totalOf([{ ...entry, latency: 0 }, { ...lastHop, latency: 0 }]).text, "<2 ms")
  assert.match(hopDetails(partial), /TCP 握手失败率偏高 · 中位 &lt;1 ms · 握手失败 60%/)
  assert.equal(totalOf([entry, partial]).state, "down")
  const partialCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [partial] }))
  assert.doesNotMatch(partialCanvas, />不通</)
  const intermittent = { ...lastHop, loss: 20 }
  assert.match(hopDetails(intermittent), /TCP 握手部分失败/)
  assert.equal(totalOf([entry, intermittent]).state, "ok")
  const stopped = { ...entry, issue: "forward_down" }
  assert.match(hopDetails(stopped), /TCP 握手正常.*转发规则未运行/)
  assert.equal(totalOf([stopped]).state, "down")
  const thirdParty = { ...lastHop, measurer: 1, state: "down", loss: 60 }
  assert.match(hopDetails(thirdParty), /入口 代测 · TCP 握手失败率偏高 · 中位 20 ms · 握手失败 60% · 实际链路待确认/)
  assert.deepEqual(totalOf([thirdParty]), { text: "—", state: "unknown", ms: null })
  const indirectCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [thirdParty] }))
  assert.match(indirectCanvas, /stroke="color-mix\(in srgb, var\(--muted-foreground\) 78%, transparent\)"/)
  assert.match(indirectCanvas, />代测</)
  assert.doesNotMatch(indirectCanvas, />20 ms</, "the alternate node's latency is not drawn on the configured hop")
  const indirect = { ...lastHop, measurer: 1, state: "down", latency: null }
  const indirectStats = renderToStaticMarkup(createElement(Stats, { edges: [indirect], paths: [[indirect]] })).replace(/<[^>]+>/g, "")
  assert.doesNotMatch(indirectStats, /段异常/)
  assert.match(indirectStats, /1 段待确认/)
  const offline = { ...lastHop, state: "unknown", latency: null, last: null, probe: 2, measurer_online: false }
  assert.match(hopDetails(offline), /等待测量节点上线/)
  assert.equal(totalOf([offline]).state, "unknown")
  const paused = { ...offline, probe_paused: true, issue: "ambiguous_target" }
  assert.equal(handshake(paused).text, "探测名额已满，暂停测量")
  assert.match(hopDetails(paused), /探测名额已满，暂停测量.*目标地址对应多个节点，实际归属待确认/)
  const stale = { ...lastHop, management_stale: "both" }
  assert.match(hopDetails(stale), /TCP 握手正常.*源转发规则与目标服务状态待确认/)
  assert.equal(totalOf([stale]).state, "unknown")
  const staleManual = { ...manualHop, management_stale: "target" }
  assert.match(hopDetails(staleManual), /TCP 握手正常.*目标服务状态待确认/)
  assert.equal(totalOf([staleManual]).text, "≈ 20 ms")

  const pair = nodes.slice(0, 2)
  const forward = hop("forward", "n:1", "n:2", 22)
  const reverse = hop("reverse", "n:2", "n:1", 443)
  const reverse2 = { ...reverse, key: "reverse2", port: 65535, latency: 890, loss: 49, issue: "no_service" }
  const bidirectional = [forward, reverse, reverse2]
  const positions = autoPositions(pair, bidirectional)
  const labelRows = (markup) => new Map(Array.from(
    markup.matchAll(/<button[^>]*aria-label="[^"]*目标端口 (\d+)[^"]*"[^>]*style="left:[\d.]+px;top:([\d.]+)px[;"]/g),
    ([, port, y]) => [Number(port), Number(y)],
  ))
  // Editing keeps every hop to pick; viewing draws parallel ones as one line.
  const drawPair = (placed, edges, editing = true) => renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: pair, positions: placed, edges, editing }))
  // A line's turns are the control points of its rounded corners.
  const lines = (markup) => Array.from(markup.matchAll(/<path d="(M[^"]+)" fill="none"/g), ([, d]) => d)
  const turns = (d) => Array.from(d.matchAll(/Q([\d.-]+),([\d.-]+)/g), ([, x, y]) => [Number(x), Number(y)])
  // A return turns down, along its lane, and up again: [departure, lane, approach, arrival].
  const detours = (markup) => lines(markup).map(turns).filter((t) => t.length === 4 && t[1][1] === t[2][1] && t[1][1] > t[0][1])
    .map(([[departure], [, lane], [approach], [, arrival]]) => [departure, lane, approach, arrival])
  const canvasSize = (markup) => markup.match(/<svg[^>]*class="pointer-events-none absolute inset-0 overflow-visible" width="(\d+)" height="(\d+)"/).slice(1).map(Number)
  const routes = drawPair(positions, bidirectional)
  const rows = labelRows(routes)
  assert.ok(positions["n:2"][0] - positions["n:1"][0] - CARD_W >= 100, "the normal gutter fits a latency, loss and warning")
  assert.equal(rows.size, 3)
  assert.ok(rows.get(443) - rows.get(22) >= 22, "the reverse label is separate from the forward label")
  assert.ok(rows.get(65535) - rows.get(443) >= 22, "parallel return labels cannot cover each other")
  const [width, height] = canvasSize(routes)
  const returnPaths = detours(routes)
  assert.deepEqual(returnPaths.map(([, lane]) => lane), [rows.get(443), rows.get(65535)])
  assert.notEqual(returnPaths[0][0], returnPaths[1][0], "parallel returns leave the source on separate tracks")
  assert.notEqual(returnPaths[0][2], returnPaths[1][2], "parallel returns approach the target on separate tracks")
  assert.ok(returnPaths.every(([departure, lane, approach]) => departure < width && approach >= 0 && lane + 12 <= height))

  const viewed = drawPair(positions, bidirectional, false)
  assert.deepEqual([...labelRows(viewed).keys()], [22, 65535], "the two returns from 2 to 1 share a line, labelled by the worse one")
  assert.match(viewed, /aria-label="[^"]*目标端口 443[^"]*；[^"]*目标端口 65535/)
  assert.match(viewed, />×2</)
  const fanned = [hop("b1", "n:2", "n:3", 777, 6661), hop("b2", "n:2", "n:4", 888, 6662)]
  assert.equal(bundles(fanned).length, 2, "hops to different nodes stay separate lines")
  assert.deepEqual(bundleOf(bidirectional, "reverse2").map((e) => e.port), [65535, 443])
  const focusedReturn = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: pair, positions, edges: bidirectional, selected: "reverse" }))
  assert.match(viewed, />890 ms</)
  assert.doesNotMatch(focusedReturn, />890 ms</, "the chosen port replaces the slowest port on the shared line")
  assert.match(focusedReturn, />×2</)
  const ignoredHop = hop("gone", "n:2", "n:3", 443, 6663)
  const kept = drawnNodes([...pair, { ...pair[0], key: "n:3", id: 3 }, { ...pair[0], key: "x:site", kind: "external" }], [forward], [ignoredHop, { ...ignoredHop, to: "x:site" }])
  assert.deepEqual(kept.map((n) => n.key), ["n:1", "n:2", "x:site"], "a card left with only ignored hops is not drawn; an external stays")

  // Saved positions are read as grid cells: nearly touching cards side by side share a
  // column, so the second goes under the first and is reached through the bottom.
  const close = drawPair({ "n:1": [0, 36], "n:2": [196, 36] }, [forward], false)
  const [closePath] = lines(close)
  assert.match(closePath, new RegExp(`^M[\\d.]+,${PAD + CARD_H} V`), "it leaves the source through its bottom")
  assert.match(closePath, new RegExp(` V${PAD + ROW}$`), "and enters the target at its top")
  assert.equal(detours(close).length, 0)
  // Level cards in neighbouring columns are joined by one straight line.
  assert.deepEqual(lines(drawPair({ "n:1": [36, 36], "n:2": [420, 40] }, [forward], false)),
    [`M${PAD + CARD_W},${PAD + CARD_H / 2} H${PAD + COL}`])

  // The user's chain: a start and Po0 into two entries, which forward to two landings.
  const chain = ["l:3", "n:24", "n:17", "n:21", "n:10", "n:9"].map((key) => ({ key }))
  const link = (from, to) => ({ from, to })
  const chainEdges = [link("l:3", "n:17"), link("l:3", "n:21"), link("n:24", "n:21"), link("n:17", "n:10"), link("n:21", "n:10"), link("n:21", "n:9")]
  const cellOf = (placed) => Object.fromEntries([...placed].map(([key, { c, r }]) => [key, `${c}:${r}`]))
  const expected = { "l:3": "0:0", "n:24": "0:1", "n:17": "1:0", "n:21": "1:1", "n:10": "2:0", "n:9": "2:1" }
  assert.deepEqual(cellOf(gridCells(chain.map((n) => n.key), {}, chainEdges)), expected,
    "cards are ordered by their neighbours, so lines run level where they can")
  // A layout saved before the grid keeps its arrangement; an unsaved start goes beside its entry.
  const legacy = { "n:10": [734, 34], "n:17": [333, 35], "n:21": [342, 278], "n:24": [29, 289], "n:9": [767, 310] }
  assert.deepEqual(cellOf(gridCells(chain.map((n) => n.key), legacy, chainEdges)), expected)
  // Several starts into one entry lead the layout; another chain runs level beneath them.
  const tested = ["n:24", "n:17", "n:21", "n:10", "n:9", "l:1", "l:3", "l:5"]
  const testedEdges = [link("l:1", "n:17"), link("l:3", "n:17"), link("l:5", "n:17"), link("n:24", "n:21"), link("n:17", "n:10"), link("n:21", "n:10"), link("n:21", "n:9")]
  assert.deepEqual(cellOf(gridCells(tested, {}, testedEdges)),
    { "l:1": "0:0", "l:3": "0:1", "l:5": "0:2", "n:24": "0:3", "n:17": "1:1", "n:21": "1:3", "n:10": "2:1", "n:9": "2:3" })
  // Two cards falling on one cell are kept apart.
  assert.deepEqual(cellOf(gridCells(["a", "b"], { a: cellAt({ c: 0, r: 0 }), b: [PAD + 10, PAD + 10] })), { a: "0:0", b: "0:1" })
  const chainNodes = chain.map(({ key }) => ({ ...nodes[0], key, id: undefined, name: key }))
  const chainHops = chainEdges.map(({ from, to }, i) => hop(`c${i}`, from, to, 443, 1000 + i))
  const chainMarkup = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: chainNodes, edges: chainHops, positions: legacy }))
  const level = lines(chainMarkup).filter((d) => /^M[\d.]+,[\d.]+ H[\d.]+$/.test(d))
  assert.equal(level.length, 2, "a hop that is a card's only arrow runs straight between level cards")
  // Arrows into one card share its edge evenly about the middle, in the order their lines come from.
  const end = (d) => {
    const after = Array.from(d.matchAll(/Q[\d.-]+,[\d.-]+ ([\d.-]+),([\d.-]+)/g)).at(-1)
    return [Number(d.match(/H([\d.-]+)$/)[1]), Number(after ? after[2] : d.match(/^M[\d.-]+,([\d.-]+)/)[1])]
  }
  const arrows = Map.groupBy(lines(chainMarkup).map(end), ([x, y]) => `${x}:${Math.floor((y - PAD) / ROW)}`)
  const pairs = [...arrows.values()].filter((list) => list.length === 2)
  assert.equal(pairs.length, 2, "two cards have two arrows each")
  for (const [[, a], [, b]] of pairs) {
    const middle = (a + b) / 2
    assert.ok(Math.abs(b - a) >= CARD_H / 3 - 1 && Math.abs(b - a) <= CARD_H / 2, "two arrows sit about the thirds of the edge")
    assert.equal((middle - PAD - CARD_H / 2) % ROW, 0, "about the card's middle")
  }
  // Level cards with an empty column between run straight even into a card with two arrows,
  // stepping to their arrow just before it rather than down through the channel.
  const across = ["n:1", "n:2", "n:3"].map((key) => ({ ...nodes[0], key, id: Number(key.slice(2)), name: key }))
  const acrossMarkup = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: across, edges: [hop("x1", "n:1", "n:2", 443, 1001), hop("x2", "n:3", "n:2", 443, 1002)],
    positions: { "n:1": cellAt({ c: 0, r: 0 }), "n:2": cellAt({ c: 2, r: 0 }), "n:3": cellAt({ c: 1, r: 1 }) } }))
  const [levelLine] = lines(acrossMarkup).filter((d) => d.startsWith(`M${PAD + CARD_W},${PAD + CARD_H / 2} `))
  assert.ok(levelLine, "the level hop leaves its card's middle")
  assert.ok(turns(levelLine).every(([, y]) => Math.abs(y - PAD - CARD_H / 2) <= CARD_H / 2), "and never leaves the row")
  const labelSpots = Array.from(chainMarkup.matchAll(/style="left:([\d.]+)px;top:([\d.]+)px;color/g), ([, x, y]) => [Number(x), Number(y)])
  assert.equal(labelSpots.length, chainHops.length)
  assert.ok(labelSpots.every(([x, y], i) => labelSpots.every(([ox, oy], j) => i === j || Math.abs(x - ox) >= 72 || Math.abs(y - oy) >= 24)),
    "no label covers another")

  // Chosen latency monitors start chains at the entries running them.
  const card = (key, name, kind = "node") => ({ key, id: kind === "node" ? Number(key.slice(2)) : undefined, kind, name, address: "", label: "", country: "", managed: false, services: [] })
  const seen = [card("l:7", "广州移动", "origin"), card("l:8", "北京联通", "origin"), card("n:1", "入口", "node"), card("n:2", "出口"), card("n:3", "落地"), card("n:4", "备用落地")]
  const start = (task, latency) => ({ ...hop(`p:${task}:1`, `l:${task}`, "n:1", 0), auto: false, measurer: 1, ping: { task, interval: 60 }, latency })
  const route = [hop("a1", "n:1", "n:2", 2000, 1000), hop("a2", "n:2", "n:3", 443, 2000), hop("b1", "n:1", "n:4", 443, 1001)]
  // A manually attached start may enter an existing route at its relay.
  const viaRelay = { ...start(9, 30), key: "p:9:2", to: "n:2", measurer: 2, probe: null, ping: { task: 9, interval: 125, linked: true } }
  const cadence = { interval: 20, count: 15, window: 300 }
  assert.deepEqual(sampling(route[0], cadence), { interval: 20, count: 15, window: "5 分钟" })
  assert.deepEqual(sampling(viaRelay, cadence), { interval: 125, count: 5, window: "625 秒" })
  const local = hop("local", "n:2", "n:2", 2000, 2100)
  assert.deepEqual(chains([viaRelay, local, route[1]]), [[viaRelay, local, route[1]]], "local handoff is not a second route")
  const sharedEntry = hop("other", "n:4", "n:2", 2000, 1002)
  const branch = hop("branch", "n:2", "n:4", 443, 2001)
  const via = chains([viaRelay, ...route, sharedEntry, branch])
  assert.deepEqual(via.map(path => path.map(e => e.key)), [
    ["p:9:2", "a2"], ["p:9:2", "branch"], ["a1", "a2"], ["b1"], ["other", "a2"],
  ], "shared suffixes appear once per start and independent upstream routes remain")
  assert.equal(totalOf(via[0]).ms, 50)
  assert.deepEqual([...through(via, [viaRelay, ...route, sharedEntry, branch], viaRelay.from).keys].sort(),
    ["a2", "branch", "l:9", "n:2", "n:3", "n:4", "p:9:2"], "highlight downstream branches but not upstream rules")
  assert.deepEqual(chains([viaRelay, route[0]]), [[viaRelay], [route[0]]], "a terminal has no onward hop")
  assert.deepEqual(chains([viaRelay, ...loop]), [[viaRelay, loop[1], loop[0]]], "enter a loop at the chosen relay only once")
  const offlineStart = { ...viaRelay, measurer_online: false, state: "unknown", last: null, latency: null }
  assert.equal(handshake(offlineStart).text, "等待测量节点上线")
  assert.equal(handshake({ ...offlineStart, measurer_online: true }).text, "等待采样")
  assert.equal(handshake({ ...offlineStart, pending: true }).text, "待保存")
  assert.equal(handshake({ ...viaRelay, measurer_online: false, last: 30 }).text, "TCP 握手正常")
  const all = [start(7, 30), start(8, 50), ...route]
  const started = chains(all)
  assert.deepEqual(started.map((p) => p.map((e) => e.key)), [
    ["p:7:1", "a1", "a2"], ["p:7:1", "b1"], ["p:8:1", "a1", "a2"], ["p:8:1", "b1"],
  ], "each start goes on along every route from its entry, which it replaces")
  assert.deepEqual(chains(route).map((p) => p[0].key), ["a1", "b1"], "without a start the entry's routes stand alone")
  assert.equal(totalOf(started[0]).text, "≈ 70 ms", "the start counts toward the whole route")
  assert.equal(usesAlternateMeasurer(all[0]), false, "the entry measures its own users' hop")
  assert.equal(handshake({ ...all[0], state: "unknown", latency: null }).text, "等待采样")
  const startCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: seen, edges: all, positions: autoPositions(seen, all) }))
  assert.match(startCanvas, /aria-label="广州移动 → 入口 · 延迟监控 · 由 入口 测量 · TCP 握手正常 · 中位 30 ms"/)
  assert.match(startCanvas, /<span>30 ms<\/span>/)
  assert.doesNotMatch(startCanvas, />代</, "an entry measuring its own start hop is not marked")
  // A start linked to a node that cannot be reached from the region is measured by a stand-in.
  const borrowed = { ...hop("p:7:3", "l:7", "n:3", 0), auto: false, measurer: 4, ping: { task: 7, interval: 60, linked: true }, latency: 30 }
  assert.equal(totalOf([borrowed]).ms, 30, "a regional stand-in provides an estimate")
  const standIn = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: seen, edges: [borrowed, ...route], positions: autoPositions(seen, [borrowed, ...route]) }))
  assert.match(standIn, /aria-label="广州移动 → 落地 · 延迟监控 · 由 备用落地 代测/)
  assert.match(standIn, /title="由其他节点代测"[^>]*>代</)
  assert.deepEqual(drawnNodes(seen, route).map((n) => n.key), ["n:1", "n:2", "n:3", "n:4"], "a start without hops is not drawn")
  // Starts into one card enter it at heights of their own, and a
  // level stretch hops over a line it crosses.
  const fan = [card("l:7", "广州移动", "origin"), card("l:8", "北京联通", "origin"), card("l:9", "上海电信", "origin"), card("n:1", "入口"), card("n:2", "出口")]
  const into = [start(7, 30), { ...start(8, 50), key: "p:8:1" }, { ...start(9, 40), key: "p:9:2", to: "n:2" }, { ...start(9, 45), key: "p:9:1" }]
  const fanned2 = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: fan, edges: into, positions: {
    "l:7": cellAt({ c: 0, r: 0 }), "l:8": cellAt({ c: 0, r: 2 }), "l:9": cellAt({ c: 0, r: 1 }), "n:1": cellAt({ c: 1, r: 1 }), "n:2": cellAt({ c: 1, r: 0 }),
  } }))
  const ends = lines(fanned2).map((d) => Number(d.match(/V([\d.]+)(?: Q[^ ]+ [\d.]+,([\d.]+))? H[\d.]+$/)?.[2] ?? d.match(/,([\d.]+) H[\d.]+$/)?.[1]))
  assert.equal(new Set(ends.filter((y, i) => into[i] && into[i].to === "n:1")).size, 3, "three starts enter the same card at three heights")
  assert.equal((fanned2.match(/strokeDasharray="2 4"|stroke-dasharray="2 4"/g) ?? []).length, 4)
  assert.doesNotMatch(fanned2, /<animate/)
  const crossing = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: fan, edges: [{ ...start(7, 30), key: "p:7:2", to: "n:2" }, { ...start(9, 45), key: "p:9:1" }], positions: {
    "l:7": cellAt({ c: 0, r: 0 }), "l:9": cellAt({ c: 0, r: 1 }), "n:1": cellAt({ c: 1, r: 1 }), "n:2": cellAt({ c: 1, r: 2 }),
  } }))
  assert.match(crossing, /<path d="M[\d.]+,[\d.]+ H[\d.]+ a4,4 0 0 1 8,0 H[\d.]+" fill="none"/, "the level line hops over the one it crosses")
  const lit = through(started, all, "l:7")
  assert.deepEqual(lit.paths.map((p) => p[0].key), ["p:7:1", "p:7:1"])
  assert.ok(["n:1", "n:2", "n:3", "n:4"].every((key) => lit.keys.has(key)) && !lit.keys.has("l:8"))
  console.log("TCP chain tests cover listening ports, forward and return routing, and displayed TCP targets")
  console.log("Chosen latency monitors start chains at their entries and draw their latency")
} finally {
  await vite.close()
}
