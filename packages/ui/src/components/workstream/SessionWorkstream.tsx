import type { Workstream, WorkstreamId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { Layers } from "lucide-react"
import { type FormEvent, useId, useState } from "react"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { stageLabel } from "../../lib/workstreams.ts"
import { Button } from "../ui/button.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { SharingNote } from "../team/SharingNote.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"

/** Where a session is, as far as the Coordinator's feed and the engineer's pending choice say. */
export type Membership =
  | { readonly state: "in"; readonly workstreamId: WorkstreamId }
  /** In none; `reason` says why a workstream chosen at its start did not take. */
  | { readonly state: "none"; readonly reason?: string | undefined }
  /**
   * Not known: never shown as "in none" (decision 0016). `lastRead` is the
   * workstream the cache last read it in while the feed is not live, shown
   * marked as such, with nothing to change (0027).
   */
  | { readonly state: "unknown"; readonly lastRead?: WorkstreamId | undefined }
  | { readonly state: "start-unconfirmed" }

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
  /**
   * Whether adding it, the session's first time in a workstream, lets
   * teammates read its transcript (team-coordinator 0005): said before it is
   * added, which waits while that is not known.
   */
  readonly sharing?: boolean | "unknown" | undefined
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
  blocked: waitingFor = unavailable,
  sharing = false
}: SessionWorkstreamProps) {
  const id = useId()
  const [choosing, setChoosing] = useState(false)
  const [target, setTarget] = useState<WorkstreamId | null>(null)
  const { state, run, retry } = useWorkstreamAction(`membership:${sessionId}`, onChange, {
    shows
  })
  const sending = state?.status === "sending" ? state.input.type : undefined
  const lastRead = membership.state === "unknown" ? membership.lastRead : undefined
  const current = membership.state === "in" ? membership.workstreamId : lastRead
  const choices = workstreams.filter((workstream) => workstream.id !== current)
  const known = workstreams.find((workstream) => workstream.id === current)
  const blocked = waitingFor !== undefined || membership.state === "unknown"
  // Where it was last read to be, when that is all that is known.
  const shownIn = membership.state === "in" || lastRead !== undefined
  const reason =
    waitingFor ??
    (membership.state === "unknown" ? "Waiting for the Workstream Coordinator." : undefined)
  // Asked again, an attach shares what it would have shared the first time.
  const attachLost = retry !== undefined && state?.input.type === "attach"
  const retryBlocked =
    waitingFor ??
    (attachLost && sharing === "unknown"
      ? "Waiting for the Workstream Coordinator's record of the team."
      : undefined)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (target === null || blocked || sharing === "unknown") return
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
        {current !== undefined ? (
          <>
            <Link
              to="/workstreams/$workstreamId"
              params={{ workstreamId: current }}
              className="min-w-0 font-medium wrap-anywhere underline-offset-2 hover:underline"
            >
              {known?.title ?? "A workstream not loaded yet"}
            </Link>
            {membership.state === "in" ? null : (
              <span className="text-muted-foreground" title={unavailable}>
                (as last read
                {unavailable === undefined
                  ? "; not confirmed yet)"
                  : "; the Workstream Coordinator is unavailable)"}
              </span>
            )}
          </>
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
        {choosing || (membership.state === "unknown" && lastRead === undefined) ? null : (
          <span className="ml-auto flex gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={blocked || choices.length === 0}
              focusableWhenDisabled
              title={reason ?? (choices.length === 0 ? "There is no other workstream." : undefined)}
              onClick={() => setChoosing(true)}
            >
              {shownIn ? "Move…" : "Add to a workstream…"}
            </Button>
            {shownIn ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={blocked}
                focusableWhenDisabled
                title={reason}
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
            disabled={target === null || blocked || sharing === "unknown"}
            focusableWhenDisabled
          >
            {membership.state === "in" ? "Move" : "Add"}
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setChoosing(false)}>
            Cancel
          </Button>
          {sharing === false ? null : <SharingNote sharing={sharing} className="basis-full" />}
        </form>
      ) : null}
      {attachLost && !choosing && sharing !== false ? <SharingNote sharing={sharing} /> : null}
      <ActionFeedback
        state={state}
        unavailable={retryBlocked}
        onRetry={
          retry === undefined
            ? undefined
            : () => {
                if (retryBlocked === undefined) void retry()
              }
        }
        unconfirmed="Sent. The Workstream Coordinator's feed has not shown it yet."
      />
    </div>
  )
}
