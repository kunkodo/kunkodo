import type { WorkstreamRow } from "@kunkodo/client"
import { sourceTrustRequired } from "@kunkodo/protocol"
import type {
  DecisionStatus,
  Entry,
  SessionWorkstreamStart,
  WorkstreamStage
} from "@kunkodo/protocol"
import { isTagged } from "./errors.ts"

/** The stages the sidebar groups by, in its order; a stage from a later Coordinator goes last. */
export const stages = ["active", "backlog", "done"] as const

export const stageLabel = (stage: WorkstreamStage): string => {
  switch (stage) {
    case "active":
      return "Active"
    case "backlog":
      return "Backlog"
    case "done":
      return "Done"
    default:
      return stage.charAt(0).toUpperCase() + stage.slice(1)
  }
}

export interface StageGroup<Row> {
  readonly stage: WorkstreamStage
  readonly workstreams: ReadonlyArray<Row>
}

/**
 * Workstreams by stage: active, backlog and done, then any stage a later
 * Coordinator adds; in each, the one changed last first. Every known stage has
 * its group, empty or not.
 */
export const groupWorkstreams = <Row extends Pick<WorkstreamRow, "stage" | "updatedAt" | "id">>(
  rows: Iterable<Row>
): ReadonlyArray<StageGroup<Row>> => {
  const byStage = new Map<string, Row[]>(stages.map((stage) => [stage, []]))
  for (const row of rows) {
    const group = byStage.get(row.stage)
    if (group === undefined) byStage.set(row.stage, [row])
    else group.push(row)
  }
  return [...byStage].map(([stage, workstreams]) => ({
    stage,
    workstreams: workstreams.toSorted(
      (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
    )
  }))
}

export const statusLabel: Record<DecisionStatus, string> = {
  declared: "Declared",
  approved: "Approved",
  disputed: "Disputed",
  superseded: "Superseded",
  stale: "Stale"
}

export const entryKindLabel = (body: Entry["body"]): string => {
  switch (body.type) {
    case "note":
      return "Note"
    case "report":
      return "Report"
    case "decision":
      return "Decision"
    case "review":
      return body.verdict === "approve"
        ? "Approval"
        : body.verdict === "dispute"
          ? "Dispute"
          : "Review"
    case "check":
      return "Check"
    case "evidence":
      return "Evidence"
    case "pointer":
    case "workflow_pointer":
      return "Outside action"
    default:
      return "Entry"
  }
}

export const authorityLabel = (authority: string): string => {
  switch (authority) {
    case "instructed":
      return "Instructed"
    case "externally-informed":
      return "Externally informed"
    case "own-call":
      return "Own call"
    default:
      return authority
  }
}

/** What an action that never reached the Coordinator says: nothing was sent. */
export const coordinatorUnavailable = "The Workstream Coordinator is unavailable. Nothing was sent."

/** The outcome of a failed workstream action, as the UI treats it. */
export type ActionFailure =
  /** The Coordinator refused it: nothing changed. */
  | { readonly kind: "rejected"; readonly message: string }
  /** It was sent, and no answer came: it may have been saved. Retry with the same key. */
  | { readonly kind: "lost"; readonly message: string }
  /** It was never sent. */
  | { readonly kind: "unsent"; readonly message: string }

const rejection = (cause: unknown): string => {
  if (!isTagged(cause)) return "The Workstream Coordinator refused it."
  switch (cause._tag) {
    case "WorkstreamNotFound":
      return "The Workstream Coordinator refused it: the workstream no longer exists."
    case "InvalidDecisionReference":
      return "The Workstream Coordinator refused it: the decision is not in this workstream."
    case "InvalidDecisionSourceTrust":
      return typeof cause["message"] === "string" ? cause["message"] : sourceTrustRequired
    case "SessionNotAttached":
      return "The Workstream Coordinator refused it: the session is in no workstream."
    case "ReviewConflict":
      return "Not saved: some of these decisions were reviewed since you opened them, by a teammate or in another window. Dismiss this one and review them anew."
    case "IdempotencyKeyReused":
      return "The Workstream Coordinator refused it: its key was used for another change."
    case "StoreError":
      return "The Workstream Coordinator could not read or write its data."
    case "SessionClosed":
      return "The Workstream Coordinator refused it: the session is closed."
    case "CheckerSubscriptionForbidden":
      return "The Workstream Coordinator refused it: a checker session follows nothing."
    case "NotSessionWorkstream":
      return "The Workstream Coordinator refused it: the session is no longer in that workstream."
    case "SubscriptionNotFound":
      return "The Workstream Coordinator refused it: it has no such subscription."
    case "EventNotFound":
      return "The Workstream Coordinator refused it: it has no such event."
    case "EventDeliveryConflict":
      return "The Workstream Coordinator refused it: the event is no longer undelivered."
    default:
      return "The Workstream Coordinator refused it."
  }
}

/**
 * Sorts a failure of the workstream client's actions (`WorkstreamActionFailed`,
 * decision 0022): a definite rejection, a reply that was lost, or nothing sent.
 */
export const actionFailure = (error: unknown): ActionFailure => {
  if (isTagged(error) && error._tag === "WorkstreamActionFailed") {
    const cause = error["cause"]
    if (error["outcome"] === "invalid")
      return {
        kind: "unsent",
        message: `Not sent: invalid input.${cause instanceof Error ? ` ${cause.message}` : ""}`
      }
    return error["outcome"] === "rejected"
      ? { kind: "rejected", message: rejection(cause) }
      : {
          kind: "lost",
          message:
            "No reply came from the Workstream Coordinator, so it is not known whether it was saved."
        }
  }
  return { kind: "unsent", message: coordinatorUnavailable }
}

/**
 * Why a session could not be put in its workstream as it started, from
 * `CreateSession`'s reply; `undefined` where it says nothing to add.
 */
export const startFailure = (start: SessionWorkstreamStart | undefined): string | undefined => {
  if (start?.type !== "failed") return undefined
  switch (start.reason) {
    case "token":
    case "challenge":
    case "listener":
      return "The Agent Manager could not reach the Workstream Coordinator."
    case "workstream_not_found":
      return "The workstream chosen no longer exists."
    case "coordinator_rejected":
      return "The Workstream Coordinator refused it."
    default:
      return undefined
  }
}
