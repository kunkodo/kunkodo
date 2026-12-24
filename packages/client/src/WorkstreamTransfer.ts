import type {
  WorkstreamId,
  WorkstreamImportReceipt,
  TransferPosition,
  TransferHeader,
  SubscriptionTarget
} from "@kunkodo/protocol"
import { Effect } from "effect"
import type { CoordinatorClient } from "./CoordinatorClient.ts"

type Source = Pick<typeof CoordinatorClient.Service, "ExportWorkstream">
type Destination = Pick<
  typeof CoordinatorClient.Service,
  "ImportWorkstreamPage" | "FinishWorkstreamImport" | "CancelWorkstreamImport"
>

export interface WorkstreamImportResult extends WorkstreamImportReceipt {
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string
    readonly follows: ReadonlyArray<SubscriptionTarget>
    readonly events: number
  }>
  readonly workflows: ReadonlyArray<{
    readonly sessionId: string
    readonly name: string
    readonly version: number
    readonly enablements: number
  }>
}

/** Copies a bounded page at a time. Only the final call makes the import visible. */
export const transferWorkstream = Effect.fn("transferWorkstream")(function* (
  source: Source,
  destination: Destination,
  workstreamId: WorkstreamId,
  transferId: string
) {
  const sessions = new Map<
    string,
    {
      sessionId: string
      follows: Array<SubscriptionTarget>
      events: number
    }
  >()
  const workflows: Array<WorkstreamImportResult["workflows"][number]> = []
  let next: typeof TransferPosition.Type | undefined
  let snapshot: Omit<typeof TransferHeader.Type, "workstream" | "sourceMemberId"> | undefined
  let index = 0
  return yield* Effect.gen(function* () {
    do {
      const page = yield* source.ExportWorkstream({
        workstreamId,
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(next === undefined ? {} : { after: next })
      })
      const { changeLogId, headCursor, transcriptRevision, pinRevision } = page.header
      snapshot = { changeLogId, headCursor, transcriptRevision, pinRevision }
      next = page.next
      for (const item of page.records) {
        if (item.type === "attachment") {
          const { sessionId } = item.attachment
          sessions.set(sessionId, { sessionId, follows: [], events: item.events })
        }
        if (item.type === "follow") sessions.get(item.sessionId)?.follows.push(item.target)
        if (item.type === "workflow") {
          workflows.push({
            sessionId: item.version.session.id,
            name: item.workflow.name,
            version: item.version.version,
            enablements: item.enablements
          })
        }
      }
      yield* destination.ImportWorkstreamPage({
        transferId,
        index,
        complete: next === undefined,
        header: page.header,
        records: page.records.filter(({ type }) => type !== "follow")
      })
      index++
    } while (next !== undefined)
    const receipt = yield* destination.FinishWorkstreamImport({ transferId, pages: index })
    return {
      ...receipt,
      sessions: Array.from(sessions.values()).filter(
        ({ follows, events }) => follows.length > 0 || events > 0
      ),
      workflows
    } satisfies WorkstreamImportResult
  }).pipe(
    Effect.onError(() =>
      // Cancellation only clears staging. If Finish committed before its reply
      // was lost, its receipt and the workstream remain.
      destination
        .CancelWorkstreamImport({ transferId })
        .pipe(Effect.timeoutOption("2 seconds"), Effect.ignore)
    )
  )
})
