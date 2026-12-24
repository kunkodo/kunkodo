import type { EntryRow, EventRow, SubscriptionRow, WorkstreamAction } from "@kunkodo/client"
import {
  type EntryId,
  type ForgeItemRef,
  type SessionId,
  type SubscriptionTarget,
  type WorkstreamId
} from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { Link } from "@tanstack/react-router"
import { Bell, CircleDot, ScrollText } from "lucide-react"
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { useFocusFallback } from "../../hooks/useFocusFallback.ts"
import { useForgeItemRecogniser, useForgeItems } from "../../hooks/useForge.ts"
import { useTeammate } from "../../hooks/useTeam.ts"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import {
  useCoordinator,
  usePendingWorkstreamActions,
  useWorkstreamHistory,
  useWorkstreams
} from "../../hooks/useWorkstreams.ts"
import { decisionName } from "../../lib/decisionReview.ts"
import { forgeEventTitle, isForgeEvent, itemAddressName } from "../../lib/forge.ts"
import { entryName, linkKindLabel } from "../../lib/links.ts"
import { type ActionFailure, actionFailure } from "../../lib/workstreams.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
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
  elsewhere,
  blocked
}: {
  readonly row: SubscriptionRow
  readonly name: (id: EntryId) => string | undefined
  /** Whether the client has the engineer's Remove of it pending. */
  readonly removing: boolean
  /** The workstream it follows the item in, when that is not the session's now. */
  readonly elsewhere: string | undefined
  readonly blocked: string | undefined
}) {
  const coordinator = useCoordinator()
  const action = useWorkstreamAction(`unsubscribe:${row.id}`, coordinator.unsubscribe, {
    shows: (answer) =>
      (coordinator.subscriptions.get(answer.subscription.id)?.cursor ?? 0) >= answer.cursor
  })
  const teammate = useTeammate()(row.createdBy)
  const busy = removing || action.sending
  // Answered and not shown by the feed yet: sending it again would change nothing.
  const awaitingFeed = action.state?.status === "unconfirmed"
  return (
    <li data-row className="flex flex-col gap-1">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <TargetName target={row.target} name={name} />
        {elsewhere === undefined ? null : (
          <span className="text-muted-foreground">in {elsewhere}</span>
        )}
        <span className="text-muted-foreground">
          {row.createdBy.type !== "person"
            ? "· followed by the agent"
            : teammate === undefined
              ? "· followed on your word"
              : `· followed on ${teammate}'s word`}
        </span>
        <span className="ml-auto">
          {/* One button throughout, so that the keyboard stays on it. */}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={blocked !== undefined || busy || awaitingFeed}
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
            {busy
              ? "Removing…"
              : awaitingFeed
                ? "Removal sent…"
                : action.retry
                  ? "Retry removal"
                  : "Remove"}
          </Button>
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
  outstanding,
  blocked,
  onSubmit,
  onCancel
}: {
  readonly sessionId: SessionId
  readonly workstreamId: WorkstreamId
  /** What the session follows now, so that following it again says so. */
  readonly followed: ReadonlyArray<SubscriptionTarget>
  /** The targets of follows sent and not settled, by `targetKey`. */
  readonly outstanding: ReadonlySet<string>
  readonly blocked: string | undefined
  /** With the item the address was recognised as, for a forge item's follow. */
  readonly onSubmit: (input: SubscribeInput, item: ForgeItemRef | undefined) => void
  readonly onCancel: () => void
}) {
  const id = useId()
  const recognise = useForgeItemRecogniser()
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
          !followed.some(
            (target) =>
              target.type === "decision" &&
              target.workstreamId === workstreamId &&
              target.decisionId === entry.id
          )
      ),
    [entries, decisions, followed, workstreamId]
  )
  // Nothing to choose: Follow and the picker wait, and the help says why.
  const noChoice =
    kind === "decision" && choices.length === 0
      ? entries.some(
          (entry) =>
            entry.body.type === "decision" && decisions.get(entry.id)?.status !== "superseded"
        )
        ? "The session follows every decision of its workstream that is not superseded."
        : "Its workstream has no decision that is not superseded."
      : undefined
  // A choice the feed has since made unavailable, such as a decision
  // superseded meanwhile, is never shown or sent.
  const chosen =
    decision !== null && choices.some((entry) => entry.id === decision) ? decision : null
  const stale = decision !== null && chosen === null
  // Cleared as soon as it goes (during render, as React advises for state
  // that follows other state), so that it never comes back if it is offered
  // again.
  if (stale) {
    setDecision(null)
    setProblems([
      {
        field: "decision",
        message:
          "The decision chosen can no longer be followed: it was superseded or is followed now. Choose another."
      }
    ])
  }
  // What the address is can wait on the Jira sites: Follow waits with it,
  // and the form says so rather than refuse it (evidence-pointers-jira 0015).
  const sitesWait =
    kind === "forge_item" &&
    address.trim() !== "" &&
    recognise(address.trim()).type === "sites-unknown"
      ? "Whether this is an issue at a Jira site you added is known once the Workstream Coordinator lists its Jira sites. Follow waits until then."
      : undefined
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (blocked !== undefined || noChoice !== undefined) return
    if (kind === "forge_item") {
      const typed = address.trim()
      const found = typed === "" ? undefined : recognise(typed)
      if (found?.type === "sites-unknown") return
      const item = found?.value
      if (item === undefined) {
        setProblems([
          {
            field: "address",
            message:
              typed === ""
                ? "Enter the address of a pull request, issue or commit."
                : "That is not the address of a pull request, issue or commit at GitHub or a Gitea, or of an issue at a Jira site, such as https://github.com/owner/repo/pull/12."
          }
        ])
        return
      }
      const target = { type: "forge_item", workstreamId, url: typed } as const
      if (
        followed.some(
          (candidate) =>
            candidate.type === "forge_item" &&
            candidate.workstreamId === workstreamId &&
            candidate.item.url === item.url
        )
      ) {
        setProblems([{ field: "address", message: "The session follows this item already." }])
        return
      }
      if (outstanding.has(targetKey(target, item))) {
        setProblems([
          { field: "address", message: "A follow of this item is under way. See below." }
        ])
        return
      }
      setProblems([])
      setAddress("")
      onSubmit({ sessionId, target, idempotencyKey: crypto.randomUUID() }, item)
      return
    }
    if (chosen === null) {
      setDecision(null)
      setProblems([{ field: "decision", message: "Choose a decision to follow." }])
      return
    }
    const target = { type: "decision", workstreamId, decisionId: chosen } as const
    if (outstanding.has(targetKey(target, undefined))) {
      setProblems([
        { field: "decision", message: "A follow of this decision is under way. See below." }
      ])
      return
    }
    setProblems([])
    setDecision(null)
    onSubmit({ sessionId, target, idempotencyKey: crypto.randomUUID() }, undefined)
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
            onChange={(event) => {
              setAddress(event.target.value)
              // A problem with what was typed before goes with it.
              setProblems((before) => before.filter((found) => found.field !== "address"))
            }}
            className="h-7 text-xs md:text-xs"
          />
          <p id={`${id}-address-help`} role="status" className="text-muted-foreground">
            {sitesWait ??
              "The agent is told when it changes: its state, comments, commits and checks."}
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
            value={chosen}
            disabled={noChoice !== undefined}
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
            {noChoice ?? "The agent is told when the decision is disputed or superseded."}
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
          disabled={blocked !== undefined || noChoice !== undefined || sitesWait !== undefined}
          focusableWhenDisabled
          title={blocked ?? noChoice ?? sitesWait}
          aria-describedby={noChoice === undefined ? undefined : `${id}-decision-help`}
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

