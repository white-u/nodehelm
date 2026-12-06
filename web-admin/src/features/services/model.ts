import { api, type Node } from "../../lib/api.ts"

export type Module = "snell" | "sb" | "fw" | "pm"
export type ApplyIntent = "create" | "update"
export type Resource = { name: string; port: number; host?: string; public_port?: number; mode?: string; psk?: string; rotate?: true; protocol?: string; sni?: string; target_host?: string; target_port?: number }
/** Over `max_ips` warns, over `alarm_ips` alarms and past `block_ips` blocks with `block`; the
 *  last two are left out at their defaults, `max_ips` + 2 and + 3. */
export type IpLimit = { max_ips: number; alarm_ips?: number; block_ips?: number; cooldown_min: number; whitelist: string[]; block?: true }
export type PmPolicy = Resource & { quota_gb: number; quota_mode: "in_out" | "out_only"; reset_day: number; expiry_date: string; egress_mbps: number; ip_limit?: IpLimit }
export type PmUsage = { rx: number; tx: number; sampled_at: number; period_start: string; alert: string; ip_count?: number; ip_level?: number; ip_list?: string[] }
/** The PM form: the IP limit flattened as the count that warns (the limit + 1),
 *  0 meaning off, and the whitelist as typed. */
export type PmDraft = Omit<PmPolicy, "ip_limit"> & { max_ips: number; alarm_ips: number; block_ips: number; cooldown_min: number; whitelist: string; block: boolean }
export type CoreAction = "core_upgrade" | "core_rollback" | "core_uninstall"
export type Core = { version: string | null; sha256: string | null; previous_version: string | null; candidates: string[] }
export type Snapshot = { core?: Core; usage?: Record<string, PmUsage>; runtime?: Record<string, string>; installed: boolean; blocked: boolean; revision: string; resources: Resource[] }
export type RootSnapshot = Snapshot & { modules?: Record<string, Snapshot> }
export type Lifecycle = { id: string; scope: Module | "all"; status: string; underlying_status?: string; stage: string; message: string; attempt: number }
export const lifecycleActive = (job?: Lifecycle) => !!job && !["succeeded", "cancelled", "failed", "revoked"].includes(job.status)
export const lifecycleLabels: Record<string, string> = { running: "正在卸载", paused: "卸载已暂停", interrupted: "节点离线，结果未确认", cleaning: "正在清理管理组件", finalizing: "正在确认清理结果", succeeded: "卸载已确认完成", revoked: "恢复备份后原卸载授权已失效" }
export type Status = { lifecycle?: Lifecycle; compatible?: boolean; abandonable?: boolean; component_current?: boolean; bound: boolean; online?: boolean; last_seen?: number; snapshot?: RootSnapshot; operations?: { id: string; status: string; message: string; created: number; module?: string; action?: string; after?: string }[] }
/** A manual read that succeeded, with the status shown when it started: what was
 *  finished by then has been seen and goes; what finished since is shown first. */
