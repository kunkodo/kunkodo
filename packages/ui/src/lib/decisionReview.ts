import {
  decisionEventIneligibility,
  decisionFieldIssues,
  type DecisionEventState,
  type DecisionInboxItem,
  type DecisionWriteState,
  type EntryRow
} from "@kunkodo/client"
import type {
  DecisionReviewReason,
  Entry,
  EntryId,
  Session,
  SessionSummary
} from "@kunkodo/protocol"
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

/**
 * Why Retry of a review must wait or not be sent: another review of one of its
 * decisions is under way, or the engineer reviewed one since. Sending it again
 * would put the older verdict over the newer one; the engineer can dismiss it
 * and review the remaining decisions anew. `undefined` when Retry is safe.
 */
export const retryBlock = (
  writes: ReadonlyArray<DecisionWriteState>,
  write: DecisionWriteState
): string | undefined => {
  const { entry } = write.input
  if (entry.type !== "review") return undefined
  const at = writes.findIndex(({ input }) => input.idempotencyKey === write.input.idempotencyKey)
  const shared = (other: DecisionWriteState) =>
    other.input.entry.type === "review" &&
    other.input.entry.targets.some((id) => entry.targets.includes(id))
  const others = writes.filter(({ input }) => input.idempotencyKey !== write.input.idempotencyKey)
  if (others.some((other) => isPending(other) && shared(other)))
    return "Another review of these decisions is under way. Retry waits for its answer."
  if (writes.slice(at + 1).some(shared))
    return "You have reviewed some of these decisions since, so Retry would undo that. Dismiss this one and review the others anew."
  return undefined
}

/** An event still to be delivered, or whose delivery is not known: the engineer can act on it. */
export const isOutstanding = (state: DecisionEventState): boolean =>
  state.status === "sending" || state.status === "sent-but-unconfirmed" || state.status === "failed"

/**
 * What the decision shows of telling its agent: every event still
 * outstanding, then the latest settled one, whichever write it came from.
 */
export const decisionEventsShown = (
  events: ReadonlyArray<DecisionEventState>,
  decisionId: EntryId
): ReadonlyArray<DecisionEventState> => {
  const mine = events.filter((state) => state.event.decisionId === decisionId)
  const settled = mine.findLast((state) => !isOutstanding(state))
  const outstanding = mine.filter(isOutstanding)
  const latest = mine.at(-1)
  // A settled event older than an outstanding one says nothing new.
  return settled !== undefined && latest === settled ? [...outstanding, settled] : outstanding
}

/** The events the client keeps for one write, and one decision of it when given. */
export const eventsOf = (
  events: ReadonlyArray<DecisionEventState>,
  writeKey: string,
  decisionId?: EntryId
): ReadonlyArray<DecisionEventState> =>
  events.filter(
    (event) =>
      event.writeKey === writeKey &&
      (decisionId === undefined || event.event.decisionId === decisionId)
  )

/** Why the agent cannot be told, as the form knows it, or `undefined` when it can. */
export type TellAgentBlock = ReturnType<typeof decisionEventIneligibility>

/** Why the agent of each decision cannot be told, from its entry and its session in the list. */
export const tellAgentBlocks = (
  decisions: ReadonlyArray<Entry>,
  sessions: ReadonlyArray<Pick<SessionSummary, "id" | "checker" | "closedAt">>
): ReadonlyArray<TellAgentBlock> =>
  decisions.map((decision) =>
    decisionEventIneligibility(
      decision,
      sessions.find((session) => session.id === decision.session?.id) as
        | Pick<Session, "checker" | "closedAt">
        | undefined
    )
  )

/**
 * What the "Tell the agent" control offers for a set of decisions: the box,
 * where at least one agent can be told, and a line on those that cannot.
 * Never offered where no decision has a session: a person wrote them.
 */
export const tellAgentOffer = (
  blocks: ReadonlyArray<TellAgentBlock>
): { readonly offered: boolean; readonly note?: string } => {
  const told = blocks.filter((block) => block === undefined).length
  const closed = blocks.filter((block) => block === "session-closed").length
  const checker = blocks.filter((block) => block === "checker-session").length
  const notes = [
    closed === 0
      ? undefined
      : closed === 1 && blocks.length === 1
        ? "Its session is closed, so its agent cannot be told."
        : `${closed} of these sessions are closed: their agents cannot be told.`,
    checker === 0
      ? undefined
      : checker === 1 && blocks.length === 1
        ? "A checker wrote it, so no agent is told."
        : `A checker wrote ${checker} of these: no agent is told of those.`
  ].filter((note) => note !== undefined)
  return { offered: told > 0, ...(notes.length === 0 ? {} : { note: notes.join(" ") }) }
}

/** What became of telling the agent, in a line, or `undefined` while there is nothing to say. */
export const eventLine = (state: DecisionEventState): string => {
  switch (state.status) {
    case "sending":
      return "Telling the agent…"
    case "confirmed":
      return "The agent was told."
    case "sent-but-unconfirmed":
      return "Sent to the agent. The Agent Manager has not confirmed it."
    case "failed":
      return "The agent could not be told."
    case "skipped":
      switch (state.reason) {
        case "session-closed":
          return "The agent was not told: its session is closed."
        case "checker-session":
          return "No agent was told: a checker wrote it."
        case "no-session":
          return "No agent was told: it was written outside a session."
        case "session-not-found":
          return "The agent was not told: its session is not on this machine."
        case "decision-unavailable":
          return "The agent was not told: the decision is not in this log."
        case "manager-unavailable":
          return "The agent was not told: the Agent Manager was unavailable."
      }
  }
}

/** Refusals that sending the same write again cannot change. */
const final = new Set([
  "WorkstreamNotFound",
  "InvalidDecisionReference",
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
          (fields.sourceTrust?.length ?? 0) > 200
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

/**
 * A key for an inbox item that outlives its grouping: the session's interval
 * since its previous report. Decisions waiting for a report and the report
 * that then arrives share it, so a comment and "Tell the agent" begun before
 * the report stay with them; the session's next decisions get a new one.
 */
export const inboxItemKey = (
  item: Pick<DecisionInboxItem, "sessionId" | "workstreamId" | "decisions">,
  entries: Iterable<EntryRow>
): string => {
  const first = item.decisions[0]?.entry.cursor ?? Infinity
  let previous: EntryRow | undefined
  for (const entry of entries)
    if (
      entry.body.type === "report" &&
      entry.workstreamId === item.workstreamId &&
      entry.session?.id === item.sessionId &&
      entry.cursor < first &&
      (previous === undefined || entry.cursor > previous.cursor)
    )
      previous = entry
  return `${item.workstreamId}:${item.sessionId}:after:${previous?.id ?? "start"}`
}
