import {
  type AgentEventInput,
  ClientManagerRpcs,
  type Entry,
  type EntryId,
  type Session,
  type SessionId,
  SessionClosed,
  SessionIsChecker,
  SessionNotFound,
  StoreError,
  type UserMessageId
} from "@kunkodo/protocol"
import { Schema } from "effect"
import type { AgentManagerClient } from "./AgentManagerClient.ts"
import type { DecisionSubmission } from "./DecisionWrites.ts"
import { store } from "./Feed.ts"

type Manager = typeof AgentManagerClient.Service
export type SendDecisionEvent = Parameters<Manager["SendEvent"]>[0]
type EventReceipt = { readonly messageId: UserMessageId; readonly cursor: number }

export interface DecisionEventManager {
  readonly getSession: (input: Parameters<Manager["GetSession"]>[0]) => Promise<Session>
  readonly sendEvent: (input: SendDecisionEvent) => Promise<EventReceipt>
}

type SessionSkip = "session-closed" | "checker-session"
type EventSkip =
  | SessionSkip
  | "no-session"
  | "session-not-found"
  | "decision-unavailable"
  | "manager-unavailable"

function sessionSkip(
  session: Pick<Session, "checker" | "closedAt"> | undefined
): SessionSkip | undefined {
  if (session?.checker !== undefined) return "checker-session"
  if (session?.closedAt !== undefined) return "session-closed"
  return undefined
}

/** What the form knows from its decision and session summary before submitting. */
export function decisionEventIneligibility(
  decision: Pick<Entry, "session">,
  session?: Pick<Session, "checker" | "closedAt">
): "no-session" | SessionSkip | undefined {
  return decision.session === undefined ? "no-session" : sessionSkip(session)
}

interface Delivery {
  readonly writeKey: string
  readonly event: AgentEventInput
  readonly sessionId?: SessionId
}

export type DecisionEventState = Delivery &
  (
    | { readonly status: "sending" }
    | { readonly status: "confirmed"; readonly receipt: EventReceipt }
    | { readonly status: "skipped"; readonly reason: EventSkip }
    | { readonly status: "sent-but-unconfirmed" | "failed"; readonly cause: unknown }
  )

const closed = Schema.is(SessionClosed)
const checker = Schema.is(SessionIsChecker)
const missing = Schema.is(SessionNotFound)
const storeError = Schema.is(StoreError)
const encodeRequest = Schema.encodeUnknownSync(
  ClientManagerRpcs.requests.get("SendEvent")!.payloadSchema
)

function events(entry: Entry): readonly AgentEventInput[] {
  const { body, author, workstreamId } = entry
  if (author.type !== "person") return []
  if (body.type === "review" && body.verdict === "dispute") {
    return body.targets.map((decisionId) => ({
      type: "decision_disputed",
      decisionId,
      workstreamId,
      author,
      reason: body.text
    }))
  }
  if (body.type === "decision") {
    return body.supersedes.map((decisionId) => ({
      type: "decision_superseded",
      decisionId,
      workstreamId,
      author,
      newDecisionId: entry.id,
      choice: body.choice
    }))
  }
  return []
}

const deliveryKey = (writeKey: string, decisionId: EntryId) =>
  JSON.stringify([writeKey, decisionId])

async function eventKey(writeKey: string, entryId: EntryId, decisionId: EntryId) {
  // The Coordinator allows keys longer than SendEvent's limit. Use the full
  // source key and both entry ids to keep the wire key bounded and distinct.
  const bytes = new TextEncoder().encode(JSON.stringify([writeKey, entryId, decisionId]))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return `decision-event:${hex}`
}

export function decisionEvents(
  manager: DecisionEventManager | undefined,
  findEntry: (id: EntryId) => Entry | undefined
) {
  interface Record {
    readonly delivery: Delivery
    readonly entryId: EntryId
    request?: SendDecisionEvent
    state: DecisionEventState
  }
  const records = new Map<string, Record>()
  // Events the engineer gave up on: never delivered again for that write.
  const dismissed = new Set<string>()
  const state = store<readonly DecisionEventState[]>([])
  const publish = () => state.set(Array.from(records.values(), (record) => record.state))
  let active = true

  const send = async (record: Record) => {
    const { delivery } = record
    const { sessionId, event, writeKey } = delivery
    const skipped = (reason: EventSkip): DecisionEventState => ({
      ...delivery,
      status: "skipped",
      reason
    })
    if (sessionId === undefined) return skipped("no-session")
    if (manager === undefined || !active) return skipped("manager-unavailable")
    let sent = false
    try {
      if (record.request === undefined) {
        // An older list may still show an open session. Ask the Manager, and
        // also handle its refusal if the session closes during the call.
        const session = await manager.getSession({ sessionId })
        const reason = sessionSkip(session)
        if (reason) return skipped(reason)
        const idempotencyKey = await eventKey(writeKey, record.entryId, event.decisionId)
        if (!active) return skipped("manager-unavailable")
        const request = { sessionId, event, idempotencyKey }
        encodeRequest(request)
        record.request = request
      }
      // A retry can retrieve an already logged event even after closure.
      sent = true
      const receipt = await manager.sendEvent(record.request)
      return { ...delivery, status: "confirmed", receipt } as const
    } catch (cause) {
      if (closed(cause)) return skipped("session-closed")
      if (checker(cause)) return skipped("checker-session")
      if (missing(cause)) return skipped("session-not-found")
      return {
        ...delivery,
        status: sent && !storeError(cause) ? "sent-but-unconfirmed" : "failed",
        cause
      } as const
    }
  }

  const run = async (record: Record) => {
    const previous = record.state
    record.state = { ...record.delivery, status: "sending" }
    publish()
    const result = await send(record)
    record.state =
      previous.status === "sent-but-unconfirmed" && result.status === "failed"
        ? { ...previous, cause: result.cause }
        : result
    publish()
    return record.state
  }

  return {
    state: state.view,
    start() {
      active = true
    },
    stop() {
      active = false
    },
    notify(submission: DecisionSubmission, entry: Entry) {
      if (!submission.tellAgent || !active) return
      for (const event of events(entry)) {
        const writeKey = submission.input.idempotencyKey
        const key = deliveryKey(writeKey, event.decisionId)
        if (records.has(key) || dismissed.has(key)) continue
        const decision = findEntry(event.decisionId)
        const sessionId = decision?.session?.id
        const delivery: Delivery = {
          writeKey,
          event,
          ...(sessionId === undefined ? {} : { sessionId })
        }
        const record: Record = {
          delivery,
          entryId: entry.id,
          state: { ...delivery, status: "sending" }
        }
        records.set(key, record)
        if (decision?.body.type === "decision" && decision.workstreamId === entry.workstreamId) {
          void run(record)
        } else {
          record.state = { ...delivery, status: "skipped", reason: "decision-unavailable" }
          publish()
        }
      }
    },
    /** Forgets an event that failed or was not confirmed, as the engineer asks. */
    dismiss(writeKey: string, decisionId: EntryId) {
      const key = deliveryKey(writeKey, decisionId)
      const status = records.get(key)?.state.status
      if (status !== "failed" && status !== "sent-but-unconfirmed") return
      records.delete(key)
      dismissed.add(key)
      publish()
    },
    retry(writeKey: string, decisionId: EntryId) {
      const record = records.get(deliveryKey(writeKey, decisionId))
      if (
        !record ||
        (record.state.status !== "sent-but-unconfirmed" && record.state.status !== "failed")
      )
        return undefined
      return run(record)
    }
  }
}
