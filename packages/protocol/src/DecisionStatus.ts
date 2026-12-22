import { Schema } from "effect"
import { EntryId } from "./Ids.ts"
import type { Entry } from "./Workstream.ts"

/**
 * A decision's status. Derived from the log, never written down. `stale` is
 * an approved decision that a later turn upended, as the checker judged
 * (evidence-pointers-jira 0003).
 */
export const DecisionStatus = Schema.Literals([
  "declared",
  "approved",
  "disputed",
  "superseded",
  "stale"
])
export type DecisionStatus = typeof DecisionStatus.Type

/** An open request for review, with the source entry where applicable. */
export const DecisionReviewReason = Schema.Union([
  Schema.Struct({ type: Schema.Literal("agent_flag") }),
  Schema.Struct({ type: Schema.Literal("check"), checkId: EntryId }),
  Schema.Struct({ type: Schema.Literal("agent_supersede"), decisionId: EntryId }),
  // Written in a turn whose prompt held an event from an unvouched author
  // (events-integrations 0005).
  Schema.Struct({ type: Schema.Literal("unvouched_event") }),
  // A check's verdict that a later turn upended the approved decision
  // (evidence-pointers-jira 0003).
  Schema.Struct({ type: Schema.Literal("stale"), checkId: EntryId })
])
export type DecisionReviewReason = typeof DecisionReviewReason.Type

export interface DecisionState {
  readonly status: DecisionStatus
  /** The decisions that list it in `supersedes`, in log order. */
  readonly supersededBy: ReadonlyArray<EntryId>
  /** The reviews by a person that target it, in log order. */
  readonly reviewedBy: ReadonlyArray<EntryId>
  /** Whether the decision has open reasons for review. */
  readonly needsReview: boolean
  /** The reasons raised since the last action by a person. */
  readonly reviewReasons: ReadonlyArray<DecisionReviewReason>
}

interface Draft extends DecisionState {
  status: DecisionStatus
  supersededBy: Array<EntryId>
  reviewedBy: Array<EntryId>
  reviewReasons: Array<DecisionReviewReason>
}

/**
 * The state of every decision among the entries, which must be in log order:
 * the order of the Coordinator's change log, which `ListEntries` keeps
 * (workstream-coordinator-core 0011). The agents' tools and the UI use this
 * function.
 *
 * - A decision written by a person is born `approved`: they are the one who
 *   approves. One written by an agent is born `declared`.
 * - A review written by a person sets the status of each decision it targets:
 *   `approve` to `approved`, `dispute` to `disputed`. The latest review in the
 *   log wins, whatever came before it. A verdict this build does not know
 *   leaves the status as it is. Any verdict by a person clears open review
 *   reasons.
 * - A decision listed in a later decision's `supersedes` is `superseded`, for
 *   good: no review changes that.
 * - A decision by anyone but a person needs review if it flags itself,
 *   supersedes a decision that is approved at that point in the log, or was
 *   written in a turn that held an unvouched author's event (its session's
 *   `unvouchedEvent`, which the Agent Manager stamps). A
 *   check's result short of `corroborated`, `unsupported` or one this build
 *   does not know, adds a reason to the decision it names, even after an
 *   earlier review; `corroborated` leaves open reasons in place.
 * - A check's `upended` verdict on a decision that is `approved` at that
 *   point in the log makes it `stale` and adds a `stale` reason: the turn
 *   the check covers upended it after its latest approval. On a decision in
 *   any other status it does nothing: superseded and disputed take
 *   precedence, and a declared one waits for review already. A verdict of
 *   `holds`, or one this build does not know, changes nothing. A person's
 *   approve makes it `approved` again, and their dispute or supersede
 *   replaces it, each clearing the reason. An agent superseding it also
 *   clears the stale reason and opens review on the replacement.
 * - Other reasons stay open until a person acts on the decision: writing it
 *   starts it with no reasons, and reviewing or superseding it clears every
 *   reason raised so far.
 *
 * Reviews by anyone but a person count for nothing: an agent never approves
 * (0003). References to entries that are not decisions earlier in the log,
 * and entries of a kind this build does not know, are skipped.
 */
export const deriveDecisionStates = (
  entries: Iterable<Entry>
): ReadonlyMap<EntryId, DecisionState> => {
  const states = new Map<EntryId, Draft>()
  for (const { id, author, session, body } of entries) {
    const byPerson = author.type === "person"
    switch (body.type) {
      case "decision": {
        const reviewReasons: Array<DecisionReviewReason> = []
        if (body.needsReview && !byPerson) reviewReasons.push({ type: "agent_flag" })
        if (session?.unvouchedEvent === true && !byPerson) {
          reviewReasons.push({ type: "unvouched_event" })
        }
        for (const target of body.supersedes) {
          const state = states.get(target)
          if (state === undefined) continue
          if (!byPerson && (state.status === "approved" || state.status === "stale")) {
            reviewReasons.push({ type: "agent_supersede", decisionId: target })
          }
          state.status = "superseded"
          state.supersededBy.push(id)
          if (byPerson) state.reviewReasons.length = 0
          else {
            const stale = state.reviewReasons.findIndex((reason) => reason.type === "stale")
            if (stale !== -1) state.reviewReasons.splice(stale, 1)
          }
        }
        states.set(id, {
          status: byPerson ? "approved" : "declared",
          supersededBy: [],
          reviewedBy: [],
          reviewReasons,
          get needsReview() {
            return reviewReasons.length > 0
          }
        })
        break
      }
      case "review": {
        if (!byPerson) break
        for (const target of body.targets) {
          const state = states.get(target)
          if (state === undefined) continue
          state.reviewedBy.push(id)
          state.reviewReasons.length = 0
          if (state.status === "superseded") continue
          if (body.verdict === "approve") state.status = "approved"
          else if (body.verdict === "dispute") state.status = "disputed"
        }
        break
      }
      case "check": {
        if (author.type !== "agent") break
        for (const { decisionId, result } of body.results) {
          if (result !== "corroborated") {
            states.get(decisionId)?.reviewReasons.push({ type: "check", checkId: id })
          }
        }
        for (const { decisionId, verdict } of body.stale ?? []) {
          const state = states.get(decisionId)
          if (verdict !== "upended" || state?.status !== "approved") continue
          state.status = "stale"
          state.reviewReasons.push({ type: "stale", checkId: id })
        }
        break
      }
    }
  }
  return states
}
