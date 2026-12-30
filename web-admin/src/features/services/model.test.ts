/// <reference types="node" />
import assert from "node:assert/strict"
import { realmTargets, requestObserved, serviceFeedbackClass, pmTrafficBars, editable, instancePayload, newPmDraft, newResource, pmBlocked, pmDraft, pmPayload, pmCutsOff, pmUsed, portOwner, restarts, pmAlarmChange, pmWarnChange, ipThresholds, type PmPolicy, type RootSnapshot } from "./model.ts"

const draft = newResource("snell", "example.com")
assert.equal(draft.name, "")
assert.deepEqual(instancePayload("snell", { ...draft, name: "  ", port: 23456, public_port: 23456 }), {
  name: "23456", port: 23456, host: "example.com", public_port: 23456, mode: "default", psk: "",
})
assert.equal(draft.name, "", "normalizing the request must not overwrite the draft")
const old = { name: "Original", port: 12345, host: "old.example.com", public_port: 54321, mode: "unshaped", psk: "server-secret" }
const edited = instancePayload("snell", { ...editable("snell", old), name: "" })
assert.equal(edited.host, "old.example.com")
assert.equal(edited.public_port, 54321, "hidden existing NAT port must be preserved")
assert.equal(edited.mode, "unshaped")
assert.equal(edited.psk, "", "editing preserves the node secret instead of resubmitting it")
assert.equal(edited.name, "12345")
const sb = newResource("sb", "example.org")
assert.equal(sb.sni, "", "SNI is a visible user field, not a hidden preset")
assert.equal(instancePayload("sb", { ...sb, name: "  入口  ", sni: "  www.microsoft.com " }).sni, "www.microsoft.com")
assert.equal(instancePayload("sb", { ...sb, name: "  入口  " }).name, "入口")
assert.equal(instancePayload("sb", { ...sb, name: "", protocol: "ss2022", sni: "old.example.com" }).sni, "", "protocol switch must not submit the previous Reality SNI")
assert.equal(instancePayload("sb", { ...sb, protocol: "tls", sni: " node.example.com " }).sni, "node.example.com", "TLS submits its certificate domain")
assert.equal(instancePayload("sb", { ...sb, name: "", port: 34567 }).name, "34567")
assert.equal(instancePayload("fw", { name: "", port: 12345 }).name, "", "other module validation remains unchanged")
console.log("service name defaults, hidden configuration preservation and SB field switching passed")

