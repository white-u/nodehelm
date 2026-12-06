import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

/** A page panel. Forms leave out the "收起" header button, as their own 取消
 *  closes them, and an `embedded` one sits inside its row without a frame. */
export function InlinePanel({ title, description, children, footer, onClose, busy = false, testId, closable = true, embedded = false }: {
  title: string; description?: string; children: ReactNode; footer?: ReactNode; busy?: boolean; testId?: string
  onClose: () => void; closable?: boolean; embedded?: boolean
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: "nearest", behavior: "instant" })
  }, [])
  function close() {
    if (busy) return
    onClose()
  }
  return <section aria-labelledby={id} data-testid={testId} className={`min-w-0 ${embedded ? "mt-2 border-t border-border/60 pt-4" : "rounded-xl border border-border/80 bg-card shadow-xs"}`} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close() }
  }}>
    <div className={`flex flex-wrap items-start justify-between gap-3 ${closable ? "border-b border-border/60 p-4" : embedded ? "" : "px-4 pt-4"}`}>
      <div className="min-w-0"><h3 id={id} ref={heading} tabIndex={-1} className={`break-words font-semibold tracking-tight outline-none ${closable ? "text-base" : "text-sm"}`}>{title}</h3>{description && <p className="mt-1 text-xs text-muted-foreground">{description}</p>}</div>
      {closable && <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={close}>收起</Button>}
    </div>
    <div className={`min-w-0 space-y-4 ${embedded ? "pt-4" : "p-4"}`}>{children}</div>
    {footer && <div className={`flex flex-wrap justify-end gap-2 [&_button]:min-h-11 ${embedded ? "pt-4" : "border-t border-border/60 bg-muted/20 p-4"}`}>{footer}</div>}
  </section>
}

/** A drawer closed while its draft is kept or its request is still running on the node. */
export function HiddenForm({ title, waiting, onOpen }: { title: string; waiting: boolean; onOpen: () => void }) {
  return <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card px-3.5 py-2.5 text-sm shadow-xs" data-testid="hidden-form">
    <span>{title} · {waiting ? "已提交，等待节点结果" : "草稿已保留"}</span>
    <Button type="button" variant="outline" size="sm" onClick={onOpen}>{waiting ? "查看表单" : "继续编辑"}</Button>
  </div>
}

type Confirmation = { message: string; destructive?: boolean; expectedName?: string; label?: string; placement?: string }

export function useServiceConfirmation() {
  const [pending, setPending] = useState<(Confirmation & { id: number }) | null>(null)
  const sequence = useRef(0)
  const resolver = useRef<((accepted: boolean) => void) | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const restoreFocus = useRef(false)
  const confirm = useCallback((message: string, options: Omit<Confirmation, "message"> = {}) => {
    resolver.current?.(false)
    restoreFocus.current = false
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPending({ message, ...options, id: ++sequence.current })
    return new Promise<boolean>(resolve => { resolver.current = resolve })
  }, [])
  const settle = useCallback((id: number, accepted: boolean) => {
    if (id !== sequence.current || !resolver.current) return
    const resolve = resolver.current
    resolver.current = null
    setPending(null)
    restoreFocus.current = true
    resolve?.(accepted)
  }, [])
  // The action may keep its trigger disabled until its final refresh completes.
  useLayoutEffect(() => {
    const source = trigger.current
    if (!pending && restoreFocus.current && document.activeElement !== document.body && document.activeElement !== source) restoreFocus.current = false
    if (!pending && restoreFocus.current && source?.isConnected && !source.matches(":disabled")) {
      restoreFocus.current = false
      source.focus({ preventScroll: true })
    }
  })
  // Leaving a node/module cancels the local decision, never its submitted task.
  useEffect(() => () => { resolver.current?.(false); resolver.current = null }, [])
  const discard = useCallback((dirty: boolean) => !dirty ? Promise.resolve(true) : confirm("有尚未保存的修改，放弃草稿并继续？", { label: "放弃修改", destructive: true }), [confirm])
  const confirmationFor = (placement?: string) => pending && pending.placement === placement ? <ServiceConfirmation key={pending.id} {...pending} settle={accepted => settle(pending.id, accepted)} /> : null
  return { confirm, discard, confirmation: confirmationFor(), confirmationFor }
}

function ServiceConfirmation({ message, destructive, expectedName, label = "确认操作", settle }: Confirmation & { settle: (accepted: boolean) => void }) {
  const [typed, setTyped] = useState("")
  const cancel = useRef<HTMLButtonElement>(null)
  const id = useId()
  useEffect(() => () => {
    // A refreshed list can remove the target row while its decision is open.
    // Defer to distinguish removal from StrictMode's effect replay.
    queueMicrotask(() => { if (!cancel.current?.isConnected) settle(false) })
  }, [settle])
  return (
    <Dialog open onOpenChange={open => { if (!open) settle(false) }}>
      <DialogContent
        data-testid="service-confirmation"
        showCloseButton={false}
        onOpenAutoFocus={event => {
          event.preventDefault()
          cancel.current?.focus({ preventScroll: true })
        }}
        className={`gap-4 rounded-2xl p-5 sm:max-w-md ${destructive ? "border-destructive/30" : ""}`}
      >
        <DialogHeader className="text-left">
          <DialogTitle className="text-base">{destructive ? "确认操作" : "操作确认"}</DialogTitle>
          <DialogDescription id={id} className="break-words text-sm leading-relaxed text-foreground/90">
            {message}
          </DialogDescription>
        </DialogHeader>
        {expectedName !== undefined && (
          <label className="block space-y-2 text-sm">
            <span>输入节点名称「<strong>{expectedName}</strong>」确认</span>
            <Input aria-describedby={id} autoComplete="off" value={typed} onChange={event => setTyped(event.target.value)} placeholder={expectedName} />
          </label>
        )}
        <DialogFooter className="flex-row justify-end gap-2">
          <Button ref={cancel} type="button" variant="outline" className="min-h-10" onClick={() => settle(false)}>取消操作</Button>
          <Button type="button" variant={destructive ? "destructive" : "default"} className="min-h-10" disabled={expectedName !== undefined && typed !== expectedName} onClick={() => settle(true)}>{label}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
