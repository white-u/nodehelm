import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createServer } from "vite"

const adminCanvas = new URL("../src/features/links/LinkCanvas.tsx", import.meta.url)
const themeCanvas = new URL("../../web-theme/src/components/LinkCanvas.tsx", import.meta.url)
assert.equal(await readFile(adminCanvas, "utf8"), await readFile(themeCanvas, "utf8"))

const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null },
})

try {
  const { autoPositions, awaitingMeasurer, Canvas, CARD_W, chains, COL, edgeNotices, fromVantage, handshake, HopDiagnostic, latencyText, ME, Monitor, PAD, placeVantage, RouteDetail, routeKey, routeNames, routeTitle, Stats, through, totalOf, validTcpPort, vantagePoints } =
    await vite.ssrLoadModule("/src/features/links/LinkCanvas.tsx")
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
  assert.match(stats, /0\/1 条链路正常/)
  assert.match(stats, /— ms 估算均值/)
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
  assert.match(canvas, />TCP · 443<\/span>/)
  assert.match(canvas, /aria-label="入口 → 中转 · realm 转发 · 监听 1000 · 目标端口 443/)
  assert.match(canvas, /aria-label="中转 → 站点 · 手动测量 · 目标端口 443 · TCP 握手正常 · 中位 20 ms · 未识别到目标端口的受管服务/)

  const pending = { ...manualHop, port: 0, latency: null, state: "unknown", pending: true }
  const pendingCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [pending] }))
  assert.match(pendingCanvas, /aria-label="中转 → 站点 · 手动测量 · 目标端口未填写 · 待保存/)
  assert.doesNotMatch(pendingCanvas, /TCP · 0/)

  // The monitor's row for a route, then the route as its panel shows it.
  const names = routeNames(nodes)
  const diagnostics = (path) => [
    renderToStaticMarkup(createElement(Monitor, { paths: [path], names, onSelect() {}, onClear() {} })),
    routeTitle(path, names),
    renderToStaticMarkup(createElement(RouteDetail, { path, names, nodes, onSelect() {} })),
  ].join("\n").replace(/<!--.*?-->/g, "")
  const lastHop = { ...manualHop, port: 8443, listen: 443, auto: true }
  const healthy = diagnostics([entry, lastHop])
  assert.match(healthy, /全程 ≈ 40 ms/)
  assert.match(healthy, /入口:1000 → 中转:443 → 站点:8443/)
  assert.match(healthy, /入口 → 中转 → 站点/, "the monitor names a route without its ports")
  const hopDetails = (edge) => renderToStaticMarkup(createElement(HopDiagnostic, {
    edge, index: 1, from: "中转", to: "站点", source: nodes.find(n => n.id === edge.measurer), onSelect() {},
  })).replace(/<!--.*?-->/g, "")
  const down = { ...lastHop, state: "down", loss: 100, latency: null }
  const failed = diagnostics([entry, down])
  assert.match(failed, /第 2 跳异常/)
  assert.match(hopDetails(down), /TCP 握手全部失败/)
  assert.doesNotMatch(failed, /≈/)
  const partial = { ...lastHop, state: "down", loss: 60, latency: 0 }
  assert.equal(latencyText(partial), "0 ms")
  assert.match(hopDetails(partial), /TCP 握手失败率偏高.*中位 0 ms.*握手失败 60%/)
  assert.match(diagnostics([entry, partial]), /第 2 跳异常/)
  const partialCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [partial] }))
  assert.match(partialCanvas, /TCP 握手失败率偏高 · 中位 0 ms · 握手失败 60%/)
  assert.doesNotMatch(partialCanvas, />不通</)
  const intermittent = { ...lastHop, loss: 20 }
  assert.match(hopDetails(intermittent), /TCP 握手部分失败/)
  assert.match(diagnostics([entry, intermittent]), /各跳可达，存在握手失败/)
  const stopped = { ...entry, issue: "forward_down" }
  assert.match(hopDetails(stopped), /转发规则未运行/)
  assert.match(hopDetails(stopped), /TCP 握手正常/)
  assert.match(diagnostics([stopped]), /第 1 跳异常/)
  const thirdParty = { ...lastHop, measurer: 1, state: "down", loss: 60 }
  assert.match(hopDetails(thirdParty), /由 入口 代测/)
  assert.match(diagnostics([thirdParty]), /第 1 跳待确认/)
  assert.match(hopDetails(thirdParty), /握手失败 60%/)
  assert.doesNotMatch(diagnostics([thirdParty]), /≈/)
  const indirectCanvas = renderToStaticMarkup(createElement(Canvas, { ...canvasProps, edges: [thirdParty] }))
  assert.match(indirectCanvas, /stroke="#94a3b8"/)
  assert.match(indirectCanvas, /入口 代测 · TCP 握手失败率偏高 · 中位 20 ms · 握手失败 60% · 实际链路待确认/)
  assert.match(indirectCanvas, />代测</)
  assert.doesNotMatch(indirectCanvas, />20 ms</, "the alternate node's latency is not drawn on the configured hop")
  const indirect = { ...lastHop, measurer: 1, state: "down", latency: null }
  const indirectStats = renderToStaticMarkup(createElement(Stats, { edges: [indirect], paths: [[indirect]] })).replace(/<[^>]+>/g, "")
  assert.match(indirectStats, /0 段异常/)
  assert.match(indirectStats, /1 段待确认/)
  const offline = { ...lastHop, state: "unknown", latency: null, last: null, probe: 2, measurer_online: false }
  assert.match(hopDetails(offline), /等待测量节点上线/)
  assert.match(diagnostics([offline]), /第 1 跳待确认/)
  const paused = { ...offline, probe_paused: true, issue: "ambiguous_target" }
  assert.equal(handshake(paused).text, "探测名额已满，暂停测量")
  assert.match(hopDetails(paused), /探测名额已满，暂停测量.*目标地址对应多个节点，实际归属待确认/)
  const stale = { ...lastHop, management_stale: "both" }
  assert.match(hopDetails(stale), /TCP 握手正常.*源转发规则与目标服务状态待确认/)
  assert.match(diagnostics([stale]), /第 1 跳待确认/)
  const staleManual = { ...manualHop, management_stale: "target" }
  assert.match(hopDetails(staleManual), /TCP 握手正常.*目标服务状态待确认/)
  assert.match(diagnostics([staleManual]), /全程 ≈ 20 ms/)

  const pair = nodes.slice(0, 2)
  const forward = hop("forward", "n:1", "n:2", 22)
  const reverse = hop("reverse", "n:2", "n:1", 443)
  const reverse2 = { ...reverse, key: "reverse2", port: 65535, latency: 890, loss: 49, issue: "no_service" }
  const bidirectional = [forward, reverse, reverse2]
  const positions = autoPositions(pair, bidirectional)
  const labelRows = (markup) => new Map(Array.from(
    markup.matchAll(/<button[^>]*aria-label="[^"]*目标端口 (\d+)[^"]*"[^>]*style="left:[\d.]+px;top:([\d.]+)px"/g),
    ([, port, y]) => [Number(port), Number(y)],
  ))
  const drawPair = (placed, edges) => renderToStaticMarkup(createElement(Canvas, { ...canvasProps, nodes: pair, positions: placed, edges }))
  const detours = (markup) => Array.from(markup.matchAll(/ d="M[\d.,]+ H([\d.]+) V([\d.]+) H([\d.]+) V([\d.]+)(?: H[\d.]+)?"/g),
    ([, departure, lane, approach, arrival]) => [Number(departure), Number(lane), Number(approach), Number(arrival)])
  const canvasSize = (markup) => markup.match(/<svg[^>]* width="(\d+)" height="(\d+)"/).slice(1).map(Number)
  const routes = drawPair(positions, bidirectional)
  const rows = labelRows(routes)
  assert.ok(positions["n:2"][0] - positions["n:1"][0] - CARD_W >= 160, "the normal gutter fits a five-digit port, latency, loss and warning")
  assert.equal(rows.size, 3)
  assert.ok(rows.get(443) - rows.get(22) >= 24, "the reverse label is separate from the forward label")
  assert.ok(rows.get(65535) - rows.get(443) >= 24, "parallel return labels cannot cover each other")
  const [width, height] = canvasSize(routes)
  const returnPaths = detours(routes)
  assert.deepEqual(returnPaths.map(([, lane]) => lane), [rows.get(443), rows.get(65535)])
  assert.notEqual(returnPaths[0][0], returnPaths[1][0], "parallel returns leave the source on separate tracks")
  assert.notEqual(returnPaths[0][2], returnPaths[1][2], "parallel returns approach the target on separate tracks")
  assert.ok(returnPaths.every(([departure, lane, approach]) => departure < width && approach >= 0 && lane + 12 <= height))

  // A position saved at the canvas origin needs room even when the adjacent cards are nearly touching.
  const close = drawPair({ "n:1": [0, 36], "n:2": [196, 36] }, [forward, reverse])
  const closeReturns = detours(close)
  const [closeWidth, closeHeight] = canvasSize(close)
  assert.equal(closeReturns.length, 2)
  assert.ok(closeReturns.every(([departure, lane, approach, arrival]) =>
    departure - approach >= 160 && departure < closeWidth && approach >= 0 && lane > arrival && lane + 12 <= closeHeight))
  // Test points fold into 我, seen from one of them at a time.
  const card = (key, name) => ({ key, id: Number(key.slice(2)), kind: "node", name, address: "", label: "", country: "CN", managed: false, services: [] })
  const seen = [card("n:10", "广州移动"), card("n:11", "上海电信"), card("n:1", "入口"), card("n:2", "出口"), card("n:3", "落地")]
  const first = (key, from, port, latency) => ({ ...hop(key, from, "n:1", port), auto: false, ping: { task: 7, interval: 60, forward: port === 1000 }, latency })
  const route = [hop("a1", "n:1", "n:2", 2000, 1000), hop("a2", "n:2", "n:3", 443, 2000)]
  const all = [first("p:7:10", "n:10", 1000, 30), first("p:7:11", "n:11", 1000, 50), first("p:8:10", "n:10", 22, 31), ...route]
  const points = vantagePoints(seen, all, [10, 11])
  assert.deepEqual(points.map((n) => n.key), ["n:10", "n:11"])
  assert.deepEqual(vantagePoints(seen, all, [11]).map((n) => n.key), ["n:11"], "only chosen nodes stand for 我")
  assert.deepEqual(vantagePoints(seen, all, []), [])
  assert.deepEqual(vantagePoints(seen, route, [1, 2]), [], "a node with forwarding rules is no test point")
  const fromShanghai = fromVantage(seen, all, points, "n:11")
  assert.deepEqual(fromShanghai.nodes.map((n) => n.key), [ME, "n:1", "n:2", "n:3"])
  assert.deepEqual(fromShanghai.edges.filter((e) => e.from === ME).map((e) => e.key), ["p:7:11"])
  assert.equal(fromVantage(seen, all, points, "gone").edges.find((e) => e.from === ME).key, "p:7:10", "an unknown point falls back to the first")
  const viewed = chains(fromShanghai.edges)
  assert.deepEqual(viewed.map((p) => p.map((e) => e.key)), [["p:7:11", "a1", "a2"]])
  assert.equal(totalOf(viewed[0]).text, "≈ 90 ms", "a first hop is measured by its own test point")
  const fromGuangzhou = fromVantage(seen, all, points, "n:10")
  assert.deepEqual(chains(fromGuangzhou.edges).map((p) => p.map((e) => e.key)), [["p:7:10", "a1", "a2"], ["p:8:10"]])
  assert.match(edgeNotices(all[2]).join(), /测的是 22 端口，不是转发端口/)
  assert.deepEqual(edgeNotices(all[0]), [])
  const placed = placeVantage({ ...autoPositions(fromShanghai.nodes, fromShanghai.edges), "n:1": [PAD, 200] }, fromShanghai.nodes, fromShanghai.edges)
  assert.equal(placed[ME][0], PAD)
  assert.ok(Object.entries(placed).every(([key, [x]]) => key === ME || x >= PAD + COL), "every other card is right of 我")
  assert.equal(placed[ME][1], 200)
  const viewNames = routeNames(fromShanghai.nodes, points)
  assert.equal(routeTitle(viewed[0], viewNames), "我（上海电信） → 入口:1000 → 出口:2000 → 落地:443")
  const compared = renderToStaticMarkup(createElement(RouteDetail, {
    path: viewed[0], names: viewNames, nodes: fromShanghai.nodes, vantage: { points, edges: all }, onSelect() {},
  }))
  assert.match(compared, /各测试点全程/)
  assert.match(compared, /广州移动 <span[^>]*>≈ 70 ms/)
  assert.match(compared, /上海电信 <span[^>]*>≈ 90 ms/)
  const routeLit = through(viewed, fromShanghai.edges, routeKey(viewed[0]))
  assert.deepEqual(routeLit.paths, [viewed[0]])
  assert.ok(["p:7:11", "a1", "a2", ME, "n:1", "n:2", "n:3"].every((key) => routeLit.keys.has(key)))
  console.log("TCP chain tests cover listening ports, forward and return routing, and displayed TCP targets")
  console.log("Chosen test points fold into 我, first hops chain on at the forwarding port, and a route compares by test point")
} finally {
  await vite.close()
}
