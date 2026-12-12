/// <reference types="node" />
import assert from "node:assert/strict"
import { api, groupsOf, latencyLevel, latencyRows, safeNodes, sample, speedHistory, STRIP, type Node } from "./api.ts"

const node = { id: 1, metrics: { uptime: 100, cpu: 1, load: [0.1, 0.2, 0.3],
  mem_total: 1024, mem_used: 512, swap_total: 0, swap_used: 0, disk_total: 2048, disk_used: 1024,
  net_rx: 10, net_tx: 20, total_rx: 100, total_tx: 200, month_rx: 50, month_tx: 100,
  tcp: 3, udp: 4, procs: 20 } } as Node
assert.equal(safeNodes([node])[0], node)
for (const patch of [{ load: null }, { load: [1, "bad", 3] }, { cpu: "bad" }, { net_rx: Infinity }]) {
  const bad = { ...node, metrics: { ...node.metrics, ...patch } } as unknown as Node
  const result = safeNodes([bad, node])
  assert.equal(result[0].metrics, null)
  assert.equal(result[1], node)
}
console.log("invalid live reports are isolated")

// Tabs follow the node order; ungrouped nodes and a hub without the field add none.
assert.deepEqual(groupsOf([{ group: "东京" }, { group: "" }, {}, { group: "香港" }, { group: "东京" }]), ["东京", "香港"])
console.log("groups follow the node order")

// Each group keeps its own throughput line beside the fleet's, and a group that
// empties stops being tracked.
const live = (group: string, rx: number) => ({ ...node, group, online: true, metrics: { ...node.metrics!, net_rx: rx, net_tx: 0 } }) as Node
sample([live("东京", 5), live("", 7), { ...live("东京", 9), online: false }])
assert.deepEqual([speedHistory.get(null)?.at(-1)?.rx, speedHistory.get("东京")?.at(-1)?.rx, speedHistory.get("")?.at(-1)?.rx], [12, 5, 7])
sample([live("", 1)])
assert.equal(speedHistory.has("东京"), false)
// A group may be named anything, the fleet's own key included.
sample([live("*", 5), live("", 7)])
assert.deepEqual([speedHistory.get(null)?.at(-1)?.rx, speedHistory.get("*")?.at(-1)?.rx], [12, 5])
console.log("throughput is kept per group")

// A timeout is retried, since the next attempt may take a live connection; a
// read cut off by it reads as a network failure, never as the browser's message.
{
  let calls = 0
  const timeout = () => new DOMException("signal timed out", "TimeoutError")
  globalThis.fetch = async () => {
    if (++calls < 3) throw timeout()
    return { ok: true, status: 200, json: async () => ({ nodes: [] }) } as unknown as Response
  }
  assert.deepEqual(await api("/nodes"), { nodes: [] })
  assert.equal(calls, 3)
  globalThis.fetch = async () => {
    throw timeout()
  }
  await assert.rejects(api("/nodes"), { status: 0, message: "网络连接失败，稍后再试" })
  globalThis.fetch = async () =>
    ({ ok: false, status: 503, headers: new Headers({ "content-type": "text/plain" }), text: async () => { throw new DOMException("aborted", "AbortError") } }) as unknown as Response
  await assert.rejects(api("/nodes"), { status: 0 })
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse("<html>") }) as unknown as Response
  await assert.rejects(api("/nodes"), { status: 200, message: "收到的不是状态数据，稍后再试" })
  console.log("timeouts are retried and read as network failures")
}

// Leaving a view cancels a GET without consuming its timeout retries.
{
  const controller = new AbortController()
  let calls = 0
  globalThis.fetch = async (_input, options) => {
    calls++
    controller.abort()
    options?.signal?.throwIfAborted()
    throw new Error("the request must receive the caller's cancellation")
  }
  await assert.rejects(api("/nodes/1/routes", controller.signal), { name: "AbortError" })
  assert.equal(calls, 1)
}

{
  const overview = {
    step: 180, since: 0, until: 7_250,
    nodes: { "1": {
      probes: { "5": "电信", "6": "联通", "7": "移动", "8": "海外" },
      ping: [
        { task_id: 5, ts: 7_020, latency: 40 }, { task_id: 5, ts: 7_200, latency: null, loss: 100 },
        { task_id: 6, ts: 3_780, latency: 60 }, { task_id: 6, ts: 7_020, latency: 61 },
        { task_id: 7, ts: 5_000, latency: 70 }, { task_id: 8, ts: 7_200, latency: 90 },
      ],
      loss: { "5": 50 },
    } },
  }
  const rows = latencyRows(overview, 1, "")
  assert.deepEqual(rows.map((r) => r.name), ["电信", "联通", "移动"])
  assert.equal(rows[0].blocks.length, STRIP)
  assert.equal(rows[0].current, null, "the newest bucket timed out")
  assert.equal(rows[0].loss, 50)
  assert.equal(rows[1].current, 61, "the bucket in progress has not reported yet")
  assert.equal(rows[1].blocks[0]?.ts, 3_780, "the oldest block is an hour back")
  assert.equal(rows[2].current, undefined, "quiet for longer than a bucket")
  assert.deepEqual(latencyRows(overview, 1, "海外\n不存在, 电信").map((r) => r.name), ["海外", "电信"])
  assert.deepEqual(latencyRows(overview, 2, ""), [])
  assert.deepEqual(latencyRows(null, 1, ""), [])
  console.log("latency strips follow the setting and the hub's clock")
}

{
  const at = (latency: number | null, loss?: number) => latencyLevel({ task_id: 1, ts: 0, latency, loss })
  assert.deepEqual([at(99), at(100), at(199), at(200), at(299), at(300)], [0, 1, 1, 2, 2, 3])
  assert.equal(at(40, 1), 2, "any loss is at least yellow")
  assert.equal(at(40, 20), 3)
  assert.equal(at(null, 100), 3)
  console.log("latency levels")
}