const pm: PmPolicy = { port: 23456, name: "PM", quota_gb: 0, quota_mode: "in_out", reset_day: 0, expiry_date: "", egress_mbps: 0 }
assert.deepEqual(pmPayload(pmDraft(pm)), pm, "a rule without an IP limit keeps its earlier shape")
// The form asks for the count that warns; the rule keeps the original PM's limit below it.
const legacyWhitelist = ["203.0.113.7", "2001:db8::1", "198.51.100.0/24"]
const limitedDraft = pmDraft({ ...pm, ip_limit: { max_ips: 3, cooldown_min: 30, whitelist: legacyWhitelist } })
assert.deepEqual(pmPayload(limitedDraft).ip_limit, { max_ips: 3, cooldown_min: 30, whitelist: legacyWhitelist })
assert.deepEqual(pmPayload(pmWarnChange(limitedDraft, 4)).ip_limit?.whitelist, legacyWhitelist, "editing a threshold preserves the legacy IPs and CIDRs")
assert.deepEqual(pmPayload(pmDraft(pmPayload(limitedDraft))), pmPayload(limitedDraft))
assert.deepEqual(pmPayload({ ...limitedDraft, block: true }).ip_limit?.block, true)
assert.deepEqual(pmPayload(pmDraft(pmPayload({ ...limitedDraft, block: true }))), pmPayload({ ...limitedDraft, block: true }))
assert.equal("block" in pmPayload(limitedDraft).ip_limit!, false, "off is left out")
assert.equal("ip_limit" in pmPayload({ ...limitedDraft, max_ips: 0 }), false, "0 turns the check off")
assert.throws(() => pmPayload({ ...limitedDraft, max_ips: 4096 }), /1–4095/)
assert.deepEqual(pmPayload({ ...pmDraft(pm), sources: " 172.31.11.2\n10.0.0.0/8，2001:db8::1 " }).sources, ["172.31.11.2", "10.0.0.0/8", "2001:db8::1"])
assert.equal(pmDraft({ ...pm, sources: ["172.31.11.2", "10.0.0.0/8"] }).sources, "172.31.11.2\n10.0.0.0/8")
assert.equal("sources" in pmPayload({ ...limitedDraft, sources: " \n" }), false, "an empty list leaves the port open")
assert.throws(() => pmPayload({ ...pmDraft(pm), sources: Array(33).fill("192.0.2.1").join(",") }), /最多 32/)
const fresh = newPmDraft(40001, "新实例")
assert.deepEqual([fresh.max_ips, fresh.block, fresh.quota_gb], [3, true, 0], "new rules warn over 3, alarm over 5 and block over 6")
assert.deepEqual(pmPayload(fresh).ip_limit, { max_ips: 3, cooldown_min: 30, whitelist: [], block: true })
assert.deepEqual([fresh.alarm_ips, fresh.block_ips], [5, 6])
const raisedWarn = pmWarnChange(fresh, 10)
assert.deepEqual([raisedWarn.alarm_ips, raisedWarn.block_ips], [10, 10], "a warning count past the others raises them")
assert.deepEqual([pmWarnChange(fresh, 2).alarm_ips, pmWarnChange(fresh, 2).block_ips], [5, 6], "a lower one leaves them")
assert.deepEqual([pmDraft(pm).alarm_ips, pmDraft(pm).block_ips], [5, 6], "a rule without a limit offers the defaults")
const customSteps = { ...fresh, max_ips: 4, alarm_ips: 8, block_ips: 12 }
assert.deepEqual(pmPayload(customSteps).ip_limit, { max_ips: 4, alarm_ips: 8, block_ips: 12, cooldown_min: 30, whitelist: [], block: true })
assert.deepEqual(pmDraft({ ...pm, ip_limit: pmPayload(customSteps).ip_limit }).block_ips, 12, "chosen counts come back to the form")
const steppedWarn = [5, 6, 7].reduce(pmWarnChange, customSteps)
assert.deepEqual([steppedWarn.alarm_ips, steppedWarn.block_ips], [8, 12], "chosen counts stay however the warning count is stepped")
assert.equal("block_ips" in pmPayload({ ...customSteps, block: false }).ip_limit!, false, "no block count without blocking")
assert.deepEqual(pmAlarmChange(customSteps, 15).block_ips, 15, "an alarm count past the block count raises it")
assert.deepEqual(pmAlarmChange(customSteps, 9).block_ips, 12, "a lower one leaves it")
assert.equal(pmDraft({ ...pm, ip_limit: { max_ips: 2, alarm_ips: 7, cooldown_min: 30, whitelist: [] } }).block_ips, 7, "turning blocking on offers a count no lower than the alarm")
assert.throws(() => pmPayload({ ...customSteps, alarm_ips: 3 }), /报警阈值/)
assert.throws(() => pmPayload({ ...customSteps, block_ips: 7 }), /阻断阈值/)
assert.equal(pmPayload({ ...customSteps, block_ips: 8 }).ip_limit!.block_ips, 8, "blocking may start at the alarm")
assert.throws(() => pmPayload({ ...customSteps, block_ips: 4096 }), /最大 4095/)
assert.equal(ipThresholds({ max_ips: 4, alarm_ips: 8, block_ips: 12, block: true }), ">4 告警 · >8 报警 · >12 阻断新增 IP")
assert.equal(ipThresholds({ max_ips: 3, block: true }), ">3 告警 · >5 报警 · >6 阻断新增 IP")
const day = Date.parse("2026-12-22T12:00:00Z")
const usage = { rx: 6e9, tx: 5e9, sampled_at: 0, period_start: "", alert: "normal" }
assert.equal(pmUsed(pm, usage), 22e9, "both directions count relayed traffic twice, as the provider does")
assert.equal(pmUsed({ ...pm, quota_mode: "out_only" }, usage), 5e9)
assert.equal(pmCutsOff({ ...pm, quota_gb: 23 }, usage, day), "")
assert.match(pmCutsOff({ ...pm, quota_gb: 22 }, usage, day), /用量已达到/)
assert.equal(pmCutsOff({ ...pm, quota_gb: 11, quota_mode: "out_only" }, usage, day), "")
assert.equal(pmCutsOff({ ...pm, expiry_date: "2026-12-22" }, undefined, day), "")
assert.match(pmCutsOff({ ...pm, expiry_date: "2026-12-21" }, undefined, day), /到期日已过/)
assert(!restarts(old, { ...edited, name: "renamed", host: "new.example.com" }))
assert(restarts(old, { ...edited, mode: "default" }) && restarts(old, { ...edited, rotate: true }))
assert(!restarts({ name: "ss", port: 1, protocol: "ss2022" }, { name: "ss", port: 1, protocol: "ss2022", sni: "" }))
const empty = { installed: true, blocked: false, revision: "", resources: [] }
const root = (rules: number[] = []): RootSnapshot => ({ ...empty, modules: { pm: { ...empty, resources: rules.map(port => ({ ...pm, port })) } } })
const used = { ...empty, resources: [{ ...old, port: 10086 }], modules: { fw: { ...empty, resources: [{ name: "转发", port: 10087 }] }, sb: { ...empty, resources: [{ name: "入口", port: 443 }] } } } as RootSnapshot
assert.equal(portOwner(used, 10087), "realm 转发 · 转发")
assert.equal(newResource("snell", "").port, 10086)
assert.equal(newResource("fw", "", used).target_port, 10088, "the first port no managed instance uses")
assert.equal(newResource("sb", "", used).public_port, 8443)
assert.equal(pmBlocked(root(), 23456), "")
assert.match(pmBlocked(root(), 443), /1024/)
assert.match(pmBlocked(root([23456]), 23456), /已有/)
assert.match(pmBlocked({ ...empty }, 23456), /启用「流量与访问控制」/)
console.log("PM drafts, legacy whitelist preservation and eligibility passed")

