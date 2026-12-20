import type { DecisionWriteState, EntryRow, EventRow } from "@kunkodo/client"
import type { EntryId, WorkstreamId } from "@kunkodo/protocol"
import { useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "@tanstack/react-db"
import { useQuery } from "@tanstack/react-query"
import { useStore } from "../AppContext.tsx"
import { useDraft } from "../AppMemory.tsx"
import {
  type DecisionEventRow,
  type FieldProblem,
  fieldProblems,
  isDecisionEvent,
  isInvalid,
  tellAgentOffer
} from "../lib/decisionReview.ts"
import { useCoordinator } from "./useWorkstreams.ts"

/** The engineer's reviews and decisions the client keeps, with how each went (0016). */
export const useDecisionWrites = (): ReadonlyArray<DecisionWriteState> =>
  useStore(useCoordinator().decisionWrites)

/** Each dispute or supersede event with its committed delivery. */
export const useDecisionEvents = (): ReadonlyArray<DecisionEventRow> => {
  const { events } = useCoordinator()
  const { data } = useLiveQuery(() => events)
  return useMemo(() => ((data ?? []) as readonly EventRow[]).filter(isDecisionEvent), [data])
}

export const subscriptionsCatchingUp =
  "Waiting for the Workstream Coordinator's subscriptions to catch up."

export function useTellAgentOffer(decisions: readonly EntryRow[]) {
  const { subscriptions, subscriptionState, readChangeHead } = useCoordinator()
  const { status, position } = useStore(subscriptionState)
  const through = status === "live" ? (position?.last.cursor ?? 0) : undefined
  const atTip = decisions.find(({ cursor, session }) => session !== undefined && cursor === through)
  const head = useQuery({
    queryKey: ["decision-subscription-head", atTip?.id, atTip?.cursor],
    enabled: atTip !== undefined,
    queryFn: ({ signal }) => readChangeHead(atTip?.cursor ?? 0, signal)
  })
  return tellAgentOffer(
    decisions,
    [...subscriptions.base.values()].filter((row) => row.cursor <= (through ?? 0)),
    through,
    head.data
  )
}

export interface ReviewSubmission {
  readonly workstreamId: WorkstreamId
  readonly verdict: "approve" | "dispute"
  readonly targets: ReadonlyArray<EntryId>
  /** Whether the agents of disputed decisions are told; `false` where none can be. */
  readonly tellAgent: boolean
}

/**
 * A review form's draft, kept in the page's memory under `draftKey`: its
 * comment, its "Tell the agent" choice (on until the engineer unticks it),
 * and what was last sent. The comment empties once that review is confirmed,
 * and only if it still holds what was sent: words typed since stay. A field
 * that cannot be saved stops the review before it is sent, and says why.
 */
export const useReviewDraft = (draftKey: string) => {
  const coordinator = useCoordinator()
  const writes = useDecisionWrites()
  const [comment, setComment] = useDraft(`review:${draftKey}:comment`, "")
  const [tell, setTell] = useDraft(`review:${draftKey}:tell`, true)
  const [submitted, setSubmitted] = useDraft<
    { readonly key: string; readonly text: string } | undefined
  >(`review:${draftKey}:submitted`, undefined)
  const [problems, setProblems] = useState<ReadonlyArray<FieldProblem>>([])
  const confirmed =
    submitted !== undefined &&
    writes.some(
      ({ input, status }) => input.idempotencyKey === submitted.key && status === "confirmed"
    )
  useEffect(() => {
    if (!confirmed || submitted === undefined) return
    setComment((current) => (current === submitted.text ? "" : current))
    setSubmitted(undefined)
  }, [confirmed, submitted, setComment, setSubmitted])
  /**
   * Sends the review under a key of its own. Resolves to `false` when a field
   * stopped it before sending: the client's failed write is dismissed, since
   * nothing was sent, and the problems say why.
   */
  const submit = async ({ workstreamId, verdict, targets, tellAgent }: ReviewSubmission) => {
    const key = crypto.randomUUID()
    const text = comment
    setProblems([])
    setSubmitted({ key, text })
    try {
      await coordinator.reviewDecisions({
        workstreamId,
        idempotencyKey: key,
        verdict,
        targets: targets as [EntryId, ...EntryId[]],
        text: text.trim(),
        tellAgent: verdict === "dispute" && tellAgent
      })
    } catch (cause) {
      if (!isInvalid(cause)) return true
      setProblems(fieldProblems(cause))
      coordinator.dismissDecisionWrite(key)
      setSubmitted(undefined)
      return false
    }
    return true
  }
  return { comment, setComment, tell, setTell, problems, submit }
}
