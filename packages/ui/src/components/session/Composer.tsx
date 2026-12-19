import { PromptFailed } from "@kunkodo/client"
import type { Prompt, UserMessageId } from "@kunkodo/protocol"
import { useId, useRef, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { describeError } from "../../lib/errors.ts"
import { outboxKey } from "../../lib/memory.ts"
import { Button } from "../ui/button.tsx"

type Confirmation = "confirmed" | "sent-but-unconfirmed"

/**
 * What the box holds for a session, kept in the page's memory so that it
 * outlives the session's page: the draft, and the prompt being sent or that
 * failed. A sent prompt is fixed, text and key together: its answer applies
 * to it alone, never to a later draft, and a retry sends the same text under
 * the same key, so a send whose reply was lost is not made twice.
 */
export interface Outbox {
  readonly text: string
  /** A prompt accepted but not yet seen in the transcript: its message id, or its key. */
  readonly unconfirmed?: string
  readonly pending?: {
    readonly text: string
    readonly key: string
    readonly state: "sending" | "failed"
    readonly message?: string
  }
}

const empty: Outbox = { text: "" }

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
  const [outbox, setOutbox] = useDraft<Outbox>(outboxKey(draftKey), empty)
  const { pending } = outbox
  const text = pending?.text ?? outbox.text
  const sending = pending?.state === "sending"
  const failure = pending?.state === "failed" ? pending : undefined
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string>()
  const input = useRef<HTMLTextAreaElement>(null)
  const blocked = disabledReason ?? blockedReason

  async function send() {
    if (sending || blocked || !text.trim()) return
    // A retry is the same prompt: the same text, under the same key.
    const key = failure?.key ?? crypto.randomUUID()
    const sent = text
    setOutbox({ text: "", pending: { text: sent, key, state: "sending" } })
    /** Applies the answer to this prompt only, wherever the engineer is now. */
    const settle = (next: (current: Outbox) => Outbox) =>
      setOutbox((current) => (current.pending?.key === key ? next(current) : current))
    try {
      const result = await onPrompt({ prompt: [{ type: "text", text: sent }], idempotencyKey: key })
      // Confirmed: the transcript shows it, and that says enough. Not yet:
      // kept with the session, so that it still says so after a return.
      settle(({ pending: _sent, ...rest }) =>
        result.confirmation === "sent-but-unconfirmed"
          ? { ...rest, unconfirmed: result.messageId ?? key }
          : rest
      )
    } catch (error) {
      settle((current) => ({
        ...current,
        pending: {
          text: sent,
          key: error instanceof PromptFailed ? error.idempotencyKey : key,
          state: "failed",
          message: describeError(error instanceof PromptFailed ? error.cause : error)
        }
      }))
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

  const { unconfirmed } = outbox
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
          // A prompt being sent, or that failed, is fixed until it is retried or
          // taken back as a new draft.
          readOnly={pending !== undefined}
          placeholder="Prompt the agent"
          aria-describedby={`${id}-hint${blocked ? ` ${id}-reason` : ""}`}
          className="block max-h-48 min-h-14 w-full resize-y rounded-md border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted"
          onChange={(event) => {
            if (pending === undefined) setOutbox({ text: event.currentTarget.value })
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
                // A new prompt, with a key of its own.
                setOutbox({ text })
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
