import { ArrowDown, ArrowDownUp, ArrowUp, Database, Gauge, Server } from "lucide-react"

import { throughput, type Node } from "@/lib/api"
import { baseOf, bytes, fleetParts, rate } from "@/lib/format"
import { cn } from "@/lib/utils"

const BINARY_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]

function Tile({ icon: Icon, label, children, className }: {
  icon: typeof Server; label: string; children: React.ReactNode; className?: string
}) {
  return (
    <div className={cn("flex min-w-0 flex-col items-center justify-center px-3 py-3 sm:px-5 lg:py-0", className)}>
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5" />
        {label}
      </div>
      {children}
    </div>
  )
}

/** A rate in a box wide enough for any, so the layout holds still as it changes. */
function Rate({ value, className }: { value: number; className?: string }) {
  const [amount, unit] = rate(value).split(" ")
  return (
    <span className="whitespace-nowrap">
      <span className={cn("inline-block min-w-[5.5ch] text-right", className)}>{amount}</span> <span className={cn("inline-block min-w-[2.7em]", className)}>{unit}</span>
    </span>
  )
}

function Flow({ down, up }: { down: React.ReactNode; up: React.ReactNode }) {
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

  return (
    <div className="tnum grid grid-cols-2 rounded-xl border bg-card lg:grid-cols-[1fr_1fr_1fr_1.7fr] lg:py-5">
      <Tile icon={Server} label="在线节点">
        <div className="text-xl font-semibold leading-tight sm:text-2xl">
          {online} <span className="text-base font-normal text-muted-foreground">/ {nodes.length}</span>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">{fleetParts(nodes).join(" · ")}</div>
      </Tile>

      <Tile icon={ArrowDownUp} label="今日流量" className="border-l">
        <Flow down={total("day_rx")} up={total("day_tx")} />
      </Tile>
      <Tile icon={Database} label="累计流量" className="max-lg:border-t lg:border-l">
        <Flow down={total("total_rx")} up={total("total_tx")} />
      </Tile>

      <div className="contents lg:flex lg:min-w-0 lg:justify-center lg:gap-6 lg:border-l lg:px-4 xl:gap-10">
        <Tile icon={Gauge} label="实时网速" className="shrink-0 max-lg:border-t max-lg:border-l lg:px-0">
          <Flow down={top.length ? <Rate value={rx} /> : "—"} up={top.length ? <Rate value={tx} /> : "—"} />
        </Tile>
        <div className="col-span-2 min-w-0 self-center px-2 pb-3 lg:w-52 lg:p-0 xl:w-60">
          {top.length ? (
            <ol aria-label="实时网速前三名，按上下行合计" className="flex rounded-md bg-muted py-1.5 text-xs max-lg:divide-x lg:grid lg:grid-cols-[minmax(0,1fr)_max-content] lg:gap-x-5 lg:gap-y-2 lg:bg-transparent lg:py-0">
              {top.map(({ id, name, speed }) => (
                <li key={id} title={name} className="flex min-w-0 flex-1 items-center justify-center gap-1 px-1 max-md:flex-col max-md:justify-end max-md:gap-0 lg:col-span-full lg:grid lg:grid-cols-subgrid lg:px-0 lg:gap-5">
                  <span className="min-w-0 text-center text-balance wrap-anywhere text-muted-foreground lg:text-left">
                    {name}
                  </span>
                  {/* Phones centre it under the name, in a column of its own. */}
                  <span className="font-medium"><Rate value={speed} className="max-md:min-w-0" /></span>
                </li>
              ))}
            </ol>
          ) : (
            <div className="text-center text-xs text-muted-foreground">{online ? "暂无网速数据" : "暂无在线节点"}</div>
          )}
        </div>
      </div>
    </div>
  )
}
