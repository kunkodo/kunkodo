import { maxTextLength } from "@kunkodo/protocol"
import { type FormEvent, useId } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { Button } from "../ui/button.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"

/** What the Coordinator answers for a written entry: its id and place in the log. */
export interface WrittenEntry {
  readonly entry: { readonly id: string }
  readonly cursor: number
}

export interface NoteInput {
  readonly text: string
  readonly idempotencyKey: string
}

/**
 * The engineer's own note at the foot of a workstream's log. The text is kept
 * in the page's memory until the note is written; the same text sent again
 * after a failure goes under the same key, so a lost reply never writes it
 * twice.
 */
export function NoteComposer({
  draftKey,
  onWrite,
  shows,
  unavailable
}: {
  /** Where the draft and the action are kept: the workstream's id. */
  readonly draftKey: string
  readonly onWrite: (input: NoteInput) => Promise<WrittenEntry & { readonly confirmation: string }>
  /** Whether the log shows the entry an answer reports: it settles a note left unconfirmed. */
  readonly shows?: ((answer: WrittenEntry) => boolean) | undefined
  readonly unavailable?: string | undefined
}) {
  const id = useId()
  const [text, setText] = useDraft(`note:${draftKey}`, "")
  const { state, run, retry } = useWorkstreamAction(`note:${draftKey}`, onWrite, {
    shows,
    // Written, whether at once, after Retry or shown late: the box empties
    // only if it still holds the text that was written.
    onDone: (input) => setText((current) => (current === input.text ? "" : current))
  })
  const sending = state?.status === "sending"
  const blocked = sending || unavailable !== undefined || text.trim() === ""
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (blocked) return
    const earlier = state?.input
    const idempotencyKey =
      earlier !== undefined && earlier.text === text ? earlier.idempotencyKey : crypto.randomUUID()
    void run({ text, idempotencyKey })
  }
  return (
    <form onSubmit={submit} aria-label="Write a note" className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-note`} className="text-sm font-medium">
        Note
      </label>
      <textarea
        maxLength={maxTextLength}
        id={`${id}-note`}
        value={text}
        rows={3}
        readOnly={sending}
        onChange={(event) => setText(event.target.value)}
        className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        aria-describedby={`${id}-note-help`}
      />
      <p id={`${id}-note-help`} className="text-xs text-muted-foreground">
        Markdown. An entry in the log is never changed afterwards.
      </p>
      <ActionFeedback
        state={state}
        unavailable={unavailable}
        onRetry={retry === undefined ? undefined : () => void retry()}
        unconfirmed="Note sent. The Workstream Coordinator's feed has not shown it yet."
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          size="sm"
          disabled={blocked}
          focusableWhenDisabled
          title={unavailable}
        >
          {sending ? "Writing…" : "Add note"}
        </Button>
      </div>
    </form>
  )
}
