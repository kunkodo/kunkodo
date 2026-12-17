import { PromptFailed } from "@kunkodo/client"
import type { Prompt } from "@kunkodo/protocol"
import { useId, useRef, useState } from "react"
import { describeError } from "../../lib/errors.ts"
import { Button } from "../ui/button.tsx"

type Confirmation = "confirmed" | "sent-but-unconfirmed"
interface ComposerProps {
  readonly disabledReason?: string | undefined
  readonly cancelLabel?: string | undefined
  readonly onPrompt: (input: {
    prompt: Prompt
    idempotencyKey: string
  }) => Promise<{ confirmation: Confirmation }>
  readonly onCancel: () => Promise<unknown>
}

export function Composer({ disabledReason, cancelLabel, onPrompt, onCancel }: ComposerProps) {
  const id = useId()
  const [draft, setDraft] = useState("")
  const [failure, setFailure] = useState<{ key: string; message: string }>()
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [sending, setSending] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string>()
  const input = useRef<HTMLTextAreaElement>(null)

  async function send() {
    if (sending || disabledReason || !draft.trim()) return
    const key = failure?.key ?? crypto.randomUUID()
    setSending(true)
    setFailure(undefined)
    setConfirmation(undefined)
    try {
      const result = await onPrompt({
        prompt: [{ type: "text", text: draft }],
        idempotencyKey: key
      })
      setDraft("")
      setConfirmation(result.confirmation)
    } catch (error) {
      setFailure({
        key: error instanceof PromptFailed ? error.idempotencyKey : key,
        message: describeError(error instanceof PromptFailed ? error.cause : error)
      })
    } finally {
      setSending(false)
    }
  }

  async function cancel() {
    if (cancelling) return
    setCancelling(true)
    setCancelError(undefined)
    try {
      await onCancel()
    } catch (error) {
      setCancelError(describeError(error))
    } finally {
      setCancelling(false)
    }
  }

  return (
    <form
      aria-label="Message composer"
      className="shrink-0 border-t p-3"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <div className="mx-auto max-w-4xl space-y-2">
        <label htmlFor={id} className="sr-only">
          Message
        </label>
        <textarea
          id={id}
          ref={input}
          rows={2}
          value={draft}
          disabled={Boolean(disabledReason)}
          readOnly={sending || Boolean(failure)}
          placeholder="Message the agent"
          aria-describedby={disabledReason ? `${id}-reason` : undefined}
          className="block max-h-48 min-h-14 w-full resize-y rounded-md border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted"
          onChange={(event) => {
            setDraft(event.currentTarget.value)
            setConfirmation(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
            event.preventDefault()
            void send()
          }}
        />
        {disabledReason && (
          <p id={`${id}-reason`} className="text-xs text-muted-foreground">
            {disabledReason}
          </p>
        )}
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            Could not send the prompt. {failure.message}
          </p>
        )}
        {confirmation && (
          <p role="status" className="text-xs text-muted-foreground">
            {confirmation === "confirmed"
              ? "Prompt confirmed"
              : "Prompt accepted, awaiting transcript confirmation"}
          </p>
        )}
        {cancelError && (
          <p role="alert" className="text-sm text-destructive">
            Could not cancel. {cancelError}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {cancelLabel && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={cancelling}
              focusableWhenDisabled
              onClick={() => void cancel()}
            >
              {cancelling ? "Cancelling…" : cancelLabel}
            </Button>
          )}
          {failure && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={Boolean(disabledReason)}
              onClick={() => {
                setFailure(undefined)
                input.current?.focus()
              }}
            >
              Edit as new prompt
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            disabled={Boolean(disabledReason) || sending || !draft.trim()}
            focusableWhenDisabled={sending}
          >
            {sending ? "Sending…" : failure ? "Retry prompt" : "Send"}
          </Button>
        </div>
      </div>
    </form>
  )
}
