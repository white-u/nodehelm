import { ArrowDown, ArrowDownUp, ArrowUp, Database, Gauge, Server } from "lucide-react"

import { throughput, type Node } from "@/lib/api"
import { baseOf, bytes, fleetParts, rate } from "@/lib/format"
import { cn } from "@/lib/utils"

const BINARY_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]

function Tile({ icon: Icon, label, children, className }: {
  icon: typeof Server; label: string; children: React.ReactNode; className?: string
}) {
  return (
    <div className={cn("min-w-0 px-3 py-3 sm:px-5 lg:py-0", className)}>
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5" />
        {label}
      </div>
      {children}
    </div>
  )
}

function Flow({ down, up }: { down: string; up: string }) {
  return (
    <div className="grid gap-0.5 text-sm font-semibold sm:text-base">
      <span className="flex items-center gap-1">
        <ArrowDown aria-label="下载" className="size-3.5 shrink-0 text-muted-foreground" />
        {down}
      </span>
      <span className="flex items-center gap-1">
        <ArrowUp aria-label="上传" className="size-3.5 shrink-0 text-muted-foreground" />
        {up}
      </span>
    </div>
  )
}

export function Summary({ nodes }: { nodes: Node[] }) {
  const online = nodes.filter((n) => n.online).length
  // Keep homogeneous groups on their provider scale. Mixed groups sum raw bytes in IEC units.
  const base = nodes.length ? baseOf(nodes[0]) : 1024
  const mixed = nodes.some((n) => baseOf(n) !== base)
  const total = (key: "day_rx" | "day_tx" | "total_rx" | "total_tx") => {
    const sum = nodes.reduce((value, node) => value + node[key], 0)
    return mixed ? bytes(sum, undefined, 1024, BINARY_UNITS) : bytes(sum, undefined, base)
  }
  const { top, rx, tx } = throughput(nodes)
  const labels = top.map(({ name }) => name.split(" · ", 1)[0])

  return (
    <div className="tnum grid grid-cols-2 rounded-xl border bg-card lg:grid-cols-[1fr_0.8fr_1.1fr_1fr_1fr] lg:py-5">
      <Tile icon={Server} label="在线节点">
        <div className="text-xl font-semibold leading-tight sm:text-2xl">
          {online} <span className="text-base font-normal text-muted-foreground">/ {nodes.length}</span>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">{fleetParts(nodes).join(" · ")}</div>
      </Tile>

      <Tile icon={Gauge} label="实时网速" className="border-l lg:pr-2">
        <Flow down={top.length ? rate(rx) : "—"} up={top.length ? rate(tx) : "—"} />
      </Tile>
      <div className="col-span-2 min-w-0 self-center px-2 pb-3 lg:col-span-1 lg:pr-6 lg:pb-0">
        {top.length ? (
          <ol aria-label="实时网速前三名，按上下行合计" className="flex rounded-md bg-muted py-1.5 text-xs max-lg:divide-x lg:grid lg:gap-2 lg:bg-transparent lg:py-0">
            {top.map(({ id, name, speed }, i) => (
              <li key={id} title={name} className="flex min-w-0 flex-1 items-center justify-center gap-1 px-1 max-[380px]:flex-col max-[380px]:gap-0 lg:grid lg:grid-cols-[minmax(0,5em)_1fr_auto] lg:gap-2">
                <span className="max-w-full truncate text-muted-foreground">
                  {labels[i] && labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i]) ? labels[i] : name}
                </span>
                <div className="hidden h-1 overflow-hidden rounded-full bg-muted lg:block">
                  <div className="h-full rounded-full bg-muted-foreground" style={{ width: `${top[0].speed ? speed / top[0].speed * 100 : 0}%` }} />
                </div>
                <span className="whitespace-nowrap font-medium">{rate(speed)}</span>
              </li>
            ))}
          </ol>
        ) : (
          <div className="text-center text-xs text-muted-foreground">{online ? "暂无网速数据" : "暂无在线节点"}</div>
        )}
      </div>

      <Tile icon={ArrowDownUp} label="今日流量" className="max-lg:border-t lg:border-l">
        <Flow down={total("day_rx")} up={total("day_tx")} />
      </Tile>
      <Tile icon={Database} label="累计流量" className="border-l max-lg:border-t">
        <Flow down={total("total_rx")} up={total("total_tx")} />
      </Tile>
    </div>
  )
}
