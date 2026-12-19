import type { Workstream, WorkstreamId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { Layers } from "lucide-react"
import { type FormEvent, useId, useState } from "react"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { stageLabel } from "../../lib/workstreams.ts"
import { Button } from "../ui/button.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"

/** Where a session is, as far as the Coordinator's feed and the engineer's pending choice say. */
export type Membership =
  | { readonly state: "in"; readonly workstreamId: WorkstreamId }
  /** In none; `reason` says why a workstream chosen at its start did not take. */
  | { readonly state: "none"; readonly reason?: string | undefined }
  /** Not known yet: never shown as "in none" (decision 0016). */
  | { readonly state: "unknown" | "start-unconfirmed" }

/** One attach, move or detach: the same command attaches and moves (decision 0022). */
export type MembershipInput =
  | {
      readonly type: "attach"
      readonly workstreamId: WorkstreamId
      readonly idempotencyKey: string
    }
  | { readonly type: "detach"; readonly idempotencyKey: string }

export interface SessionWorkstreamProps {
  /** The session's id: where its pending choice is kept. */
  readonly sessionId: string
  readonly membership: Membership
  /** The workstreams it can go to, by stage. */
  readonly workstreams: ReadonlyArray<Pick<Workstream, "id" | "title" | "stage">>
  readonly onChange: (
    input: MembershipInput
  ) => Promise<{ readonly cursor: number; readonly confirmation: string }>
  /** Whether the feed shows the change this answer reports: it settles one left unconfirmed. */
  readonly shows?: ((answer: { readonly cursor: number }) => boolean) | undefined
  /** Why the Coordinator cannot be reached, which the bar says. */
  readonly unavailable?: string | undefined
  /** Why nothing can be changed now: unreachable, or its feeds catching up. */
  readonly blocked?: string | undefined
}

/**
 * The session's workstream, under its header: a link to it, or that it is in
 * none, or that this is not known yet; and attaching it, moving it to another
 * or detaching it. The engineer's choice shows at once while it is pending;
 * the latest choice is the one shown, and a late reply to an earlier one
 * never replaces it.
 */
export function SessionWorkstream({
  sessionId,
  membership,
  workstreams,
  onChange,
  shows,
  unavailable,
  blocked: waitingFor = unavailable
}: SessionWorkstreamProps) {
  const id = useId()
  const [choosing, setChoosing] = useState(false)
  const [target, setTarget] = useState<WorkstreamId | null>(null)
  const { state, run, retry } = useWorkstreamAction(`membership:${sessionId}`, onChange, {
    shows
  })
  const sending = state?.status === "sending" ? state.input.type : undefined
  const current = membership.state === "in" ? membership.workstreamId : undefined
  const choices = workstreams.filter((workstream) => workstream.id !== current)
  const known = workstreams.find((workstream) => workstream.id === current)
  const blocked = waitingFor !== undefined || membership.state === "unknown"
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (target === null || blocked) return
    setChoosing(false)
    setTarget(null)
    void run({ type: "attach", workstreamId: target, idempotencyKey: crypto.randomUUID() })
  }
  return (
    <div
      role="group"
      aria-label="Workstream"
      className="flex shrink-0 flex-col gap-1.5 border-b px-4 py-1.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Layers aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">Workstream:</span>
        {membership.state === "in" ? (
          <Link
            to="/workstreams/$workstreamId"
            params={{ workstreamId: membership.workstreamId }}
            className="min-w-0 font-medium wrap-anywhere underline-offset-2 hover:underline"
          >
            {known?.title ?? "A workstream not loaded yet"}
          </Link>
        ) : membership.state === "none" ? (
          <span>None</span>
        ) : (
          <span className="text-muted-foreground">
            {unavailable === undefined
              ? "Not known yet"
              : "Not known while the Workstream Coordinator is unavailable"}
          </span>
        )}
        {sending === undefined ? null : (
          <span role="status" className="text-muted-foreground">
            {sending === "detach" ? "Detaching…" : "Saving…"}
          </span>
        )}
        {choosing || membership.state === "unknown" ? null : (
          <span className="ml-auto flex gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={blocked || choices.length === 0}
              focusableWhenDisabled
              title={
                waitingFor ?? (choices.length === 0 ? "There is no other workstream." : undefined)
              }
              onClick={() => setChoosing(true)}
            >
              {membership.state === "in" ? "Move…" : "Add to a workstream…"}
            </Button>
            {membership.state === "in" ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={blocked}
                focusableWhenDisabled
                title={waitingFor}
                onClick={() => void run({ type: "detach", idempotencyKey: crypto.randomUUID() })}
              >
                Detach
              </Button>
            ) : null}
          </span>
        )}
      </div>
      {membership.state === "none" && membership.reason !== undefined ? (
        <p className="text-muted-foreground">
          It was not put in the workstream chosen when it started: {membership.reason}
        </p>
      ) : null}
      {choosing ? (
        <form
          onSubmit={submit}
          aria-label={membership.state === "in" ? "Move the session" : "Add the session"}
          className="flex flex-wrap items-center gap-2"
        >
          <label id={`${id}-target-label`} htmlFor={`${id}-target`} className="sr-only">
            Workstream
          </label>
          <Select
            value={target}
            onValueChange={(value) => setTarget(value as WorkstreamId | null)}
            items={choices.map((workstream) => ({
              value: workstream.id,
              label: `${workstream.title} (${stageLabel(workstream.stage)})`
            }))}
          >
            <SelectTrigger id={`${id}-target`} size="sm" className="min-w-56">
              <SelectValue placeholder="Choose a workstream" />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-target-label`}>
              {choices.map((workstream) => (
                <SelectItem key={workstream.id} value={workstream.id}>
                  {workstream.title} ({stageLabel(workstream.stage)})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="submit"
            size="xs"
            disabled={target === null || blocked}
            focusableWhenDisabled
          >
            {membership.state === "in" ? "Move" : "Add"}
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setChoosing(false)}>
            Cancel
          </Button>
        </form>
      ) : null}
      <ActionFeedback
        state={state}
        unavailable={waitingFor}
        onRetry={retry === undefined ? undefined : () => void retry()}
        unconfirmed="Sent. The Workstream Coordinator's feed has not shown it yet."
      />
    </div>
  )
}