// History is UTC, bounded to seven days, and never turns missing samples into zero.
const trafficNow = Date.parse('2026-11-07T10:30:00Z') / 1000
const trafficHours: import('./model.ts').PmTrafficHour[] = [
  [Date.parse('2026-11-06T23:00:00Z') / 1000, 12, 40],
  [Date.parse('2026-11-07T00:00:00Z') / 1000, 3, 9],
  [Date.parse('2026-11-07T10:00:00Z') / 1000, 0, 0],
]
const trafficDays = pmTrafficBars(trafficHours, trafficNow)
assert.equal(trafficDays.length, 7)
assert.equal(trafficDays[0].key, '2026-11-01')
assert.equal(trafficDays[0].partial, false, 'today and six earlier UTC dates fit within rolling seven-day retention')
assert.equal(trafficDays[5].rx, 12, 'UTC midnight keeps adjacent dates separate')
assert.equal(trafficDays[6].tx, 9)
const trafficDay = pmTrafficBars(trafficHours, trafficNow, '2026-11-07')
assert.equal(trafficDay.length, 24)
assert.equal(trafficDay[0].state, 'recorded')
assert.equal(trafficDay[1].state, 'missing')
assert.equal(trafficDay[10].state, 'recorded', 'explicit zero readings remain distinct from missing rows')
assert.equal(trafficDay[10].partial, true)
assert.equal(trafficDay[11].state, 'future')
assert.equal(trafficDay[23].state, 'future')
assert.equal(pmTrafficBars(trafficHours, trafficNow, '2026-11-06')[23].tx, 40)
console.log('PM UTC history, midnight boundaries, retention and missing/future hours passed')