export type ManualRefresh = { count: number; before?: Status }
export const names: Record<Module, string> = { snell: "Snell", sb: "singbox", fw: "realm 转发", pm: "端口流量统计" }
export const runtimeLabels: Record<string, string> = { active: "运行中", inactive: "已停止", failed: "服务失败", activating: "启动中", deactivating: "停止中", unknown: "运行状态未知" }
export const runtimeDots: Record<string, string> = { active: "bg-emerald-500", activating: "bg-amber-500", deactivating: "bg-amber-500", failed: "bg-destructive" }
/** How long a success note stays before it clears itself. */
export const feedbackSeconds = 6
export const actionLabels: Record<string, string> = { install: "安装", apply: "保存应用", delete: "删除", reset: "重置用量", check: "目标 TCP 检查", core_upgrade: "升级核心", core_rollback: "回退核心", core_uninstall: "卸载模块" }
export const labels: Record<string, string> = { checked: "目标检查完成", queued: "等待发送", delivered: "执行中／待核实", succeeded: "已完成", rolled_back: "操作未完成", rejected: "请求被拒绝", cancelled: "未发送，已取消", expired: "过期未执行" }
export const sniChoices = ["addons.mozilla.org", "www.microsoft.com", "www.amazon.com", "swdist.apple.com", "updates.cdn-apple.com"]
export function quote(s: string) { return "'" + s.replaceAll("'", "'\\''") + "'" }
export function defaultHost(node?: Node): string {
  // A present effective-address list is authoritative, including IPv6-only nodes.
  const candidates = node?.addresses !== undefined ? node.addresses.map(item => item.address)
    : node?.ipv4_pin ? [node.ipv4_pin] : node?.ipv4_auto ? [node.ipv4_auto] : [node?.ip]
  return candidates.find(value => {
    if (!value || !/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false
    const [a, b, c, d] = value.split(".").map(Number)
    return [a, b, c, d].every(part => part <= 255) && a > 0 && a < 224 && a !== 10 && a !== 127
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168)
      && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && (b === 18 || b === 19))
  }) ?? ""
}
export function newResource(module: Module, host: string): Resource {
  if (module === "fw") return { name: "转发", port: 10086, target_host: "", target_port: 10086 }
  if (module === "sb") return { name: "", port: 443, host, public_port: 443, protocol: "reality", sni: "", psk: "" }
  return { name: "", port: 10086, host, public_port: 10086, mode: "default", psk: "" }
}
export function editable(module: Module, item: Resource): Resource {
  // Do not round-trip snapshot-only public keys or metadata into a write request.
  if (module === "fw") return { name: item.name, port: item.port, target_host: item.target_host, target_port: item.target_port }
  const common = { name: item.name, port: item.port, host: item.host, public_port: item.public_port, psk: "" }
  return module === "sb" ? { ...common, protocol: item.protocol, sni: item.sni } : { ...common, mode: item.mode }
}

export function instancePayload(module: Module, draft: Resource): Resource {
  if (module !== "snell" && module !== "sb") return { ...draft }
  return { ...draft, name: draft.name.trim() || String(draft.port), ...(module === "sb" ? { sni: draft.protocol === "reality" || draft.protocol === "tls" ? draft.sni?.trim() ?? "" : "" } : {}) }
}

export async function readManagement<T>(path: string): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    return await api<T>(path, { signal: controller.signal, cache: "no-store" })
  } catch (e) {
    if (controller.signal.aborted) throw new Error("读取超时，请刷新重试")
    throw e
  } finally { clearTimeout(timeout) }
}

export type UncertainRequest = { id: string; body: string; next?: FollowUp; kind?: "lifecycle"; attempt?: number }
export function requestObserved(status: Status, request: UncertainRequest) {
  if (request.kind !== "lifecycle") return !!status.operations?.some(operation => operation.id === request.id)
  const job = status.lifecycle
  return job?.id === request.id && (request.attempt === undefined || job.attempt > request.attempt || !lifecycleActive(job))
}
export type NodeStatus = { status?: Status; error?: string; loading: boolean; updatedAt?: number; refreshed?: boolean; uncertain?: UncertainRequest; retrying?: boolean }