/**
 * A follow's target by its parts: the workstream, and the decision or the
 * item's own address, so that two addresses of one item are one target.
 */
const targetKey = (target: SubscribeInput["target"], item: ForgeItemRef | undefined): string =>
  JSON.stringify(
    target.type === "decision"
      ? [target.workstreamId, "decision", target.decisionId]
      : [target.workstreamId, "forge_item", item?.url ?? target.url]
  )

/**
 * A follow sent and not settled, kept in the page's memory under its target,
 * with the item its address was recognised as when it was sent: its key and
 * its name for as long as it lives, whatever the Jira sites become.
 */
type FollowState = {
  readonly input: SubscribeInput
  readonly item: ForgeItemRef | undefined
} & (
  | { readonly status: "sending" }
  | {
      readonly status: "unconfirmed"
      readonly answer: { readonly subscription: { readonly id: string }; readonly cursor: number }
    }
  | { readonly status: "failed"; readonly failure: ActionFailure }
)

/**
 * A follow, named from what was sent: a decision by its choice, an item by
 * its kind, host and name, so that the same path at two hosts reads apart;
 * and its workstream when that is not the session's now.
 */
function pendingName(
  { input, item }: FollowState,
  name: (id: EntryId) => string | undefined,
  elsewhere: (workstreamId: WorkstreamId) => string | undefined
): string {
  const { target } = input
  const where = elsewhere(target.workstreamId)
  const suffix = where === undefined ? "" : ` in ${where}`
  if (target.type === "decision") return `“${name(target.decisionId) ?? "a decision"}”${suffix}`
  if (item === undefined) return `${target.url}${suffix}`
  return `the ${linkKindLabel(item.kind).toLowerCase()} ${new URL(item.url).host}/${itemAddressName(item)}${suffix}`
}

