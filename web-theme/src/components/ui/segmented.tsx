import { cn } from "@/lib/utils"

/**
 * A choice within a view -- a time window, one of a node's route tasks -- as
 * opposed to the tabs that switch views. One look for all of them, so the two
 * levels never read alike.
 */
export function Segmented<T extends string | number>({ options, value, onChange, className }: {
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  className?: string
}) {
  return (
    <div className={cn("inline-flex max-w-full flex-wrap gap-0.5 rounded-lg bg-muted p-0.5", className)}>
      {options.map((o) => (
        <button
          key={o.value}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-md px-2 py-0.5 text-xs whitespace-nowrap transition-colors sm:px-2.5",
            o.value === value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
