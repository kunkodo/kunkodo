import type { EntryRow, EventRow, SubscriptionRow, WorkstreamAction } from "@kunkodo/client"
import {
  type EntryId,
  forgeItemRefOf,
  type SessionId,
  type SubscriptionTarget,
  type WorkstreamId
} from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { Link } from "@tanstack/react-router"
import { Bell, CircleDot, ScrollText } from "lucide-react"
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { useForgeItems } from "../../hooks/useForge.ts"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import {
  useCoordinator,
  usePendingWorkstreamActions,
  useWorkstreamHistory
} from "../../hooks/useWorkstreams.ts"
import { decisionName } from "../../lib/decisionReview.ts"
import { forgeEventTitle, isForgeEvent, itemAddressName } from "../../lib/forge.ts"
import { entryName } from "../../lib/links.ts"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"
import { ForgeItemBadges, ForgeItemLink } from "./ForgeItem.tsx"
import { linkClass } from "./WebLink.tsx"
import { EventStatus } from "./WriteStatus.tsx"

type SubscribeInput = Extract<WorkstreamAction, { type: "subscribe" }>["input"]

const none: ReadonlyArray<never> = []

/** A followed item in words, for the summary line: how many of each kind. */
const summary = (targets: ReadonlyArray<SubscriptionTarget>): string => {
  const counts = new Map<string, number>()
  for (const target of targets) {
    const kind =
      target.type === "decision"
        ? "decision"
        : target.type === "forge_item"
          ? target.item.kind === "pull-request"
            ? "pull request"
            : target.item.kind === "issue" || target.item.kind === "commit"
              ? target.item.kind
              : "item"
          : "item"
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts].map(([kind, count]) => `${count} ${kind}${count === 1 ? "" : "s"}`).join(", ")
}

function DecisionName({
  workstreamId,
  decisionId,
  name
}: {
  readonly workstreamId: WorkstreamId
  readonly decisionId: EntryId
  readonly name: string
}) {
  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId }}
      hash={`entry-${decisionId}`}
      className={`${linkClass} min-w-0 wrap-anywhere`}
    >
      {name}
    </Link>
  )
}

/** What a subscription follows: a decision by its choice, a forge item by its title and state. */
function TargetName({
  target,
  name
}: {
  readonly target: SubscriptionTarget
  readonly name: (id: EntryId) => string | undefined
}) {
  const forgeItem = useForgeItems()
  switch (target.type) {
    case "decision":
      return (
        <>
          <ScrollText aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
          <span className="sr-only">Decision: </span>
          <DecisionName
            workstreamId={target.workstreamId}
            decisionId={target.decisionId}
            name={name(target.decisionId) ?? "A decision not loaded yet"}
          />
        </>
      )
    case "forge_item": {
      const metadata = forgeItem(target.item.url)
      return (
        <>
          <CircleDot aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
          <ForgeItemLink item={target.item} title={metadata?.title} />
          <ForgeItemBadges metadata={metadata} />
        </>
      )
    }
    case "unknown":
      return <span className="text-muted-foreground">Something this version does not show</span>
  }
}

function SubscriptionItem({
  row,
  name,
  removing,
  blocked
}: {
  readonly row: SubscriptionRow
  readonly name: (id: EntryId) => string | undefined
  /** Whether the client has the engineer's Remove of it pending. */
  readonly removing: boolean
  readonly blocked: string | undefined
}) {
  const coordinator = useCoordinator()
  const action = useWorkstreamAction(`unsubscribe:${row.id}`, coordinator.unsubscribe, {
    shows: (answer) =>
      (coordinator.subscriptions.get(answer.subscription.id)?.cursor ?? 0) >= answer.cursor
  })
  const busy = removing || action.sending
  return (
    <li className="flex flex-col gap-1">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <TargetName target={row.target} name={name} />
        <span className="text-muted-foreground">
          {row.createdBy.type === "person" ? "· followed on your word" : "· followed by the agent"}
        </span>
        <span className="ml-auto">
          {busy ? (
            <span role="status" className="text-muted-foreground">
              Removing…
            </span>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={blocked !== undefined}
              focusableWhenDisabled
              title={blocked}
              onClick={() =>
                void action.run(
                  action.state?.input ?? {
                    subscriptionId: row.id,
                    idempotencyKey: crypto.randomUUID()
                  }
                )
              }
            >
              {action.retry ? "Retry removal" : "Remove"}
            </Button>
          )}
        </span>
      </span>
      <ActionFeedback
        state={action.state}
        unavailable={blocked}
        unconfirmed="Removal sent. The Workstream Coordinator's feed has not shown it yet."
      />
    </li>
  )
}

