import { maxTextLength, maxWorkstreamTitleLength, type WorkstreamId } from "@kunkodo/protocol"
import { useNavigate, useRouter } from "@tanstack/react-router"
import { type FormEvent, useEffect, useId, useRef } from "react"
import { useDraft } from "../AppMemory.tsx"
import { ActionFeedback } from "../components/workstream/ActionFeedback.tsx"
import { Button } from "../components/ui/button.tsx"
import { Input } from "../components/ui/input.tsx"
import { Label } from "../components/ui/label.tsx"
import { type ActionState, useWorkstreamAction } from "../hooks/useWorkstreamAction.ts"
import { useCoordinator, useWorkstreams, useWorkstreamsBlocked } from "../hooks/useWorkstreams.ts"
import { Page } from "./Page.tsx"

export interface NewWorkstream {
  readonly title: string
  readonly brief: string
  readonly idempotencyKey: string
}

export const textareaClass =
  "w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"

export interface CreateWorkstreamFormProps {
  readonly title: string
  readonly brief: string
  readonly onTitleChange: (title: string) => void
  readonly onBriefChange: (brief: string) => void
  /** The latest attempt, and how it went. */
  readonly state: ActionState<NewWorkstream, unknown> | undefined
  readonly onCreate: (input: NewWorkstream) => void
  readonly onRetry?: (() => void) | undefined
  /** Why nothing can be created now, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}

/**
 * Creating a workstream: a title, and a brief in Markdown. It starts in the
 * backlog; a session started in it makes it active (decision 0013). The same
 * text sent again after a failure goes under the same key, so a reply that was
 * lost never makes two.
 */
export function CreateWorkstreamForm({
  title,
  brief,
  onTitleChange,
  onBriefChange,
  state,
  onCreate,
  onRetry,
  unavailable
}: CreateWorkstreamFormProps) {
  const id = useId()
  const sending = state?.status === "sending"
  const blocked = unavailable ?? (title.trim() === "" ? "A workstream needs a title." : undefined)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (sending || blocked !== undefined) return
    const earlier = state?.input
    const same = earlier !== undefined && earlier.title === title.trim() && earlier.brief === brief
    onCreate({
      title: title.trim(),
      brief,
      idempotencyKey: same ? earlier.idempotencyKey : crypto.randomUUID()
    })
  }
  return (
    <form onSubmit={submit} aria-label="New workstream" className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-title`}>Title</Label>
        <Input
          id={`${id}-title`}
          value={title}
          maxLength={maxWorkstreamTitleLength}
          required
          readOnly={sending}
          autoComplete="off"
          onChange={(event) => onTitleChange(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-brief`}>Brief (optional)</Label>
        <textarea
          maxLength={maxTextLength}
          id={`${id}-brief`}
          value={brief}
          rows={6}
          readOnly={sending}
          className={textareaClass}
          aria-describedby={`${id}-brief-note`}
          onChange={(event) => onBriefChange(event.target.value)}
        />
        <p id={`${id}-brief-note`} className="text-xs text-muted-foreground">
          What it is for, in Markdown. It starts in the backlog, and becomes active when a session
          starts in it.
        </p>
      </div>
      <ActionFeedback
        state={state}
        unavailable={unavailable}
        onRetry={onRetry}
        unconfirmed="Created. The Workstream Coordinator's feed has not shown it yet."
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={sending || blocked !== undefined}
          focusableWhenDisabled
          aria-describedby={unavailable === undefined ? undefined : `${id}-unavailable`}
        >
          {sending ? "Creating…" : "Create workstream"}
        </Button>
        {unavailable === undefined ? null : (
          <p id={`${id}-unavailable`} className="text-xs text-muted-foreground">
            {unavailable}
          </p>
        )}
      </div>
    </form>
  )
}

/** Shown where the host has no Workstream Coordinator, such as a client without one. */
export function NoCoordinatorPage() {
  return (
    <Page
      title="Workstreams are not available"
      description="This app has no Workstream Coordinator to keep them."
    />
  )
}

export function CreateWorkstreamPage() {
  const coordinator = useCoordinator()
  const blocked = useWorkstreamsBlocked()
  const navigate = useNavigate()
  const router = useRouter()
  const { workstreams } = useWorkstreams()
  // Title and brief are one draft: cleared together, or not at all.
  const [draft, setDraft] = useDraft("new-workstream", { title: "", brief: "" })
  // Whether the engineer has set off anywhere since the latest submit or
  // Retry, even to a page still loading: then a creation that settles does
  // not take them to its workstream.
  const elsewhere = useRef(false)
  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", () => {
        elsewhere.current = true
      }),
    [router]
  )
  const action = useWorkstreamAction(
    "create-workstream",
    (input: NewWorkstream) => {
      if (coordinator === undefined) throw new Error("No Workstream Coordinator.")
      const { brief: text, ...rest } = input
      return coordinator.createWorkstream({ ...rest, ...(text === "" ? {} : { brief: text }) })
    },
    {
      shows: ({ workstream }) => workstreams.some((row) => row.id === workstream.id),
      // Created, at once, after Retry or shown late. The form empties only if
      // it still holds what was created; its page opens only from the form
      // that asked, while it is open and the engineer has gone nowhere since.
      onDone: (input, { workstream }, here) => {
        setDraft((current) =>
          current.title.trim() === input.title && current.brief === input.brief
            ? { title: "", brief: "" }
            : current
        )
        if (here && !elsewhere.current)
          void navigate({
            to: "/workstreams/$workstreamId",
            params: { workstreamId: workstream.id satisfies WorkstreamId }
          })
      }
    }
  )
  if (coordinator === undefined) return <NoCoordinatorPage />
  const send = (run: () => Promise<void>) => {
    elsewhere.current = false
    void run()
  }
  return (
    <Page title="New workstream">
      <CreateWorkstreamForm
        title={draft.title}
        brief={draft.brief}
        onTitleChange={(title) => setDraft((current) => ({ ...current, title }))}
        onBriefChange={(brief) => setDraft((current) => ({ ...current, brief }))}
        state={action.state}
        onCreate={(input) => send(() => action.run(input))}
        onRetry={
          action.retry === undefined
            ? undefined
            : () => send(() => action.retry?.() ?? Promise.resolve())
        }
        unavailable={blocked}
      />
    </Page>
  )
}
