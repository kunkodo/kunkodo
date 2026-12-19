import { PromptFailed } from "@kunkodo/client"
import type { Prompt, UserMessageId } from "@kunkodo/protocol"
import { useId, useRef, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { describeError } from "../../lib/errors.ts"
import { Button } from "../ui/button.tsx"

type Confirmation = "confirmed" | "sent-but-unconfirmed"

/** What the box holds for a session: the text, and the key of a send that failed. */
interface Draft {
  readonly text: string
  /** Retried with the same key, so a send whose reply was lost is not sent twice. */
  readonly failure?: { readonly key: string; readonly message: string }
}

const empty: Draft = { text: "" }

interface ComposerProps {
  /** Where the draft is kept, such as the session's id: it outlives the page. */
  readonly draftKey: string
  /** Why nothing can be written, such as a closed session. */
  readonly disabledReason?: string | undefined
  /** Why nothing can be sent now, though the draft can still be written. */
  readonly blockedReason?: string | undefined
  readonly cancelLabel?: string | undefined
  /** The prompts the transcript shows: one sent but unconfirmed is confirmed once it is there. */
  readonly shown?: ReadonlySet<string> | undefined
  readonly onPrompt: (input: {
    prompt: Prompt
    idempotencyKey: string
  }) => Promise<{ confirmation: Confirmation; messageId?: UserMessageId }>
  readonly onCancel: () => Promise<unknown>
}

export function Composer({
  draftKey,
  disabledReason,
  blockedReason,
  cancelLabel,
  shown,
  onPrompt,
  onCancel
}: ComposerProps) {
  const id = useId()
  const [draft, setDraft] = useDraft<Draft>(`prompt:${draftKey}`, empty)
  const { text, failure } = draft
  const [unconfirmed, setUnconfirmed] = useState<string>()
  const [sending, setSending] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string>()
  const input = useRef<HTMLTextAreaElement>(null)
  const blocked = disabledReason ?? blockedReason

  async function send() {
    if (sending || blocked || !text.trim()) return
    const key = failure?.key ?? crypto.randomUUID()
    const sent = text
    setSending(true)
    setUnconfirmed(undefined)
    setDraft({ text: sent })
    try {
      const result = await onPrompt({
        prompt: [{ type: "text", text: sent }],
        idempotencyKey: key
      })
      // Kept if the engineer has typed on meanwhile, as after leaving the page.
      setDraft((current) => (current.text === sent ? empty : current))
      // Confirmed: the transcript shows it, and that says enough.
      if (result.confirmation === "sent-but-unconfirmed") setUnconfirmed(result.messageId ?? key)
    } catch (error) {
      setDraft((current) => ({
        ...current,
        failure: {
          key: error instanceof PromptFailed ? error.idempotencyKey : key,
          message: describeError(error instanceof PromptFailed ? error.cause : error)
        }
      }))
    } finally {
      setSending(false)
    }
  }

  async function cancel() {
    if (cancelling || blockedReason) return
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

  const awaiting = unconfirmed !== undefined && !shown?.has(unconfirmed)
  return (
    <form
      aria-label="Prompt the agent"
      className="shrink-0 border-t p-3"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <div className="mx-auto max-w-4xl space-y-2">
        <label htmlFor={id} className="sr-only">
          Prompt
        </label>
        <textarea
          id={id}
          ref={input}
          rows={2}
          value={text}
          disabled={Boolean(disabledReason)}
          readOnly={sending || Boolean(failure)}
          placeholder="Prompt the agent"
          aria-describedby={`${id}-hint${blocked ? ` ${id}-reason` : ""}`}
          className="block max-h-48 min-h-14 w-full resize-y rounded-md border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted"
          onChange={(event) => {
            setDraft({ ...draft, text: event.currentTarget.value })
            setUnconfirmed(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
            event.preventDefault()
            void send()
          }}
        />
        {blocked && (
          <p id={`${id}-reason`} className="text-xs text-muted-foreground">
            {blocked}
          </p>
        )}
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            Could not send the prompt. {failure.message}
          </p>
        )}
        <p role="status" className="text-xs text-muted-foreground empty:sr-only">
          {awaiting ? "Prompt sent; waiting for the transcript to show it." : ""}
        </p>
        {cancelError && (
          <p role="alert" className="text-sm text-destructive">
            Could not cancel. {cancelError}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p id={`${id}-hint`} className="mr-auto text-xs text-muted-foreground">
            Enter to send, Shift+Enter for a new line
          </p>
          {cancelLabel && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={cancelling || Boolean(blockedReason)}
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
                setDraft({ text })
                input.current?.focus()
              }}
            >
              Edit as new prompt
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            disabled={Boolean(blocked) || sending || !text.trim()}
            focusableWhenDisabled={sending || Boolean(blockedReason)}
          >
            {sending ? "Sending…" : failure ? "Retry prompt" : "Send"}
          </Button>
        </div>
      </div>
    </form>
  )
}
