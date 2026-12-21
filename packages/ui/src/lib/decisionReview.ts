import {
  decisionFieldIssues,
  type EntryRow,
  type EventRow,
  type DecisionWriteState
} from "@kunkodo/client"
import type {
  DecisionEvent,
  DecisionReviewReason,
  Entry,
  EntryId,
  Subscription,
  EventDelivery
} from "@kunkodo/protocol"
import { sourceTrustRequired } from "@kunkodo/protocol"
import { isTagged } from "./errors.ts"
import { type ActionFailure, actionFailure } from "./workstreams.ts"

// What the engineer reads about reviewing and writing decisions: why a
// decision waits for them, where their review or decision stands, whether its
// agent is told, and what in a form cannot be saved, in their words.

const firstLine = (text: string, limit = 80) => {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

/** A decision named where another entry points at it: its choice's first line. */
export const decisionName = (entry: Entry | undefined): string =>
  entry?.body.type === "decision" ? firstLine(entry.body.choice) : "an earlier decision"

/** One open reason for review, in words, with the entry it comes from. */
export interface ReasonText {
  readonly text: string
  /** The check, or the approved decision superseded, the reason names. */
  readonly source?: { readonly id: EntryId; readonly name: string }
  /** A check's own words on the decision. */
  readonly detail?: string
}

/** Why a decision needs review, as the inbox and the workstream page say it (0010). */
export const reasonText = (
  reason: DecisionReviewReason,
  decisionId: EntryId,
  find: (id: EntryId) => Entry | undefined
): ReasonText => {
  switch (reason.type) {
    case "agent_flag":
      return { text: "The agent asked for review." }
    case "check": {
      const check = find(reason.checkId)
      const result =
        check?.body.type === "check"
          ? check.body.results.find((candidate) => candidate.decisionId === decisionId)
          : undefined
      return {
        text:
          result === undefined || result.result === "unsupported"
            ? "The checker could not corroborate it."
            : `The checker's result: ${result.result}.`,
        source: { id: reason.checkId, name: "the check" },
        ...(result === undefined ? {} : { detail: result.reason })
      }
    }
    case "agent_supersede":
      return {
        text: "An agent superseded a decision you had approved:",
        source: { id: reason.decisionId, name: decisionName(find(reason.decisionId)) }
      }
    case "unvouched_event":
      return {
        text: "It was written in a turn that held an event from someone the forge does not vouch for."
      }
    case "stale": {
      const check = find(reason.checkId)
      const verdict =
        check?.body.type === "check"
          ? check.body.stale?.find((candidate) => candidate.decisionId === decisionId)
          : undefined
      return {
        text: "The checker found that a later turn upended it.",
        source: { id: reason.checkId, name: "the check" },
        ...(verdict === undefined ? {} : { detail: verdict.reason })
      }
    }
  }
}

/** A check's result for one decision, in words; one this version does not know, by its name. */
export const checkResultLabel = (result: string): string =>
  result === "corroborated" ? "Corroborated" : result === "unsupported" ? "Unsupported" : result

/**
 * The engineer's latest review that targets the decision, of those the client
 * keeps: the one whose state the decision shows.
 */
export const latestReview = (
  writes: ReadonlyArray<DecisionWriteState>,
  decisionId: EntryId
): DecisionWriteState | undefined =>
  writes.findLast(
    ({ input: { entry } }) => entry.type === "review" && entry.targets.includes(decisionId)
  )

/** Whether a write is still under way: sent, and neither confirmed nor refused. */
export const isPending = (write: DecisionWriteState | undefined): boolean =>
  write?.status === "sending" || write?.status === "sent-but-unconfirmed"

/** Whether any review of the decision is under way, whichever came last. */
export const reviewPending = (
  writes: ReadonlyArray<DecisionWriteState>,
  decisionId: EntryId
): boolean =>
  writes.some(
    (write) =>
      isPending(write) &&
      write.input.entry.type === "review" &&
      write.input.entry.targets.includes(decisionId)
  )

export type DecisionEventRow = EventRow & { readonly event: DecisionEvent }

export const isDecisionEvent = (row: EventRow): row is DecisionEventRow =>
  row.event.type === "decision_disputed" || row.event.type === "decision_superseded"

export const isOutstanding = ({ delivery }: DecisionEventRow): boolean =>
  delivery.type === "pending" || delivery.type === "undelivered"

/**
 * What the decision shows of telling its agent: every event still
 * outstanding alongside each session's latest event.
 */
export const decisionEventsShown = (
  events: ReadonlyArray<DecisionEventRow>,
  decisionId: EntryId
): ReadonlyArray<DecisionEventRow> => {
  const mine = events
    .filter((row) => row.event.decisionId === decisionId)
    .toSorted((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  const latest = new Map(mine.map((row) => [row.sessionId, row]))
  return mine.filter((row) => isOutstanding(row) || latest.get(row.sessionId) === row)
}

export function tellAgentOffer(
  decisions: readonly EntryRow[],
  subscriptions: readonly Subscription[],
  through: number | undefined,
  sampledHead?: number
):
  | {
      readonly offered: boolean
      /** How many sessions are told: every one that follows a decision, whoever wrote it. */
      readonly sessions?: number
      readonly note?: string
    }
  | undefined {
  // A session's decision and its automatic subscription are consecutive
  // changes in one transaction. At the entry cursor itself, a head read made
  // after observing the entry distinguishes a missing row from its next change.
  if (
    decisions.some(
      ({ cursor, session }) =>
        through === undefined ||
        cursor > through ||
        (session !== undefined && cursor === through && sampledHead !== through)
    )
  )
    return undefined

  const told = new Set<string>()
  let closed = 0
  let checker = 0
  for (const decision of decisions) {
    const follows = subscriptions.filter(
      ({ subscriber, target }) =>
        subscriber.type === "session" &&
        target.type === "decision" &&
        target.decisionId === decision.id &&
        target.workstreamId === decision.workstreamId
    )
    const live = follows.filter(({ ended }) => ended === undefined)
    for (const { subscriber } of live)
      if (subscriber.type === "session") told.add(subscriber.sessionId)
    if (live.length > 0) continue
    else if (follows.some(({ ended }) => ended?.reason === "session_closed")) closed++
    else if (follows.some(({ ended }) => ended?.reason === "checker")) checker++
  }
  const notes = [
    closed === 0
      ? undefined
      : closed === 1 && decisions.length === 1
        ? "Its session is closed, so its agent cannot be told."
        : `Closed sessions have left ${closed} of these decisions without an agent to tell.`,
    checker === 0
      ? undefined
      : checker === 1 && decisions.length === 1
        ? "A checker wrote it, so no agent is told."
        : `A checker wrote ${checker} of these: no agent is told of those.`
  ].filter((note) => note !== undefined)
  return {
    offered: told.size > 0,
    ...(told.size > 0 ? { sessions: told.size } : {}),
    ...(notes.length === 0 ? {} : { note: notes.join(" ") })
  }
}

export const eventLine = (delivery: EventDelivery): string => {
  switch (delivery.type) {
    case "pending":
      return "Telling the agent…"
    case "delivered":
      return "The agent was told."
    case "undelivered":
      return delivery.reason === "session_closed"
        ? "The agent could not be told. Its session closed."
        : "The agent could not be told."
    case "dismissed":
      return "Delivery dismissed."
    case "unknown":
      return "Delivery status unavailable."
  }
}

/** Refusals that sending the same write again cannot change. */
const final = new Set([
  "ReviewConflict",
  "WorkstreamNotFound",
  "InvalidDecisionReference",
  "InvalidDecisionSourceTrust",
  "IdempotencyKeyReused",
  "SessionNotAttached"
])

/**
 * How a failed write is told, and whether Retry is offered: a store that
 * could not answer, a write never sent, may go through again; a definite
 * refusal of what it says would not.
 */
export const writeFailure = (cause: unknown): ActionFailure & { readonly retry: boolean } => {
  const failure = actionFailure(cause)
  const inner = isTagged(cause) ? cause["cause"] : undefined
  const refused = failure.kind === "rejected" && isTagged(inner) && final.has(inner._tag)
  return { ...failure, retry: !refused }
}

/** Whether a write failed before it was sent because a field cannot be saved. */
export const isInvalid = (cause: unknown): boolean =>
  isTagged(cause) && cause._tag === "WorkstreamActionFailed" && cause["outcome"] === "invalid"

/** A field of the decision or review forms that cannot be saved, and why, in words. */
export interface FieldProblem {
  /** The form's field: a top-level field, or `links` with the row's index. */
  readonly field: string
  readonly index?: number
  readonly message: string
}

/** What the decision form held when it was sent, to word its problems. */
export interface DecisionFields {
  readonly choice: string
  readonly rationale: string
  readonly sourceTrust: string
  /** For each link sent, the row of the form it came from. */
  readonly linkRows?: ReadonlyArray<number>
}

const unstorable = "is too long, or has a character that cannot be stored"

const fieldMessage = (
  field: string,
  rest: ReadonlyArray<PropertyKey>,
  fields: Partial<DecisionFields>
): Omit<FieldProblem, "field"> => {
  switch (field) {
    case "choice":
      return {
        message:
          fields.choice?.trim() === ""
            ? "Write the choice: what was decided."
            : `The choice ${unstorable}.`
      }
    case "rationale":
      return {
        message:
          fields.rationale?.trim() === ""
            ? "Write the rationale: why it was decided."
            : `The rationale ${unstorable}.`
      }
    case "optionsRejected":
      return { message: `The options rejected ${unstorable}.` }
    case "authority":
      return { message: "Choose the authority the decision was made on." }
    case "sourceTrust":
      return {
        message:
          fields.sourceTrust?.trim() === ""
            ? sourceTrustRequired
            : (fields.sourceTrust?.length ?? 0) > 200
              ? "Say how far the source is trusted in at most 200 characters."
              : "The source trust has a character that cannot be stored."
      }
    case "supersedes":
      return { message: "A decision can supersede at most 100 decisions, each once." }
    case "links": {
      const sent = rest[0]
      if (typeof sent !== "number") return { message: "A decision can have at most 100 links." }
      const row = fields.linkRows?.[sent] ?? sent
      const part = rest[1]
      return {
        index: row,
        message:
          part === "label"
            ? `Link ${row + 1}: the label ${unstorable}.`
            : part === "target"
              ? `Link ${row + 1}: the address or path ${unstorable}.`
              : `Link ${row + 1}: the address does not fit the kind chosen. A web page, pull request, issue or commit needs an http or https address; a workstream or an entry, its id.`
      }
    }
    case "text":
      return { message: `The comment ${unstorable}.` }
    case "targets":
      return { message: "Choose between 1 and 100 decisions, each once." }
    default:
      return { message: "Something in the form cannot be saved as it is." }
  }
}

/**
 * The fields a write refused before sending cannot save, one problem per
 * field and row, worded from the field and what the form held: never the
 * schema's own message (0016's field paths).
 */
export const fieldProblems = (
  cause: unknown,
  fields: Partial<DecisionFields> = {}
): ReadonlyArray<FieldProblem> => {
  const inner = isTagged(cause) ? cause["cause"] : cause
  const problems = new Map<string, FieldProblem>()
  for (const { path } of decisionFieldIssues(inner)) {
    const [head, ...rest] = path
    const field = typeof head === "string" ? head : "form"
    const problem = { field, ...fieldMessage(field, rest, fields) }
    const key = `${field}:${problem.index ?? ""}`
    if (!problems.has(key)) problems.set(key, problem)
  }
  return [...problems.values()]
}
