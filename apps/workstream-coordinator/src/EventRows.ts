import {
  type Author,
  ChangeCursor,
  type EntryBody,
  type EntryId,
  type EventDelivery,
  EventRecord,
  ForgeItemMetadata,
  InvalidDecisionReference,
  type KnownAgentEvent,
  type SessionId,
  Subscription,
  type SubscriptionId,
  type SubscriptionTarget,
  type EventId,
  forgeItemRefOf,
  type JiraSites,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import type { makeAppendChange } from "./ChangeLog.ts"
import type { IdGenerator } from "./IdGenerator.ts"

/** A target this version knows: the only ones it ever writes. */
export type KnownTarget = Extract<SubscriptionTarget, { readonly type: "decision" | "forge_item" }>

export const subscriberKey = (sessionId: SessionId) => `session:${sessionId}`

export const decisionTargetKey = (decisionId: EntryId) => `decision:${decisionId}`
// A forge item is followed from a workstream: following it from another one
// is another subscription, whose events name that workstream.
const forgeTargetKey = (workstreamId: WorkstreamId, url: string) =>
  `forge_item:${workstreamId}:${url}`

export const targetKey = (target: KnownTarget) =>
  target.type === "decision"
    ? decisionTargetKey(target.decisionId)
    : forgeTargetKey(target.workstreamId, target.item.url)

/**
 * The addresses of the forge items an entry links, which are polled while it
 * stands: a decision's links that the Coordinator recognised as forge items,
 * and a pointer's link (events-integrations 0010, evidence-pointers-jira
 * 0004). Each once. `sites` are the Jira sites the Coordinator knows at the
 * write; the migration that filled these in for earlier entries knew none.
 */
export const linkedItemUrls = (body: EntryBody, sites?: JiraSites): ReadonlyArray<string> => {
  const links = body.type === "decision" ? body.links : body.type === "pointer" ? [body.link] : []
  const urls = new Set<string>()
  for (const link of links) {
    // Only a link the Coordinator recognised as a forge item.
    if (link.forge === undefined) continue
    const item = forgeItemRefOf(link.target, sites)
    if (item !== undefined) urls.add(item.url)
  }
  return [...urls]
}

/** The session a subscription tells, when its subscriber is one. */
export const subscribedSession = (subscription: Subscription): SessionId | undefined =>
  subscription.subscriber.type === "session" ? subscription.subscriber.sessionId : undefined

const StoredSubscription = Schema.fromJsonString(Subscription)
const StoredRecord = Schema.fromJsonString(EventRecord)
const StoredMetadata = Schema.fromJsonString(ForgeItemMetadata)

/** A subscription, and the cursor of its last change. */
export const SubscriptionRow = Schema.Struct({
  subscription: StoredSubscription,
  cursor: ChangeCursor
})
export type SubscriptionRow = typeof SubscriptionRow.Type

/** An event, and the cursor of its last change. */
export const EventRow = Schema.Struct({ record: StoredRecord, cursor: ChangeCursor })
export type EventRow = typeof EventRow.Type

/** What is kept of a forge item: its metadata as last logged, and its version. */
const ItemRow = Schema.Struct({ metadata: StoredMetadata, version: Schema.Int })
export type ItemRow = typeof ItemRow.Type

const subscriptionColumns = (sql: SqlClient.SqlClient) =>
  sql`subscription_json AS subscription, cursor`

const changed = () => Effect.die(new Error("The log changed the change's type"))

/**
 * The rows of subscriptions, events and forge items, and their changes, for
 * the stores' writes (events-integrations 0002–0004). Each runs in the
 * calling write's transaction: a row and the change that carries its new full
 * state are written together, and what is kept is what the log has.
 */
export const makeEventRows = (
  sql: SqlClient.SqlClient,
  appendChange: ReturnType<typeof makeAppendChange>,
  ids: typeof IdGenerator.Service
) => {
  const findLive = SqlSchema.findOneOption({
    Request: Schema.Struct({ subscriber: Schema.String, target: Schema.String }),
    Result: SubscriptionRow,
    execute: ({ subscriber, target }) =>
      sql`
        SELECT ${subscriptionColumns(sql)} FROM subscriptions
        WHERE subscriber_key = ${subscriber} AND target_key = ${target} AND ended_at IS NULL
      `
  })

  const findLiveOfItem = SqlSchema.findAll({
    Request: Schema.String,
    Result: SubscriptionRow,
    execute: (url) =>
      sql`
        SELECT ${subscriptionColumns(sql)} FROM subscriptions
        WHERE item_url = ${url} AND ended_at IS NULL
        ORDER BY cursor
      `
  })

  const findClosure = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ closedAt: Schema.Int }),
    execute: (sessionId) =>
      sql`SELECT closed_at AS "closedAt" FROM session_closures WHERE session_id = ${sessionId}`
  })

  const insertClosure = SqlSchema.void({
    Request: Schema.Struct({ sessionId: Schema.String, closedAt: Schema.Int }),
    execute: ({ sessionId, closedAt }) =>
      sql`
        INSERT INTO session_closures (session_id, closed_at) VALUES (${sessionId}, ${closedAt})
        ON CONFLICT (session_id) DO NOTHING
      `
  })

  const findChecker = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ sessionId: Schema.String }),
    execute: (sessionId) =>
      sql`SELECT session_id AS "sessionId" FROM checker_sessions WHERE session_id = ${sessionId}`
  })

  const findComment = SqlSchema.findOneOption({
    Request: Schema.Struct({ url: Schema.String, commentId: Schema.String }),
    Result: Schema.Struct({ url: Schema.String }),
    execute: ({ url, commentId }) =>
      sql`SELECT url FROM forge_comments WHERE url = ${url} AND comment_id = ${commentId}`
  })

  const insertComment = SqlSchema.void({
    Request: Schema.Struct({ url: Schema.String, commentId: Schema.String }),
    execute: ({ url, commentId }) =>
      sql`INSERT INTO forge_comments (url, comment_id) VALUES (${url}, ${commentId})`
  })

  const findLiveOfTarget = SqlSchema.findAll({
    Request: Schema.String,
    Result: SubscriptionRow,
    execute: (target) =>
      sql`
        SELECT ${subscriptionColumns(sql)} FROM subscriptions
        WHERE target_key = ${target} AND ended_at IS NULL
        ORDER BY cursor
      `
  })

  /** Unread: a list skips a row it cannot read (`readableRows`). */
  const findLiveOfSubscriber = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Unknown,
    execute: (subscriber) =>
      sql`
        SELECT id, ${subscriptionColumns(sql)} FROM subscriptions
        WHERE subscriber_key = ${subscriber} AND ended_at IS NULL
        ORDER BY cursor
      `
  })

  const findSubscription = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SubscriptionRow,
    execute: (id) => sql`SELECT ${subscriptionColumns(sql)} FROM subscriptions WHERE id = ${id}`
  })

  const insertSubscription = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      subscriber: Schema.String,
      target: Schema.String,
      itemUrl: Schema.NullOr(Schema.String),
      subscription: StoredSubscription,
      cursor: ChangeCursor
    }),
    execute: ({ id, subscriber, target, itemUrl, subscription, cursor }) =>
      sql`
        INSERT INTO subscriptions
          (id, subscriber_key, target_key, item_url, subscription_json, cursor)
        VALUES (${id}, ${subscriber}, ${target}, ${itemUrl}, ${subscription}, ${cursor})
      `
  })

  const updateSubscription = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      endedAt: Schema.Int,
      subscription: StoredSubscription,
      cursor: ChangeCursor
    }),
    execute: ({ id, endedAt, subscription, cursor }) =>
      sql`
        UPDATE subscriptions
        SET ended_at = ${endedAt}, subscription_json = ${subscription}, cursor = ${cursor}
        WHERE id = ${id}
      `
  })

  const findEvent = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: EventRow,
    execute: (id) => sql`SELECT record_json AS record, cursor FROM events WHERE id = ${id}`
  })

  const insertEvent = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      sessionId: Schema.String,
      subscriptionId: Schema.NullOr(Schema.String),
      record: StoredRecord,
      cursor: ChangeCursor
    }),
    execute: ({ id, sessionId, subscriptionId, record, cursor }) =>
      sql`
        INSERT INTO events
          (id, session_id, subscription_id, delivery, record_json, created_cursor, cursor)
        VALUES (${id}, ${sessionId}, ${subscriptionId}, 'pending', ${record}, ${cursor}, ${cursor})
      `
  })

  const updateEvent = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      delivery: Schema.String,
      record: StoredRecord,
      cursor: ChangeCursor
    }),
    execute: ({ id, delivery, record, cursor }) =>
      sql`
        UPDATE events SET delivery = ${delivery}, record_json = ${record}, cursor = ${cursor}
        WHERE id = ${id}
      `
  })

  const findDecision = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ kind: Schema.String, workstreamId: Schema.String }),
    execute: (id) => sql`SELECT kind, workstream_id AS "workstreamId" FROM entries WHERE id = ${id}`
  })

  const findItem = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ItemRow,
    execute: (url) =>
      sql`SELECT metadata_json AS metadata, version FROM forge_items WHERE url = ${url}`
  })

  const upsertItem = SqlSchema.void({
    Request: Schema.Struct({
      url: Schema.String,
      metadata: StoredMetadata,
      version: Schema.Int,
      fetchedAt: Schema.Int,
      cursor: ChangeCursor
    }),
    execute: ({ url, metadata, version, fetchedAt, cursor }) =>
      sql`
        INSERT INTO forge_items (url, metadata_json, version, fetched_at, cursor)
        VALUES (${url}, ${metadata}, ${version}, ${fetchedAt}, ${cursor})
        ON CONFLICT (url) DO UPDATE
        SET metadata_json = excluded.metadata_json, version = excluded.version,
            fetched_at = excluded.fetched_at, cursor = excluded.cursor
      `
  })

  const findFollowedItemUrls = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ url: Schema.String }),
    execute: () =>
      sql`SELECT DISTINCT item_url AS url FROM subscriptions WHERE item_url IS NOT NULL AND ended_at IS NULL`
  })

  // The items linked from an entry that still stands: any but a superseded
  // decision.
  const findLinkedItemUrls = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ url: Schema.String }),
    execute: () =>
      sql`
        SELECT DISTINCT url FROM linked_items AS linked
        WHERE NOT EXISTS (
          SELECT 1 FROM superseded_decisions AS superseded
          WHERE superseded.decision_id = linked.entry_id
        )
      `
  })

  const insertLinkedItem = SqlSchema.void({
    Request: Schema.Struct({ entryId: Schema.String, url: Schema.String }),
    execute: ({ entryId, url }) =>
      sql`
        INSERT INTO linked_items (entry_id, url) VALUES (${entryId}, ${url})
        ON CONFLICT (entry_id, url) DO NOTHING
      `
  })

  const insertSuperseded = SqlSchema.void({
    Request: Schema.String,
    execute: (decisionId) =>
      sql`
        INSERT INTO superseded_decisions (decision_id) VALUES (${decisionId})
        ON CONFLICT (decision_id) DO NOTHING
      `
  })

  // A reading that changed nothing but when it was read: a new version only.
  const touchItem = SqlSchema.void({
    Request: Schema.Struct({ url: Schema.String, version: Schema.Int, fetchedAt: Schema.Int }),
    execute: ({ url, version, fetchedAt }) =>
      sql`UPDATE forge_items SET version = ${version}, fetched_at = ${fetchedAt} WHERE url = ${url}`
  })

  // Each appends its change, and returns what it holds as the log stored it:
  // exactly what a reader of the log gets, and what the row keeps.
  const logSubscription = Effect.fnUntraced(function* (subscription: Subscription, now: number) {
    const { change, cursor } = yield* appendChange({ type: "subscription", subscription }, now)
    if (change.type !== "subscription") return yield* changed()
    return { subscription: change.subscription, cursor }
  })

  const logEvent = Effect.fnUntraced(function* (record: EventRecord, now: number) {
    const { change, cursor } = yield* appendChange({ type: "event", record }, now)
    if (change.type !== "event") return yield* changed()
    return { record: change.record, cursor }
  })

  const logMetadata = Effect.fnUntraced(function* (metadata: ForgeItemMetadata, now: number) {
    const { change, cursor } = yield* appendChange({ type: "forge_item", metadata }, now)
    if (change.type !== "forge_item") return yield* changed()
    return { metadata: change.metadata, cursor }
  })

  /** A decision of the workstream, already in the log. */
  const requireDecision = Effect.fnUntraced(function* (
    workstreamId: WorkstreamId,
    decisionId: EntryId
  ) {
    const found = yield* findDecision(decisionId)
    const problem = Option.isNone(found)
      ? "missing"
      : found.value.kind !== "decision"
        ? "not_a_decision"
        : found.value.workstreamId !== workstreamId
          ? "other_workstream"
          : undefined
    if (problem !== undefined) {
      return yield* new InvalidDecisionReference({ entryId: decisionId, problem })
    }
  })

  /**
   * Has the session follow the target. One it follows already is answered
   * as it is, with the cursor that made it.
   */
  const subscribe = Effect.fnUntraced(function* (
    sessionId: SessionId,
    target: KnownTarget,
    createdBy: Author,
    now: number
  ) {
    const keys = { subscriber: subscriberKey(sessionId), target: targetKey(target) }
    const live = yield* findLive(keys)
    if (Option.isSome(live)) return live.value
    const { subscription, cursor } = yield* logSubscription(
      {
        id: yield* ids.subscriptionId,
        subscriber: { type: "session", sessionId },
        target,
        createdBy,
        createdAt: now
      },
      now
    )
    yield* insertSubscription({
      id: subscription.id,
      ...keys,
      itemUrl: target.type === "forge_item" ? target.item.url : null,
      subscription,
      cursor
    })
    return { subscription, cursor }
  })

  /** Ends a live subscription; one ended already is answered as it is. */
  const end = Effect.fnUntraced(function* (
    row: SubscriptionRow,
    reason: "removed" | "session_closed" | "checker",
    now: number
  ) {
    if (row.subscription.ended !== undefined) return row
    const { subscription, cursor } = yield* logSubscription(
      { ...row.subscription, ended: { at: now, reason } },
      now
    )
    yield* updateSubscription({ id: subscription.id, endedAt: now, subscription, cursor })
    return { subscription, cursor }
  })

  /** Ends every live subscription of the session. */
  const endAllOf = Effect.fnUntraced(function* (
    sessionId: SessionId,
    reason: "session_closed" | "checker",
    now: number
  ) {
    const ended: Array<Subscription> = []
    let cursor: number | null = null
    for (const row of yield* findLiveOfSubscriber(subscriberKey(sessionId))) {
      const live = yield* Schema.decodeUnknownEffect(SubscriptionRow)(row)
      const done = yield* end(live, reason, now)
      ended.push(done.subscription)
      cursor = done.cursor
    }
    return { subscriptions: ended, cursor }
  })

  const recordEvent = Effect.fnUntraced(function* (
    input: {
      readonly sessionId: SessionId
      readonly subscriptionId?: SubscriptionId
      readonly sourceEntryId?: EntryId
      readonly event: KnownAgentEvent
    },
    now: number
  ) {
    const { record, cursor } = yield* logEvent(
      { id: yield* ids.eventId, ...input, createdAt: now, delivery: { type: "pending" } },
      now
    )
    yield* insertEvent({
      id: record.id,
      sessionId: input.sessionId,
      subscriptionId: input.subscriptionId ?? null,
      record,
      cursor
    })
    return { record, cursor }
  })

  /**
   * Records an event for each live subscriber of the target, made from its
   * subscription. Answers with the cursor of the last, or none.
   */
  const notify = Effect.fnUntraced(function* (
    target: string,
    eventFor: (subscription: Subscription) => KnownAgentEvent | undefined,
    now: number,
    sourceEntryId?: EntryId
  ) {
    let last: number | undefined
    for (const { subscription } of yield* findLiveOfTarget(target)) {
      const sessionId = subscribedSession(subscription)
      const event = eventFor(subscription)
      if (sessionId === undefined || event === undefined) continue
      const { cursor } = yield* recordEvent(
        {
          sessionId,
          subscriptionId: subscription.id,
          ...(sourceEntryId === undefined ? {} : { sourceEntryId }),
          event
        },
        now
      )
      last = cursor
    }
    return last
  })

  const setDelivery = Effect.fnUntraced(function* (
    row: EventRow,
    delivery: Extract<EventDelivery, { readonly type: "delivered" | "undelivered" | "dismissed" }>,
    now: number
  ) {
    const { record, cursor } = yield* logEvent({ ...row.record, delivery }, now)
    yield* updateEvent({ id: record.id, delivery: delivery.type, record, cursor })
    return { record, cursor }
  })

  /**
   * Keeps a reading of a forge item as its next version. Its metadata is
   * logged only when it differs from the last but for when it was read: the
   * log is not a record of polls.
   */
  const keepItem = Effect.fnUntraced(function* (
    metadata: ForgeItemMetadata,
    before: ItemRow | undefined,
    now: number
  ) {
    const version = (before?.version ?? 0) + 1
    const url = metadata.item.url
    if (before !== undefined) {
      const encode = Schema.encodeEffect(StoredMetadata)
      const same =
        (yield* encode({ ...before.metadata, fetchedAt: 0 })) ===
        (yield* encode({ ...metadata, fetchedAt: 0 }))
      if (same) {
        yield* touchItem({ url, version, fetchedAt: metadata.fetchedAt })
        return { metadata: before.metadata, version, cursor: undefined }
      }
    }
    const kept = yield* logMetadata(metadata, now)
    yield* upsertItem({ url, ...kept, version, fetchedAt: metadata.fetchedAt })
    return { ...kept, version }
  })

  return {
    requireDecision,
    subscribe,
    end,
    endAllOf,
    recordEvent,
    notify,
    setDelivery,
    keepItem,
    findSubscription: (id: SubscriptionId) => findSubscription(id),
    findEvent: (id: EventId) => findEvent(id),
    findLiveOfSubscriber: (sessionId: SessionId) => findLiveOfSubscriber(subscriberKey(sessionId)),
    findLiveOfItem,
    findItem,
    findFollowedItemUrls: Effect.map(findFollowedItemUrls(undefined), (rows) =>
      rows.map(({ url }) => url)
    ),
    findLinkedItemUrls: Effect.map(findLinkedItemUrls(undefined), (rows) =>
      rows.map(({ url }) => url)
    ),
    /**
     * Keeps what an entry just written links, and the decisions it
     * supersedes, which are polled no more: in its write's transaction, so
     * that the poller reads them without decoding the entries.
     */
    keepLinks: Effect.fnUntraced(function* (entryId: EntryId, body: EntryBody, sites: JiraSites) {
      for (const url of linkedItemUrls(body, sites)) yield* insertLinkedItem({ entryId, url })
      if (body.type !== "decision") return
      for (const decisionId of body.supersedes) yield* insertSuperseded(decisionId)
    }),
    isClosed: (sessionId: SessionId) => Effect.map(findClosure(sessionId), Option.isSome),
    recordClosure: (sessionId: SessionId, closedAt: number) =>
      insertClosure({ sessionId, closedAt }),
    isChecker: (sessionId: SessionId) => Effect.map(findChecker(sessionId), Option.isSome),
    /** Whether the comment was recorded already; records it if not. */
    firstSeenComment: Effect.fnUntraced(function* (url: string, commentId: string) {
      if (Option.isSome(yield* findComment({ url, commentId }))) return false
      yield* insertComment({ url, commentId })
      return true
    })
  }
}
