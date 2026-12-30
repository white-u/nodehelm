// Exercise the built theme, intercepting the local preview's API requests.
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { preview } from "vite"

const { chromium } = createRequire(process.env.PLAYWRIGHT_PACKAGE ?? import.meta.url)("playwright")
const root = fileURLToPath(new URL("../", import.meta.url))
const server = await preview({ root, preview: { host: "127.0.0.1", port: 0, open: false, proxy: {} } })
const base = `http://127.0.0.1:${server.httpServer.address().port}`
let browser
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BINARY })
  const page = await browser.newPage()
  page.setDefaultTimeout(5_000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.clock.install()

  const node = {
    id: 1, name: "回归测试节点", sort: 1, public: true, online: true, country: "", last_seen: 0,
    metrics: null, os: "Debian", kernel: "", arch: "", virt: "none", cpu_name: "", cpu_cores: 0,
    mem_total: 0, swap_total: 0, disk_total: 0, agent_version: "", price: 0, expires_at: null,
  }
  let list = { nodes: [node] }
  await page.routeWebSocket("**/api/ws?*", (socket) => socket.send(JSON.stringify(list)))
  await page.route("**/api/me", (route) => route.fulfill({ json: { authed: true, public_page: true, site_name: "路线测试" } }))
  await page.route("**/api/nodes", (route) => route.fulfill({ json: list }))
  await page.route("**/api/nodes/1/metrics?*", (route) => route.fulfill({ json: { metrics: [], ping: [], probes: {} } }))
  await page.route("**/api/themes/default/config", (route) => route.fulfill({ json: {} }))

  const trace = (ts, label) => ({
    ts, reached: false, entry: "上海", chain: [{ stage: 1, label }, { stage: 2, label: "中转" }, { stage: 3, label: "国内网络" }],
    hops: [{
      ttl: 1, ips: ["2001:db8:1234:5678:abcd:abcd:abcd:ffff", "192.0.2.1"], stage: 1, kind: "node",
      title: "网关", sub: "示例网络", sent: 3, recv: 1, best: 101, avg: 103.5,
    }, {
      ttl: 2, ips: ["192.0.2.2"], stage: 2, kind: "node", title: "中转", sub: "", sent: 3, recv: 1, best: 20, avg: 20,
    }, {
      ttl: 3, ips: ["192.0.2.3"], stage: 2, kind: "node", title: "中转", sub: "", sent: 3, recv: 2, best: 40, avg: 80,
    }],
  })
  const summary = { carrier: "联通", level: "opt", line: "联通" }
  const change = (ts) => ({ ts, kind: "up", before: summary, after: summary })
  const tasks = [
    { id: 1, name: "线路甲", interval: 600, latest: trace(200, "甲的最新路径"), changes: [change(180), change(160)] },
    { id: 2, name: "线路乙", interval: 600, latest: trace(190, "乙的最新路径"), changes: [] },
  ]

  // Capture requests and delay the response until the test has interacted
  // with the page. The local preview serves the same code as the embedded UI.
  const delayed = new EventEmitter()
  await page.route("**/api/nodes/1/routes/1?ts=*", (route) => {
    const ts = Number(new URL(route.request().url()).searchParams.get("ts"))
    delayed.emit(`history:${ts}`, route)
  })
  let statusReads = 0
  let holdStatus = false
  await page.route("**/api/nodes/1/routes", (route) => {
    statusReads++
    if (holdStatus) {
      delayed.emit("status", route)
      return
    }
    return route.fulfill({ json: { tasks } })
  })
  await page.route("**/api/nodes/1/routes/*/run", (route) => route.fulfill({ json: {} }))

  assert.ok((await page.goto(`${base}/node/1`)).ok())
  await page.getByRole("button", { name: "路由", exact: true }).click().catch(async (error) => {
    throw new Error(`Route tab unavailable. Page error: ${errors.join(", ")}. Page: ${await page.locator("body").innerText()}`, { cause: error })
  })
  await page.getByText("甲的最新路径", { exact: true }).waitFor()

  await page.getByText("上海入口", { exact: true }).waitFor()

  async function beginHistory(index, ts) {
    const pending = once(delayed, `history:${ts}`, { signal: AbortSignal.timeout(7_000) })
    await page.getByRole("button", { name: "查看", exact: true }).nth(index).click()
    return (await pending)[0]
  }
  const cancelledHistory = (ts) => page.waitForEvent("requestfailed", (request) => request.url().endsWith(`/routes/1?ts=${ts}`))

  const first = page.getByRole("button", { name: "线路甲", exact: true })
  const second = page.getByRole("button", { name: "线路乙", exact: true })
  const start = page.getByRole("button", { name: "立即检测", exact: true })
  const busy = page.getByRole("button", { name: "检测中…", exact: true })

  await beginHistory(0, 180)
  const switched = cancelledHistory(180)
  await second.click()
  await switched
  await page.getByText("乙的最新路径", { exact: true }).waitFor()
  assert.equal(await page.getByText("历史记录", { exact: true }).count(), 0)

  await first.click()
  await beginHistory(0, 180)
  const displaced = cancelledHistory(180)
  const history = await beginHistory(1, 160)
  await displaced
  await history.fulfill({ json: trace(160, "甲的旧路径") })
  await page.getByText("甲的旧路径", { exact: true }).waitFor()
  await page.getByRole("button", { name: "返回最新", exact: true }).click()
  await page.getByText("甲的最新路径", { exact: true }).waitFor()

  await page.clock.fastForward(55_000)
  holdStatus = true
  const pending = once(delayed, "status", { signal: AbortSignal.timeout(7_000) })
  const readsBeforeRun = statusReads
  await start.click()
  await busy.waitFor()
  // While a status read is held, several 3-second ticks pass and reach the
  // normal refresh point. None should send another read.
  await page.clock.runFor(9_000)
  const [status] = await pending
  await page.clock.runFor(9_000)
  assert.equal(statusReads, readsBeforeRun + 1)
  holdStatus = false
  tasks[0].latest = trace(210, "甲的新检测结果")
  await status.fulfill({ json: { tasks } })
  await page.getByText("甲的新检测结果", { exact: true }).waitFor()
  assert.equal(await start.isEnabled(), true)

  // Two runs started nine seconds apart must time out independently.
  holdStatus = true
  const missing = once(delayed, "status", { signal: AbortSignal.timeout(7_000) })
  await start.click()
  await busy.waitFor()
  await page.clock.runFor(9_000)
  const [unchanged] = await missing
  holdStatus = false
  await unchanged.fulfill({ json: { tasks } })
  await second.click()
  await start.click()
  await busy.waitFor()
  await first.click()
  await page.clock.fastForward(84_000)
  await page.getByRole("alert").getByText("检测没有按时返回，稍后刷新再看", { exact: true }).waitFor()
  assert.equal(await start.isEnabled(), true)
  await second.click()
  await busy.waitFor()
  assert.equal(await page.getByRole("alert").count(), 0)
  await page.clock.fastForward(10_000)
  await start.waitFor()
  assert.deepEqual(errors, [])
  console.log("route history follows the current selection and manual detection keeps a single read in flight")

  // The overview ranks the current group, independent of availability on other nodes.
  const metrics = {
    uptime: 100, cpu: 1, load: [0, 0, 0], mem_total: 1024, mem_used: 512, swap_total: 0, swap_used: 0,
    disk_total: 2048, disk_used: 1024, total_rx: 100, total_tx: 200, month_rx: 50, month_tx: 100, tcp: 3, udp: 4, procs: 20,
  }
  const names = ["节点0 · 测试", "Tencent-新加坡", "QDE-阿姆斯特丹", "Aliyun-香港 · Central"]
  list = { nodes: [[1, 0], [2, 1], [2, 1], [0, 4], [9, 9], [0, 0]].map(([net_rx, net_tx], i) => ({
    ...node, ...metrics, id: i + 1, name: names[i] ?? `节点${i} · 测试`, group: i === 5 ? "静默" : "常规",
    online: i !== 4, cpu_cores: 2, day_rx: i === 5 ? 1_000_000_000 : 0, day_tx: 20, traffic_base: i === 5 ? 1000 : 1024, traffic_limit: 0,
    public_remark: "访客说明", remark: "内部记录",
    metrics: { ...metrics, net_rx, net_tx },
  })) }
  await page.route("**/api/latency", (route) => route.fulfill({ json: {
    step: 180, until: 7200, nodes: { 1: {
      probes: { 1: "电信", 2: "联通" }, loss: { 2: 100 },
      ping: [{ task_id: 1, ts: 7020, latency: 45, loss: 3 }, { task_id: 2, ts: 7200, latency: null }],
    } },
  } }))
  await page.goto(base)
  const leaders = page.getByRole("list", { name: /实时网速前三名/ })
  await leaders.waitFor()
  assert.deepEqual(await leaders.getByRole("listitem").evaluateAll((items) => items.map((item) => item.title)),
    [names[3], names[1], names[2]])
  for (const width of [1366, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 780 })
    const labels = leaders.locator("li > span:first-child")
    assert.deepEqual(await labels.allTextContents(), [names[3], names[1], names[2]])
    assert(await labels.evaluateAll(items => items.every(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)), `leader names fit at ${width}px`)
    if (width >= 1024) {
      const rows = await leaders.getByRole("listitem").evaluateAll(items => items.map(item => {
        const [name, speed] = item.children
        return [item.children.length, name.getBoundingClientRect().left, speed.getBoundingClientRect().right]
      }))
      assert(rows.every(([count, left, right]) => count === 2 && left === rows[0][1] && right === rows[0][2]),
        `only aligned names and speeds at ${width}px`)
    }
  }
  // Changing speeds and leaders move nothing in the summary.
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 780 })
    const tiles = await Promise.all(["在线节点", "今日流量", "累计流量", "实时网速"].map((text) => page.getByText(text, { exact: true }).first().boundingBox()))
    assert(tiles.slice(1).every((box, i) => box.y > tiles[i].y + 20 || box.x > tiles[i].x), `live speed comes last at ${width}px`)
  }
  await page.setViewportSize({ width: 320, height: 780 })
  const overview = list
  const places = {}
  for (const [low, high] of [[1, 2], [1023.9 * 1024, 88.8 * 1024], [1023.9 * 1024 ** 2, 1023.9 * 1024 ** 2], [4.4 * 1024 ** 3, 9.9 * 1024 ** 2]]) {
    list = { nodes: overview.nodes.map((item, i) => ({ ...item, metrics: { ...item.metrics, net_rx: i < 4 ? low * (i === 1 ? 1 : 0.2) : 0, net_tx: i < 4 ? high * (i === 2 ? 1 : 0.1) : 0 } })) }
    await page.goto(base)
    await leaders.waitFor()
    for (const width of [1366, 1024, 390, 320]) {
      await page.setViewportSize({ width, height: 780 })
      const now = await leaders.evaluate((ol) => {
        const box = (el) => { const { left, width } = el.getBoundingClientRect(); return [left, width].map(Math.round) }
        const flow = ol.parentElement.previousElementSibling
        return [...flow.children, ...flow.querySelectorAll("*"), ol, ...ol.children, ...(innerWidth < 768 ? [] : ol.querySelectorAll("li > :last-child"))].map(box)
      })
      assert.deepEqual(now, places[width] ??= now, `speeds stay in place at ${width}px`)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    }
  }
  list = overview
  await page.goto(base)
  await page.setViewportSize({ width: 1280, height: 780 })
  await page.getByText("丢包率", { exact: true }).waitFor()
  assert.deepEqual(await page.getByTitle("图示时段丢包率").allTextContents(), ["0%", "100%"])
  await page.getByText("954 MiB", { exact: true }).waitFor()
  await page.getByTitle(/^\d{2}:\d{2} · 45 ms$/).waitFor()
  await page.getByTitle(/^\d{2}:\d{2} · 超时$/).waitFor()
  await page.getByTitle("无数据", { exact: true }).first().waitFor()
  await page.getByTitle(/当前时段暂无数据，上一时段/).getByLabel("上一时段").waitFor()
  assert.equal(await page.getByLabel("上一时段").count(), 1)
  await page.setViewportSize({ width: 320, height: 780 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.getByRole("button", { name: /静默/ }).click()
  await leaders.getByText("0 B/s").waitFor()
  await page.getByText("1.00 GB", { exact: true }).waitFor()
  assert.equal(await leaders.getByRole("listitem").count(), 1)
  assert.deepEqual(errors, [])
  await page.route("**/api/nodes/1/metrics?*", (route) => route.fulfill({ json: {
    metrics: [], probes: { 1: "湖北移动", 2: "湖北联通" }, loss: { 2: 100 },
    ping: [{ task_id: 1, ts: 7200, latency: 1 }, { task_id: 2, ts: 7200, latency: null }],
  } }))
  await page.getByRole("button", { name: /常规/ }).click()
  await page.getByRole("button", { name: /节点0 · 测试/ }).last().click()
  const config = page.locator("details").filter({ hasText: "节点配置" })
  await config.waitFor()
  await page.getByText("访客说明").waitFor()
  await page.getByText("内部记录").waitFor()
  assert.equal(await config.evaluate((el) => el.open), false)
  await config.locator("summary").click()
  await page.getByRole("button", { name: "网络延迟" }).click()
  const mobile = page.getByRole("button", { name: /湖北移动/ })
  await mobile.waitFor()
  assert.match(await mobile.innerText(), /0%/)
  await mobile.click()
  await page.getByText("所选线路在这段时间内全部超时").waitFor()
  await page.getByRole("button", { name: /湖北联通/ }).click()
  await page.getByRole("button", { name: "显示全部" }).click()
  assert.equal(await mobile.getAttribute("aria-pressed"), "true")
  assert.equal(await config.evaluate((el) => el.open), true)
  await page.getByRole("button", { name: "路由", exact: true }).click()
  await page.locator("td").filter({ hasText: "67%" }).waitFor()
  await page.locator("td").filter({ hasText: "2001:db8" }).waitFor()
  const merged = page.locator("tr").filter({ hasText: "192.0.2.3" })
  await merged.getByText(/20\.0 \/ 60\.0/).waitFor()
  assert.match(await merged.innerText(), /50%/)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.getByRole("button", { name: "返回节点列表" }).click()
  assert.equal(await page.getByRole("button", { name: /常规/ }).getAttribute("aria-pressed"), "true")
  assert.deepEqual(errors, [])
  await page.route("**/api/me", (route) => route.fulfill({ json: { authed: false, public_page: true, site_name: "路线测试" } }))
  await page.goto(base + "/node/1")
  await page.getByText("访客说明").waitFor()
  assert.equal(await page.getByText("内部记录").count(), 0)
  assert.deepEqual(errors, [])
  console.log("mobile details expose loss and addresses, restore lines and keep the selected group")
  console.log("overview respects group, online state, tied speeds, zero throughput and packet loss")
} finally {
  await browser?.close()
  const closed = once(server.httpServer, "close")
  server.httpServer.close()
  await closed
}