/** A field of the follow form that cannot be sent, and why, in words. */
interface FollowProblem {
  readonly field: "address" | "decision"
  readonly message: string
}

/**
 * Following something more on the session's behalf (events-integrations 0002):
 * a pull request, issue or commit by its address, recognised as typed links
 * recognise one before it is sent, or a decision in its workstream.
 */
function FollowForm({
  sessionId,
  workstreamId,
  followed,
  blocked,
  onSubmit,
  onCancel
}: {
  readonly sessionId: SessionId
  readonly workstreamId: WorkstreamId
  /** What the session follows now, so that following it again says so. */
  readonly followed: ReadonlyArray<SubscriptionTarget>
  readonly blocked: string | undefined
  readonly onSubmit: (input: SubscribeInput) => void
  readonly onCancel: () => void
}) {
  const id = useId()
  const [kind, setKind] = useState<"forge_item" | "decision">("forge_item")
  const [address, setAddress] = useState("")
  const [decision, setDecision] = useState<EntryId | null>(null)
  const [problems, setProblems] = useState<ReadonlyArray<FollowProblem>>([])
  const { entries, decisions } = useWorkstreamHistory(workstreamId)
  const choices = useMemo(
    () =>
      entries.filter(
        (entry) =>
          entry.body.type === "decision" &&
          decisions.get(entry.id)?.status !== "superseded" &&
          !followed.some((target) => target.type === "decision" && target.decisionId === entry.id)
      ),
    [entries, decisions, followed]
  )
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (blocked !== undefined) return
    if (kind === "forge_item") {
      const typed = address.trim()
      const item = typed === "" ? undefined : forgeItemRefOf(typed)
      if (item === undefined) {
        setProblems([
          {
            field: "address",
            message:
              typed === ""
                ? "Enter the address of a pull request, issue or commit."
                : "That is not the address of a pull request, issue or commit at GitHub or a Gitea, such as https://github.com/owner/repo/pull/12."
          }
        ])
        return
      }
      if (followed.some((target) => target.type === "forge_item" && target.item.url === item.url)) {
        setProblems([{ field: "address", message: "The session follows this item already." }])
        return
      }
      setProblems([])
      setAddress("")
      onSubmit({
        sessionId,
        target: { type: "forge_item", workstreamId, url: typed },
        idempotencyKey: crypto.randomUUID()
      })
      return
    }
    if (decision === null) {
      setProblems([{ field: "decision", message: "Choose a decision to follow." }])
      return
    }
    setProblems([])
    setDecision(null)
    onSubmit({
      sessionId,
      target: { type: "decision", workstreamId, decisionId: decision },
      idempotencyKey: crypto.randomUUID()
    })
  }
  const problem = (field: FollowProblem["field"]) =>
    problems.find((candidate) => candidate.field === field)
  const addressProblem = problem("address")
  const decisionProblem = problem("decision")
  return (
    <form
      onSubmit={submit}
      aria-label="Follow for the session"
      className="flex flex-col gap-1.5 rounded-md border p-2"
    >
      <fieldset className="flex flex-wrap gap-x-3 gap-y-1">
        <legend className="sr-only">What to follow</legend>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            name={`${id}-kind`}
            checked={kind === "forge_item"}
            onChange={() => {
              setKind("forge_item")
              setProblems([])
            }}
            className="size-3.5 accent-primary"
          />
          A pull request, issue or commit
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            name={`${id}-kind`}
            checked={kind === "decision"}
            onChange={() => {
              setKind("decision")
              setProblems([])
            }}
            className="size-3.5 accent-primary"
          />
          A decision in its workstream
        </label>
      </fieldset>
      {kind === "forge_item" ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-address`} className="font-medium">
            Address
          </label>
          <Input
            id={`${id}-address`}
            value={address}
            autoFocus
            placeholder="https://github.com/owner/repo/pull/12"
            aria-invalid={addressProblem !== undefined || undefined}
            aria-describedby={`${id}-address-help${addressProblem === undefined ? "" : ` ${id}-address-problem`}`}
            onChange={(event) => setAddress(event.target.value)}
            className="h-7 text-xs md:text-xs"
          />
          <p id={`${id}-address-help`} className="text-muted-foreground">
            The agent is told when it changes: its state, comments, commits and checks.
          </p>
          {addressProblem === undefined ? null : (
            <p id={`${id}-address-problem`} className="text-destructive">
              {addressProblem.message}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <label id={`${id}-decision-label`} htmlFor={`${id}-decision`} className="font-medium">
            Decision
          </label>
          <Select
            value={decision}
            onValueChange={(value) => setDecision(value as EntryId | null)}
            items={choices.map((entry) => ({ value: entry.id, label: decisionName(entry) }))}
          >
            <SelectTrigger
              id={`${id}-decision`}
              size="sm"
              className="w-full max-w-md"
              aria-invalid={decisionProblem !== undefined || undefined}
              aria-describedby={`${id}-decision-help${decisionProblem === undefined ? "" : ` ${id}-decision-problem`}`}
            >
              <SelectValue
                placeholder={choices.length === 0 ? "No decision to follow" : "Choose a decision"}
              />
            </SelectTrigger>
            <SelectContent aria-labelledby={`${id}-decision-label`}>
              {choices.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {decisionName(entry)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id={`${id}-decision-help`} className="text-muted-foreground">
            The agent is told when the decision is disputed or superseded.
          </p>
          {decisionProblem === undefined ? null : (
            <p id={`${id}-decision-problem`} className="text-destructive">
              {decisionProblem.message}
            </p>
          )}
        </div>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          size="xs"
          disabled={blocked !== undefined}
          focusableWhenDisabled
          title={blocked}
        >
          Follow
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** A pending follow, named from what was sent. */
function pendingName(input: SubscribeInput, name: (id: EntryId) => string | undefined): string {
  const { target } = input
  if (target.type === "decision") return name(target.decisionId) ?? "a decision"
  const item = forgeItemRefOf(target.url)
  return item === undefined ? target.url : itemAddressName(item)
}

/** An undelivered event in a line: what it was about. */
function eventLabel(row: EventRow, name: (id: EntryId) => string | undefined): ReactNode {
  const { event } = row
  if (isForgeEvent(event)) return `${forgeEventTitle(event)} (${itemAddressName(event.item)})`
  if (event.type === "decision_disputed" || event.type === "decision_superseded")
    return `${event.type === "decision_disputed" ? "Dispute" : "Supersede"} of “${
      name(event.decisionId) ?? "a decision"
    }”`
  return "An event of a kind this version does not show"
}

/**
 * What a session follows, under its workstream (events-integrations 0002,
 * 0003): the decisions and forge items it is told of, each with Remove; and
 * "Follow…" on its behalf, for a session that can still be told, in a
 * workstream. Its events that could not be delivered are listed with the
 * reason, and Dismiss. Every change is keyed and shown pending until the
 * Coordinator's feed confirms it.
 */
export function SessionFollowing({
  sessionId,
  workstreamId,
  canFollow,
  blocked
}: {
  readonly sessionId: SessionId
  /** The workstream it is in, as the feed confirmed: what it can follow. */
  readonly workstreamId: WorkstreamId | undefined
  /** False for a closed session or a checker: neither is ever told again. */
  readonly canFollow: boolean
  /** Why nothing can be changed now: unreachable, or a feed catching up. */
  readonly blocked: string | undefined
}) {
  const id = useId()
  const coordinator = useCoordinator()
  const { data: subscriptionRows } = useLiveQuery(() => coordinator.subscriptions)
  const { data: eventRows } = useLiveQuery(() => coordinator.events)
  const { data: entryRows } = useLiveQuery(() => coordinator.entries)
  const pending = usePendingWorkstreamActions()
  const [open, setOpen] = useDraft(`following:${sessionId}:open`, false)
  const [adding, setAdding] = useState(false)
  const follow = useWorkstreamAction(`subscribe:${sessionId}`, coordinator.subscribe, {
    shows: (answer) =>
      (coordinator.subscriptions.get(answer.subscription.id)?.cursor ?? 0) >= answer.cursor
  })
  const name = useMemo(() => {
    const byId = new Map(
      ((entryRows ?? none) as ReadonlyArray<EntryRow>).map((entry) => [entry.id, entry])
    )
    return (decisionId: EntryId) => {
      const entry = byId.get(decisionId)
      return entry === undefined ? undefined : entryName(entry)
    }
  }, [entryRows])
  const live = useMemo(
    () =>
      ((subscriptionRows ?? none) as ReadonlyArray<SubscriptionRow>)
        .filter(
          ({ subscriber, ended }) =>
            ended === undefined &&
            subscriber.type === "session" &&
            subscriber.sessionId === sessionId
        )
        .toSorted((a, b) => a.createdAt - b.createdAt),
    [subscriptionRows, sessionId]
  )
  const undelivered = useMemo(
    () =>
      ((eventRows ?? none) as ReadonlyArray<EventRow>)
        .filter((row) => row.sessionId === sessionId && row.delivery.type === "undelivered")
        .toSorted((a, b) => a.createdAt - b.createdAt),
    [eventRows, sessionId]
  )
  const removing = new Set(
    pending.flatMap((action) =>
      action.type === "unsubscribe" ? [action.input.subscriptionId as string] : []
    )
  )
  const following = pending.flatMap((action) =>
    action.type === "subscribe" && action.input.sessionId === sessionId ? [action.input] : []
  )
  const addable = canFollow && workstreamId !== undefined
  if (!addable && live.length === 0 && undelivered.length === 0 && following.length === 0)
    return null
  const count = live.length
  return (
    <div
      role="group"
      aria-label="Following"
      className="flex shrink-0 flex-col gap-1.5 border-b px-4 py-1.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Bell aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">Follows:</span>
        <span>{count === 0 ? "Nothing" : summary(live.map(({ target }) => target))}</span>
        {following.length === 0 ? null : (
          <span role="status" className="text-muted-foreground">
            Following {following.map((input) => pendingName(input, name)).join(", ")}…
          </span>
        )}
        <span className="ml-auto flex gap-1.5">
          {count === 0 ? null : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-expanded={open}
              aria-controls={`${id}-list`}
              onClick={() => setOpen(!open)}
            >
              {open ? "Hide" : "Show"}
            </Button>
          )}
          {addable && !adding ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={blocked !== undefined}
              focusableWhenDisabled
              title={blocked}
              onClick={() => setAdding(true)}
            >
              Follow…
            </Button>
          ) : null}
        </span>
      </div>
      {open && count > 0 ? (
        <ul
          id={`${id}-list`}
          aria-label="What the session follows"
          className="flex max-h-40 flex-col gap-1 overflow-y-auto"
        >
          {live.map((row) => (
            <SubscriptionItem
              key={row.id}
              row={row}
              name={name}
              removing={removing.has(row.id)}
              blocked={blocked}
            />
          ))}
        </ul>
      ) : null}
      {addable && adding ? (
        <FollowForm
          sessionId={sessionId}
          workstreamId={workstreamId}
          followed={live.map(({ target }) => target)}
          blocked={blocked}
          onSubmit={(input) => {
            setAdding(false)
            void follow.run(input)
          }}
          onCancel={() => setAdding(false)}
        />
      ) : null}
      <ActionFeedback
        state={follow.state}
        unavailable={blocked}
        onRetry={follow.retry === undefined ? undefined : () => void follow.retry?.()}
        unconfirmed="Sent. The Workstream Coordinator's feed has not shown it yet."
      />
      {undelivered.length === 0 ? null : (
        <section aria-labelledby={`${id}-undelivered`} className="flex flex-col gap-1">
          <h2 id={`${id}-undelivered`} className="font-medium text-destructive">
            Not delivered
          </h2>
          <ul className="flex flex-col gap-1">
            {undelivered.map((row) => (
              <li key={row.id}>
                <EventStatus state={row} label={eventLabel(row, name)} unavailable={blocked} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
