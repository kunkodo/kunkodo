import type { DecisionEventState, DecisionWriteState } from "@kunkodo/client"
import type { EntryId, WorkstreamId } from "@kunkodo/protocol"
import { useEffect, useState } from "react"
import { useStore } from "../AppContext.tsx"
import { useDraft } from "../AppMemory.tsx"
import { type FieldProblem, fieldProblems, isInvalid } from "../lib/decisionReview.ts"
import { useCoordinator } from "./useWorkstreams.ts"

/** The engineer's reviews and decisions the client keeps, with how each went (0016). */
export const useDecisionWrites = (): ReadonlyArray<DecisionWriteState> =>
  useStore(useCoordinator().decisionWrites)

/** Each agent told of a dispute or supersede, with how it went (0018). */
export const useDecisionEvents = (): ReadonlyArray<DecisionEventState> =>
  useStore(useCoordinator().decisionEvents)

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
        tellAgent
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
