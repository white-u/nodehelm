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
  const list = { nodes: [node] }
  await page.routeWebSocket("**/api/ws?*", (socket) => socket.send(JSON.stringify(list)))
  await page.route("**/api/me", (route) => route.fulfill({ json: { authed: true, public_page: true, site_name: "路线测试" } }))
  await page.route("**/api/nodes", (route) => route.fulfill({ json: list }))
  await page.route("**/api/nodes/1/metrics?*", (route) => route.fulfill({ json: { metrics: [], ping: [], probes: {} } }))
  await page.route("**/api/themes/default/config", (route) => route.fulfill({ json: {} }))

  const trace = (ts, label) => ({ ts, reached: false, hops: [], chain: [{ stage: 1, label }] })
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
} finally {
  await browser?.close()
  const closed = once(server.httpServer, "close")
  server.httpServer.close()
  await closed
}
