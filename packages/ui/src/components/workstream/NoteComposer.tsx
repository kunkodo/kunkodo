import { type FormEvent, useId } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { Button } from "../ui/button.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"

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
  unavailable
}: {
  /** Where the draft and the action are kept: the workstream's id. */
  readonly draftKey: string
  readonly onWrite: (input: NoteInput) => Promise<{ readonly confirmation: string }>
  readonly unavailable?: string | undefined
}) {
  const id = useId()
  const [text, setText, clear] = useDraft(`note:${draftKey}`, "")
  const { state, run, retry } = useWorkstreamAction(`note:${draftKey}`, onWrite)
  const sending = state?.status === "sending"
  const blocked = sending || unavailable !== undefined || text.trim() === ""
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (blocked) return
    const earlier = state?.input
    const idempotencyKey =
      earlier !== undefined && earlier.text === text ? earlier.idempotencyKey : crypto.randomUUID()
    const answer = await run({ text, idempotencyKey })
    if (answer !== undefined) clear()
  }
  return (
    <form
      onSubmit={(event) => void submit(event)}
      aria-label="Write a note"
      className="flex flex-col gap-1.5"
    >
      <label htmlFor={`${id}-note`} className="text-sm font-medium">
        Note
      </label>
      <textarea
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
