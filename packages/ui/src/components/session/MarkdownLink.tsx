import { Dialog } from "@base-ui/react/dialog"
import { useState } from "react"
import type { LinkSafetyModalProps } from "streamdown/core"
import { useDesktop } from "../../AppContext.tsx"
import { Button } from "../ui/button.tsx"

export function MarkdownLink({ url, isOpen, onClose }: LinkSafetyModalProps) {
  const desktop = useDesktop()
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [failed, setFailed] = useState(false)

  async function act(action: "open" | "copy") {
    const run = action === "open" ? desktop?.openExternal : desktop?.copyText
    if (!run || busy) return
    setBusy(true)
    setFailed(false)
    setFeedback("")
    try {
      await run(url)
      if (action === "open") onClose()
      else setFeedback("Link copied.")
    } catch {
      setFailed(true)
      setFeedback(
        action === "open" ? "The link could not be opened." : "The link could not be copied."
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/45" />
        <Dialog.Popup className="fixed inset-x-4 top-1/2 z-50 mx-auto max-w-md -translate-y-1/2 space-y-3 rounded-lg border bg-card p-4 text-card-foreground shadow-lg">
          <Dialog.Title className="font-medium">Open external link?</Dialog.Title>
          <Dialog.Description className="text-sm wrap-anywhere text-muted-foreground">
            {url}
          </Dialog.Description>
          {(!desktop?.openExternal || !desktop.copyText) && (
            <p className="text-sm text-muted-foreground">
              Opening and copying links are available in the desktop app.
            </p>
          )}
          {feedback && (
            <p
              role={failed ? "alert" : "status"}
              className={failed ? "text-sm text-destructive" : "text-sm"}
            >
              {feedback}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button size="sm" variant="ghost" />}>Close</Dialog.Close>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !desktop?.copyText}
              focusableWhenDisabled={busy}
              onClick={() => void act("copy")}
            >
              Copy link
            </Button>
            <Button
              size="sm"
              disabled={busy || !desktop?.openExternal}
              focusableWhenDisabled={busy}
              onClick={() => void act("open")}
            >
              Open link
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
