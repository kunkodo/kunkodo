import {
  isDecisionEvent,
  type DecisionEventRow,
  type StaleEventRow,
  type DecisionWriteState,
  type EntryRow,
  type EventRow
} from "@kunkodo/client"
import type { EntryId, WorkstreamId } from "@kunkodo/protocol"
import { useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "@tanstack/react-db"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useStore } from "../AppContext.tsx"
import { useDraft } from "../AppMemory.tsx"
import {
  type FieldProblem,
  fieldProblems,
  isInvalid,
  tellAgentOffer
} from "../lib/decisionReview.ts"
import { onReconnect } from "./useRefetchOnReconnect.ts"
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

/** Each checker's `decision_stale` event with its committed delivery, apart from the engineer's. */
export const useStaleEvents = (): ReadonlyArray<StaleEventRow> => {
  const { events } = useCoordinator()
  const { data } = useLiveQuery(() => events)
  return useMemo(
    () =>
      ((data ?? []) as readonly EventRow[]).filter(
        (row): row is StaleEventRow => row.event.type === "decision_stale"
      ),
    [data]
  )
}

export const subscriptionsCatchingUp =
  "Waiting for the Workstream Coordinator's subscriptions to catch up."

export const subscriptionsUnchecked =
  "Could not check the Workstream Coordinator's log for the decision's subscription. Trying again."

/** How long one read of the log's head may take before it is asked again. */
const headDeadline = 10_000

/**
 * What "Tell the agent" offers for these decisions, once the subscription
 * feed can say (0014), and why the form waits until then. A session's
 * decision at the tip of the feed needs a read of the log's head: that read
 * has a deadline, is asked again while it fails, and again when the
 * Coordinator's connection comes back, so a failed read never leaves the
 * form waiting until it is opened anew.
 */
export function useTellAgentOffer(decisions: readonly EntryRow[]): {
  readonly offer: ReturnType<typeof tellAgentOffer>
  readonly waiting: string | undefined
} {
  const { subscriptions, subscriptionState, readChangeHead, connection } = useCoordinator()
  const { status, position } = useStore(subscriptionState)
  const through = status === "live" ? (position?.last.cursor ?? 0) : undefined
  const atTip = decisions.find(({ cursor, session }) => session !== undefined && cursor === through)
  const queryClient = useQueryClient()
  const queryKey = useMemo(
    () => ["decision-subscription-head", atTip?.id, atTip?.cursor] as const,
    [atTip?.id, atTip?.cursor]
  )
  const head = useQuery({
    queryKey,
    enabled: atTip !== undefined,
    queryFn: ({ signal }) =>
      readChangeHead(
        atTip?.cursor ?? 0,
        AbortSignal.any([signal, AbortSignal.timeout(headDeadline)])
      ),
    // Undecided until it answers: keep asking, backing off to 10 seconds.
    retry: true,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000)
  })
  // Back from an outage, the read starts over at once: its failures and the
  // wait before its next try are dropped.
  const waitingForHead = atTip !== undefined
  useEffect(() => {
    if (!waitingForHead) return
    return onReconnect(connection, () => void queryClient.resetQueries({ queryKey, exact: true }))
  }, [waitingForHead, connection, queryClient, queryKey])
  const offer = tellAgentOffer(
    decisions,
    [...subscriptions.base.values()].filter((row) => row.cursor <= (through ?? 0)),
    through,
    head.data
  )
  return {
    offer,
    waiting:
      offer !== undefined
        ? undefined
        : atTip !== undefined && (head.failureCount > 0 || head.isError)
          ? subscriptionsUnchecked
          : subscriptionsCatchingUp
  }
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