assert.equal(serviceFeedbackClass("rejected", "delete"), "text-destructive", "failure takes precedence over destructive action")
assert.match(serviceFeedbackClass("succeeded", "delete"), /text-orange-/)
assert.match(serviceFeedbackClass("succeeded", "apply"), /text-emerald-/)
assert.match(serviceFeedbackClass("delivered", "apply"), /text-blue-/, "submission is not confirmed success")
assert.match(serviceFeedbackClass("interrupted", "uninstall"), /text-amber-/)
console.log("Service feedback outcome precedence passed")

// A resume request is confirmed by a new attempt, not merely by the old job id.
const pausedJob = { id: "job", scope: "all" as const, status: "paused", stage: "preflight", message: "", attempt: 1 }
const resumeRequest = { id: "job", body: "{}", kind: "lifecycle" as const, attempt: 1 }
assert.equal(requestObserved({ bound: true, lifecycle: pausedJob }, resumeRequest), false)
assert.equal(requestObserved({ bound: true, lifecycle: { ...pausedJob, attempt: 2, status: "running" } }, resumeRequest), true)
assert.equal(requestObserved({ bound: true, lifecycle: { ...pausedJob, status: "succeeded" } }, resumeRequest), true)
assert.equal(requestObserved({ bound: true, lifecycle: { ...pausedJob, id: "other", attempt: 2 } }, resumeRequest), false)
assert.equal(requestObserved({ bound: true, lifecycle: pausedJob }, { ...resumeRequest, attempt: undefined }), true)
console.log("Lifecycle recovery distinguishes a queued resume from its prior attempt")

const relayNodes = [{ id: 1, name: "入口" }, { id: 2, name: "落地" }]
const landing = { name: "目标", host: "example.com", port: 8443, public_port: 443, psk: "hidden" }
const running = { installed: true, blocked: false, revision: "a".repeat(64), runtime: { "8443": "active" }, resources: [landing] }
const online = { bound: true, compatible: true, online: true, snapshot: running }
const relayRecords = { 1: { loading: false, status: online }, 2: { loading: false, status: online } }
const targets = realmTargets(relayNodes, relayRecords, 1)
assert.deepEqual(targets.map(({ host, port }) => [host, port]), [["example.com", 443]])
assert(!JSON.stringify(targets).includes("hidden"))
for (const status of [{ ...online, online: false }, { ...online, snapshot: { ...running, blocked: true } },
  { ...online, snapshot: { ...running, runtime: { "8443": "inactive" } } },
  ...["::1", "127.0.0.1", "localhost", "169.254.1.1", "0.0.0.0", "224.1.2.3", "127.1"].map(host => ({ ...online, snapshot: { ...running, resources: [{ ...landing, host }] } }))]) {
  assert.deepEqual(realmTargets(relayNodes, { 2: { loading: false, status } }, 1), [])
}
function landingRecord(host: string, publicPort = 443) {
  return { loading: false, status: { ...online, snapshot: { ...running, resources: [{ ...landing, host, public_port: publicPort }] } } }
}
for (const host of ["127.edge.example.com", "169.254.edge.example.com", "224.edge.example.com", "192.0.2.1"]) {
  assert.deepEqual(realmTargets(relayNodes, { 2: landingRecord(host) }, 1).map(item => item.host), [host])
}
const sharedNodes = [...relayNodes, { id: 3, name: "备用落地" }, { id: 4, name: "另一端口" }]
const sharedTargets = realmTargets(sharedNodes, {
  ...relayRecords, 3: landingRecord("EXAMPLE.COM"), 4: landingRecord("example.com", 8443),
}, 1)
assert.deepEqual(sharedTargets.map(({ host, port }) => [host, port]), [["example.com", 443], ["example.com", 8443]])
assert.equal(sharedTargets[0].label, "example.com:443 · 多个节点共用")
assert.match(sharedTargets[1].label, /另一端口/)
