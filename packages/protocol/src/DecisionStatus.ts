import { Schema } from "effect"
import type { EntryId } from "./Ids.ts"
import type { Entry } from "./Workstream.ts"

/** A decision's status. Derived from the log, never written down. */
export const DecisionStatus = Schema.Literals(["declared", "approved", "disputed", "superseded"])
export type DecisionStatus = typeof DecisionStatus.Type

export interface DecisionState {
  readonly status: DecisionStatus
  /** The decisions that list it in `supersedes`, in log order. */
  readonly supersededBy: ReadonlyArray<EntryId>
  /** The reviews by a person that target it, in log order. */
  readonly reviewedBy: ReadonlyArray<EntryId>
  /** Whether its `needsReview` flag is still open: set, and no person has acted. */
  readonly needsReview: boolean
}

interface Draft {
  status: DecisionStatus
  supersededBy: Array<EntryId>
  reviewedBy: Array<EntryId>
  needsReview: boolean
}

/**
 * The state of every decision among the entries, which must be in log order:
 * the order of the Coordinator's change log, which `ListEntries` keeps
 * (workstream-coordinator-core 0011). The server, the agents' tools and the
 * UI all use this one function.
 *
 * - A decision written by a person is born `approved`: they are the one who
 *   approves. One written by an agent is born `declared`.
 * - A review written by a person sets the status of each decision it targets:
 *   `approve` to `approved`, `dispute` to `disputed`. The latest review in the
 *   log wins, whatever came before it. A verdict this build does not know
 *   leaves the status as it is.
 * - A decision listed in a later decision's `supersedes` is `superseded`, for
 *   good: no review changes that.
 * - `needsReview` stays open while the flag is set and no person has acted on
 *   the decision: written it, reviewed it, or superseded it.
 *
 * Reviews by anyone but a person count for nothing: an agent never approves
 * (0003). References to entries that are not decisions earlier in the log,
 * and entries of a kind this build does not know, are skipped.
 */
export const deriveDecisionStates = (
  entries: Iterable<Entry>
): ReadonlyMap<EntryId, DecisionState> => {
  const states = new Map<EntryId, Draft>()
  for (const { id, author, body } of entries) {
    const byPerson = author.type === "person"
    switch (body.type) {
      case "decision": {
        for (const target of body.supersedes) {
          const state = states.get(target)
          if (state === undefined) continue
          state.status = "superseded"
          state.supersededBy.push(id)
          if (byPerson) state.needsReview = false
        }
        states.set(id, {
          status: byPerson ? "approved" : "declared",
          supersededBy: [],
          reviewedBy: [],
          needsReview: body.needsReview && !byPerson
        })
        break
      }
      case "review": {
        if (!byPerson) break
        for (const target of body.targets) {
          const state = states.get(target)
          if (state === undefined) continue
          state.reviewedBy.push(id)
          state.needsReview = false
          if (state.status === "superseded") continue
          if (body.verdict === "approve") state.status = "approved"
          else if (body.verdict === "dispute") state.status = "disputed"
        }
        break
      }
    }
  }
  return states
}