/** Outcome takes precedence over action: a failed deletion must never look successful. */
export function serviceFeedbackClass(status: string, action = "") {
  if (["failed", "rejected", "rolled_back", "recovery_failed"].includes(status)) return "text-destructive"
  if (["paused", "interrupted", "expired", "cancelled", "revoked", "warning"].includes(status)) return "text-amber-700 dark:text-amber-400"
  if (status === "succeeded") {
    if (["delete", "core_uninstall", "uninstall", "revoke"].includes(action)) return "text-orange-700 dark:text-orange-400"
    if (["refresh", "check"].includes(action)) return "text-blue-700 dark:text-blue-400"
    return "text-emerald-700 dark:text-emerald-400"
  }
  return "text-blue-700 dark:text-blue-400"
}
export const modules = Object.keys(names) as Module[]
/** The component counts at most 4096 addresses a port, so a higher threshold never fires. */
export const ipThresholdMax = 4095
const ipAlarmDefault = (max: number) => max + 2
const ipBlockDefault = (max: number) => max + 3
export function pmDraft({ ip_limit, ...rule }: PmPolicy): PmDraft {
  const max = ip_limit?.max_ips ?? 3
  const alarm_ips = ip_limit?.alarm_ips ?? ipAlarmDefault(max)
  return { ...rule, max_ips: ip_limit?.max_ips ?? 0, alarm_ips, block_ips: ip_limit?.block_ips ?? Math.max(ipBlockDefault(max), alarm_ips + 1), cooldown_min: ip_limit?.cooldown_min ?? 30, whitelist: ip_limit?.whitelist.join("\n") ?? "", block: !!ip_limit?.block }
}
/** No quota by default. Warn above 3 IPs, alarm above 5, and block above 6. */
export function newPmDraft(port: number, name: string): PmDraft {
  return pmDraft({ port, name, quota_gb: 0, quota_mode: "in_out", reset_day: 0, expiry_date: "", egress_mbps: 0, ip_limit: { max_ips: 3, cooldown_min: 30, whitelist: [], block: true } })
}
const ipv4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
function ipAddress(value: string) {
  if (ipv4.test(value)) return true
  if (!value.includes(":") || !/^[0-9a-fA-F:.]+$/.test(value)) return false
  try { new URL(`http://[${value}]/`); return true } catch { return false }
}
/** A new alarm count, raising the block count only when it passes it. */
export function pmAlarmChange(form: PmDraft, alarm_ips: number): PmDraft {
  return { ...form, alarm_ips, block_ips: Math.max(form.block_ips, alarm_ips + 1) }
}
/** A new warning count, raising the alarm and block counts only when it passes them. */
export function pmWarnChange(form: PmDraft, max: number): PmDraft {
  return pmAlarmChange({ ...form, max_ips: max }, Math.max(form.alarm_ips, max))
}
/** An IP limit of 0 is left out, so the rule keeps the shape older components
 *  accept. The whitelist is checked here, before anything is submitted: the
 *  instance form applies it only after the instance exists. */