/** A name at the start of a sentence. */
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * One follow sent on the session's behalf and not settled, named by what was
 * sent: sending, answered and not shown by the feed yet, or failed, with
 * Retry of exactly what was sent when no reply came.
 */
function FollowAttempt({
  state,
  label,
  blocked,
  onRetry,
  onDismiss
}: {
  readonly state: FollowState
  readonly label: string
  readonly blocked: string | undefined
  readonly onRetry: () => void
  readonly onDismiss: () => void
}) {
  if (state.status === "sending")
    return (
      <li data-row className="text-muted-foreground">
        <span role="status">Following {label}…</span>
      </li>
    )
  if (state.status === "unconfirmed")
    return (
      <li data-row className="text-muted-foreground">
        <span role="status">
          {sentence(label)}: sent. The Workstream Coordinator's feed has not shown it yet.
        </span>
      </li>
    )
  const lost = state.failure.kind === "lost"
  return (
    <li data-row>
      <Alert variant="destructive">
        <AlertDescription className="flex flex-col items-start gap-1.5">
          <span>
            {sentence(label)}: {state.failure.message}
          </span>
          <span className="flex gap-2">
            {lost ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={blocked !== undefined}
                focusableWhenDisabled
                title={blocked}
                aria-label={`Retry following ${label}`}
                onClick={onRetry}
              >
                Retry
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label={`Dismiss the follow of ${label}`}
              onClick={onDismiss}
            >
              Dismiss
            </Button>
          </span>
        </AlertDescription>
      </Alert>
    </li>
  )
}

/** An undelivered event in a line: what it was about. */
function eventLabel(row: EventRow, name: (id: EntryId) => string | undefined): ReactNode {
  const { event } = row
  if (isForgeEvent(event)) return `${forgeEventTitle(event)} (${itemAddressName(event.item)})`
  if (event.type === "decision_disputed" || event.type === "decision_superseded")
    return `${event.type === "decision_disputed" ? "Dispute" : "Supersede"} of “${
      name(event.decisionId) ?? "a decision"
    }”`
  if (event.type === "decision_stale")
    return `The checker's finding that “${name(event.decisionId) ?? "a decision"}” is stale`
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
  const followButton = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  // Each follow under its own target, so that one never replaces another's
  // state or Retry; a retry sends what was submitted, under its key.
  const [follows, setFollows] = useDraft<Readonly<Record<string, FollowState>>>(
    `following:${sessionId}:follows`,
    {}
  )
  // A retry sends the input first sent, under the key and with the item it
  // was first sent with: never a second attempt for one follow.
  const runFollow = async (input: SubscribeInput, item: ForgeItemRef | undefined) => {
    const key = targetKey(input.target, item)
    const mine = (state: FollowState | undefined) =>
      state?.input.idempotencyKey === input.idempotencyKey
    const settle = (next: FollowState | undefined) =>
      setFollows((previous) => {
        if (!mine(previous[key])) return previous
        const { [key]: _settled, ...rest } = previous
        return next === undefined ? rest : { ...rest, [key]: next }
      })
    setFollows((previous) => ({ ...previous, [key]: { status: "sending", input, item } }))
    try {
      const { confirmation, ...answer } = await coordinator.subscribe(input)
      settle(
        confirmation === "confirmed" ? undefined : { status: "unconfirmed", input, item, answer }
      )
    } catch (error) {
      settle({ status: "failed", input, item, failure: actionFailure(error) })
    }
  }
  const forget = (key: string) =>
    setFollows((previous) => {
      const { [key]: _gone, ...rest } = previous
      return rest
    })
  const backToFollow = () => requestAnimationFrame(() => followButton.current?.focus())
  const { workstreams } = useWorkstreams()
  const workstreamTitle = (target: WorkstreamId) =>
    workstreams.find((workstream) => workstream.id === target)?.title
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
  // A follow answered and not shown in time settles once the feed shows it.
  const shown = Object.entries(follows).flatMap(([key, state]) =>
    state.status === "unconfirmed" &&
    (coordinator.subscriptions.get(state.answer.subscription.id as SubscriptionRow["id"])?.cursor ??
      0) >= state.answer.cursor
      ? [key]
      : []
  )
  useEffect(() => {
    if (shown.length === 0) return
    setFollows((previous) => {
      const next = { ...previous }
      for (const key of shown) if (next[key]?.status === "unconfirmed") delete next[key]
      return next
    })
  })
  // When a removed or dismissed row takes the keyboard with it, it lands on
  // the next row, else on Show or Follow…, else on the bar.
  const focus = useFocusFallback(
    root,
    () => root.current?.querySelector<HTMLElement>("[data-focus-home]") ?? followButton.current
  )
  const outstanding = Object.entries(follows)
  const addable = canFollow && workstreamId !== undefined
  // A bar left empty while it has the keyboard stays, holding it.
  if (
    !addable &&
    live.length === 0 &&
    undelivered.length === 0 &&
    outstanding.length === 0 &&
    !focus.holding
  )
    return null
  const count = live.length
  return (
    <div
      ref={root}
      role="group"
      aria-label="Following"
      tabIndex={-1}
      className="flex shrink-0 flex-col gap-1.5 border-b px-4 py-1.5 text-xs outline-none"
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Bell aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">Follows:</span>
        <span>{count === 0 ? "Nothing" : summary(live.map(({ target }) => target))}</span>
        <span className="ml-auto flex gap-1.5">
          {count === 0 ? null : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-focus-home
              aria-expanded={open}
              aria-controls={`${id}-list`}
              onClick={() => setOpen(!open)}
            >
              {open ? "Hide" : "Show"}
            </Button>
          )}
          {addable && !adding ? (
            <Button
              ref={followButton}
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
          data-rows="following"
          aria-label="What the session follows"
          className="flex max-h-40 flex-col gap-1 overflow-y-auto"
        >
          {live.map((row) => (
            <SubscriptionItem
              key={row.id}
              row={row}
              name={name}
              removing={removing.has(row.id)}
              elsewhere={
                workstreamId !== undefined &&
                row.target.type !== "unknown" &&
                row.target.workstreamId !== workstreamId
                  ? (workstreamTitle(row.target.workstreamId) ?? "another workstream")
                  : undefined
              }
              blocked={blocked}
            />
          ))}
        </ul>
      ) : null}
      {addable && adding ? (
        <FollowForm
          // Another workstream starts the form afresh: nothing chosen in one is sent to another.
          key={workstreamId}
          sessionId={sessionId}
          workstreamId={workstreamId}
          followed={live.map(({ target }) => target)}
          outstanding={new Set(outstanding.map(([key]) => key))}
          blocked={blocked}
          onSubmit={(input, item) => {
            setAdding(false)
            backToFollow()
            void runFollow(input, item)
          }}
          onCancel={() => {
            setAdding(false)
            backToFollow()
          }}
        />
      ) : null}
      {outstanding.length === 0 ? null : (
        <ul aria-label="Follows under way" data-rows="follows" className="flex flex-col gap-1">
          {outstanding.map(([key, state]) => (
            <FollowAttempt
              key={key}
              state={state}
              label={pendingName(state, name, (target) =>
                // Named only against a workstream the feed confirms it is in now.
                workstreamId === undefined || target === workstreamId
                  ? undefined
                  : (workstreamTitle(target) ?? "another workstream")
              )}
              blocked={blocked}
              onRetry={() => void runFollow(state.input, state.item)}
              onDismiss={() => forget(key)}
            />
          ))}
        </ul>
      )}
      {undelivered.length === 0 ? null : (
        <section aria-labelledby={`${id}-undelivered`} className="flex flex-col gap-1">
          <h2 id={`${id}-undelivered`} className="font-medium text-destructive">
            Not delivered
          </h2>
          <ul data-rows="undelivered" className="flex flex-col gap-1">
            {undelivered.map((row) => (
              <li key={row.id} data-row>
                <EventStatus
                  state={row}
                  label={eventLabel(row, name)}
                  unavailable={blocked}
                  recipient={false}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