export function pmPayload({ max_ips, alarm_ips, block_ips, cooldown_min, whitelist, block, ...rule }: PmDraft): PmPolicy {
  if (!max_ips) return rule
  if (!Number.isInteger(max_ips) || max_ips < 1 || max_ips > ipThresholdMax) throw new Error(`告警阈值须为 1–${ipThresholdMax}，0 关闭`)
  if (!Number.isInteger(alarm_ips) || alarm_ips < max_ips || alarm_ips > ipThresholdMax) throw new Error(`报警阈值不能小于告警阈值，最大 ${ipThresholdMax}`)
  if (block && (!Number.isInteger(block_ips) || block_ips <= alarm_ips || block_ips > ipThresholdMax)) throw new Error(`阻断阈值须大于报警阈值，最大 ${ipThresholdMax}`)
  const ips = whitelist.split(/[\s,，]+/).filter(Boolean)
  const invalid = ips.find(item => {
    const [ip, prefix, extra] = item.split("/")
    return !ipAddress(ip) || extra !== undefined || (prefix !== undefined &&
      (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (ip.includes(":") ? 128 : 32)))
  })
  if (invalid) throw new Error(`IP 白名单中的 ${invalid} 不是有效的 IP 地址或 CIDR 网段`)
  if (ips.length > 32) throw new Error("IP 白名单最多 32 个")
  return { ...rule, ip_limit: { max_ips, ...(alarm_ips !== ipAlarmDefault(max_ips) ? { alarm_ips } : {}), ...(block && block_ips !== ipBlockDefault(max_ips) ? { block_ips } : {}),
    cooldown_min, whitelist: ips, ...(block ? { block: true as const } : {}) } }
}
export function ipThresholds({ max_ips, alarm_ips, block_ips, block }: { max_ips: number; alarm_ips?: number; block_ips?: number; block?: boolean }) {
  return `>${max_ips} 告警 · >${alarm_ips ?? ipAlarmDefault(max_ips)} 报警${block ? ` · ${ipBlock(block_ips ?? ipBlockDefault(max_ips))}` : ""}`
}
function ipBlock(count: number) { return `>${count} 阻断新增 IP` }
export function pmSummary(rule: PmPolicy) {
  return [rule.quota_gb ? `配额 ${rule.quota_gb} GiB` : "无限额", rule.reset_day ? `每月 ${rule.reset_day} 日重置` : "", rule.expiry_date ? `${rule.expiry_date} 到期` : "",
    rule.egress_mbps ? `出站超速 ${rule.egress_mbps} Mbps 丢包` : "", rule.ip_limit ? `IP ${ipThresholds(rule.ip_limit)}` : ""].filter(Boolean).join("／")
}
/** Why a port cannot take a managed PM rule now, or "" when it can. */
export function pmBlocked(snapshot: RootSnapshot | undefined, port: number) {
  const pm = snapshot?.modules?.pm
  if (port < 1024) return "只统计 1024 以上的端口"
  if (!pm?.installed) return "启用流量统计后可同时添加"
  if (pm.blocked) return "流量统计状态需要核实"
  if (pm.resources.some(rule => rule.port === port)) return "该端口已有流量统计规则"
  return ""
}
/** A second operation submitted once the first succeeds: PM after a new
 *  instance, or the instance after its PM rule is deleted. One per node at a
 *  time, as the hub accepts one operation per node. */
/** The second step of a two-module change, which the hub queues once the first succeeds. */
export type FollowUp = {
  module: Module; action: string; payload: object; intent?: ApplyIntent
  steps: [string, string]; done: string
  /** Kept for "添加流量统计" when the PM step does not go through. */
  draft?: PmDraft
}
export function moduleView(status: Status | undefined, module: Module) {
  return module === "snell" ? status?.snapshot : status?.snapshot?.modules?.[module]
}

export const pmAlerts: Record<string, string> = { normal: "正常", quota_warning: "配额预警", quota_reached: "配额已满", expired: "已到期 · 已阻断", maintenance_pending: "策略待应用" }
export const gib = (bytes: number) => (bytes / 1073741824).toFixed(3)

export type PmTrafficHour = [number, number, number]
export type PmTrafficBar = { key: string; label: string; rx: number; tx: number; state: "recorded" | "missing" | "future"; partial?: boolean }
/** UTC matches PM billing. Missing rows are unknown, never invented zero readings. */
export function pmTrafficBars(hours: PmTrafficHour[], now: number, day?: string): PmTrafficBar[] {
  const hourNow = Math.floor(now / 3600) * 3600
  const today = Math.floor(now / 86400) * 86400
  const start = day ? Date.parse(`${day}T00:00:00Z`) / 1000 : today - 6 * 86400
  const step = day ? 3600 : 86400
  return Array.from({ length: day ? 24 : 7 }, (_, index) => {
    const at = start + index * step
    const date = new Date(at * 1000)
    const own = hours.filter(([time]) => time >= at && time < at + step && time <= hourNow)
    return {
      key: day ? String(index) : date.toISOString().slice(0, 10),
      label: day ? `${String(index).padStart(2, "0")}:00` : `${date.getUTCMonth() + 1}/${date.getUTCDate()}`,
      rx: own.reduce((sum, row) => sum + row[1], 0), tx: own.reduce((sum, row) => sum + row[2], 0),
      state: at > now ? "future" : own.length ? "recorded" : "missing",
      partial: at <= now && at + step > now,
    }
  })
}

