import {
  type AgentEventKind,
  type Author,
  ChangeCursor,
  type DecisionEvent,
  type DecisionStale,
  type EnablementId,
  type Entry,
  type EntryBody,
  type EntryId,
  type EventDelivery,
  EventRecord,
  ForgeItemMetadata,
  InvalidDecisionReference,
  type KnownAgentEvent,
  type Link,
  type SessionId,
  type Subscriber,
  Subscription,
  type SubscriptionId,
  type SubscriptionTarget,
  type WorkflowId,
  type WorkflowSubscriptionEndReason,
  type EventId,
  anyJiraSite,
  forgeItemRefOf,
  canonicalItemUrl,
  noJiraSites,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import type { makeAppendChange } from "./ChangeLog.ts"
import type { IdGenerator } from "./IdGenerator.ts"
import { readableRows } from "./StoreFailure.ts"

/** A target this version knows: the only ones it ever writes. */
export type KnownTarget = Exclude<SubscriptionTarget, { readonly type: "unknown" }>
/** A subscriber this version knows. */
export type KnownSubscriber = Exclude<Subscriber, { readonly type: "unknown" }>

const sessionKey = (sessionId: SessionId) => `session:${sessionId}`
// An enabled workflow is one subscriber, whatever its version.
const enablementKey = (enablementId: EnablementId) => `workflow:${enablementId}`

const subscriberKey = (subscriber: KnownSubscriber) =>
  subscriber.type === "session"
    ? sessionKey(subscriber.sessionId)
    : enablementKey(subscriber.enablementId)

const decisionTargetKey = (decisionId: EntryId) => `decision:${decisionId}`
// A forge item is followed from a workstream: following it from another one
// is another subscription, whose events name that workstream.
const forgeTargetKey = (workstreamId: WorkstreamId, url: string) =>
  `forge_item:${workstreamId}:${url}`

const workstreamTargetPrefix = "workstream:"
const workstreamTargetKey = (workstreamId: WorkstreamId) =>
  `${workstreamTargetPrefix}${workstreamId}`

const targetKey = (target: KnownTarget) => {
  switch (target.type) {
    case "decision":
      return decisionTargetKey(target.decisionId)
    case "forge_item":
      return forgeTargetKey(target.workstreamId, target.item.url)
    case "workstream":
      return workstreamTargetKey(target.workstreamId)
  }
}

/**
 * The address of the item a stored link names. Its provider was settled when
 * it was written, with the Jira sites known then, and one address can name a
 * Jira's issue or a Gitea's: it is read as that provider's, whatever sites are
 * known now.
 */
const itemUrlOf = ({ target, forge }: Link): string | undefined => {
  if (forge === undefined) return undefined
  const item = forgeItemRefOf(target, forge.provider === "jira" ? anyJiraSite : noJiraSites)
  return item?.forge.provider === forge.provider ? item.url : undefined
}

/** The addresses of the links that the Coordinator recognised as forge items, each once. */
export const itemUrlsOf = (links: ReadonlyArray<Link>): ReadonlyArray<string> => [
  ...new Set(links.flatMap((link) => itemUrlOf(link) ?? []))
]

/**
 * The addresses of the forge items an entry links, which are polled while it
 * stands: a decision's links that the Coordinator recognised as forge items,
 * and a session's or a workflow run's pointer's link (events-integrations
 * 0010, evidence-pointers-jira 0004, workflows 0010). Each once.
 */
export const linkedItemUrls = (body: EntryBody): ReadonlyArray<string> => {
  switch (body.type) {
    case "decision":
      return itemUrlsOf(body.links)
    case "pointer":
    case "workflow_pointer":
      return itemUrlsOf([body.link])
    default:
      return []
  }
}

const commitPath = /^(.*\/commit\/)([0-9a-f]+)$/

/** The commit's address by the sha its provider returned, or none for another item. */
const commitAt = (url: string, sha: string | undefined): string | undefined => {
  const commit = commitPath.exec(url)?.[1]
  return commit === undefined || sha === undefined ? undefined : `${commit}${sha}`
}

const openingActions = new Set(["pull_request_opened", "issue_opened"])

/**
 * The items an entry links in its workstream, for the workflows that follow
 * it: a decision's, and what a pointer says a session of the workstream
 * opened, its own work (workflows 0009). Not what it commented on, pushed or
 * merged.
 */
export const workstreamItemsOf = (body: EntryBody): ReadonlyArray<string> =>
  body.type === "decision" || (body.type === "pointer" && openingActions.has(body.action))
    ? linkedItemUrls(body).map(canonicalItemUrl)
    : []

/** The items a workstream links itself. */
export const ownItemsOf = (links: ReadonlyArray<Link>) => itemUrlsOf(links).map(canonicalItemUrl)

/** The source of the links a workstream has itself; an entry's is its id. */
export const ownLinks = "workstream"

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

  // Of enabled workflows, the only ones that follow a workstream.
  const findLiveOfWorkstreams = SqlSchema.findAll({
    Request: Schema.Void,
    Result: SubscriptionRow,
    execute: () =>
      sql`
        SELECT ${subscriptionColumns(sql)} FROM subscriptions
        WHERE target_key LIKE ${`${workstreamTargetPrefix}%`} AND ended_at IS NULL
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
      endedAt: Schema.NullOr(Schema.Int),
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

  /** Unread, as `findLiveOfSubscriber`. */
  const findPendingOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Unknown,
    execute: (subscriber) => sql`
      SELECT id, record_json AS record, cursor FROM events
      WHERE subscriber_key = ${subscriber} AND delivery = 'pending'
      ORDER BY created_cursor
    `
  })

  const insertEvent = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      subscriber: Schema.String,
      subscriptionId: Schema.NullOr(Schema.String),
      record: StoredRecord,
      cursor: ChangeCursor
    }),
    execute: ({ id, subscriber, subscriptionId, record, cursor }) =>
      sql`
        INSERT INTO events
          (id, subscriber_key, subscription_id, delivery, record_json, created_cursor, cursor)
        VALUES (${id}, ${subscriber}, ${subscriptionId}, 'pending', ${record}, ${cursor}, ${cursor})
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

  // The workstreams an item is linked in now, each since when with no break.
  const findLinkingWorkstreams = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ workstreamId: WorkstreamId, since: Schema.Int }),
    execute: (url) =>
      sql`
        SELECT workstream_id AS "workstreamId", linked_since AS since
        FROM workstream_items WHERE url = ${url} ORDER BY workstream_id
      `
  })

  const findWorkstreamItems = SqlSchema.findAll({
    Request: Schema.NonEmptyArray(Schema.String),
    Result: Schema.Struct({ url: Schema.String }),
    execute: (workstreamIds) =>
      sql`SELECT DISTINCT url FROM workstream_items WHERE workstream_id IN ${sql.in(workstreamIds)}`
  })

  const insertWorkstreamItem = SqlSchema.void({
    Request: Schema.Struct({ workstreamId: Schema.String, url: Schema.String, at: Schema.Int }),
    execute: ({ workstreamId, url, at }) =>
      sql`
        INSERT INTO workstream_items (workstream_id, url, linked_since)
        VALUES (${workstreamId}, ${url}, ${at})
        ON CONFLICT (workstream_id, url) DO NOTHING
      `
  })

  const deleteUnlinkedItem = SqlSchema.void({
    Request: Schema.Struct({ workstreamId: Schema.String, url: Schema.String }),
    execute: ({ workstreamId, url }) =>
      sql`
        DELETE FROM workstream_items
        WHERE workstream_id = ${workstreamId} AND url = ${url}
          AND NOT EXISTS (
            SELECT 1 FROM workstream_links
            WHERE workstream_id = ${workstreamId} AND url = ${url}
          )
      `
  })

  const LinkSource = Schema.Struct({ workstreamId: Schema.String, source: Schema.String })

  const findLinksOf = SqlSchema.findAll({
    Request: LinkSource,
    Result: Schema.Struct({ url: Schema.String }),
    execute: ({ workstreamId, source }) =>
      sql`
        SELECT url FROM workstream_links
        WHERE workstream_id = ${workstreamId} AND source = ${source}
      `
  })

  const deleteLinksOf = SqlSchema.void({
    Request: LinkSource,
    execute: ({ workstreamId, source }) =>
      sql`DELETE FROM workstream_links WHERE workstream_id = ${workstreamId} AND source = ${source}`
  })

  const insertLinkOf = SqlSchema.void({
    Request: Schema.Struct({ ...LinkSource.fields, url: Schema.String }),
    execute: ({ workstreamId, source, url }) =>
      sql`
        INSERT INTO workstream_links (workstream_id, source, url)
        VALUES (${workstreamId}, ${source}, ${url})
        ON CONFLICT (workstream_id, source, url) DO NOTHING
      `
  })

  const Renamed = Schema.Struct({ from: Schema.String, to: Schema.String })

  const renameLinks = SqlSchema.void({
    Request: Renamed,
    execute: ({ from, to }) =>
      sql`
        INSERT INTO workstream_links (workstream_id, source, url)
        SELECT workstream_id, source, CAST(${to} AS TEXT) FROM workstream_links
        WHERE url = ${from}
        ON CONFLICT (workstream_id, source, url) DO NOTHING
      `
  })

  // One already there by that name is the same item: linked since the earlier.
  const renameItems = SqlSchema.void({
    Request: Renamed,
    execute: ({ from, to }) =>
      sql`
        INSERT INTO workstream_items (workstream_id, url, linked_since)
        SELECT workstream_id, CAST(${to} AS TEXT), linked_since FROM workstream_items
        WHERE url = ${from}
        ON CONFLICT (workstream_id, url) DO UPDATE
        SET linked_since = CASE
          WHEN excluded.linked_since < workstream_items.linked_since THEN excluded.linked_since
          ELSE workstream_items.linked_since
        END
      `
  })

  const deleteLinksTo = SqlSchema.void({
    Request: Schema.String,
    execute: (url) => sql`DELETE FROM workstream_links WHERE url = ${url}`
  })

  const deleteItemsAt = SqlSchema.void({
    Request: Schema.String,
    execute: (url) => sql`DELETE FROM workstream_items WHERE url = ${url}`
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
    // A client from before workflows cannot read an `event` that is no
    // session's (`EventRecord`), so any other subscriber's has its own type.
    const type = record.subscriber.type === "session" ? "event" : "workflow_event"
    const { change, cursor } = yield* appendChange({ type, record }, now)
    if (change.type !== type) return yield* changed()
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
   * Has the subscriber follow the target. One it follows already is answered
   * as it is, with the cursor that made it.
   */
  const follow = Effect.fnUntraced(function* (
    subscriber: KnownSubscriber,
    target: KnownTarget,
    createdBy: Author,
    now: number
  ) {
    const keys = { subscriber: subscriberKey(subscriber), target: targetKey(target) }
    const live = yield* findLive(keys)
    if (Option.isSome(live)) return live.value
    const { subscription, cursor } = yield* logSubscription(
      {
        id: yield* ids.subscriptionId,
        subscriber,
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

  /** Has a live subscription be another version's of the same enabled workflow. */
  const moveToVersion = Effect.fnUntraced(function* (
    row: SubscriptionRow,
    subscriber: Extract<KnownSubscriber, { readonly type: "workflow" }>,
    target: Extract<KnownTarget, { readonly type: "workstream" }>,
    now: number
  ) {
    const { subscription, cursor } = yield* logSubscription(
      { ...row.subscription, subscriber, target },
      now
    )
    yield* updateSubscription({ id: subscription.id, endedAt: null, subscription, cursor })
    return { subscription, cursor }
  })

  /** Ends a live subscription; one ended already is answered as it is. */
  const end = Effect.fnUntraced(function* (
    row: SubscriptionRow,
    reason: "removed" | "session_closed" | "checker" | WorkflowSubscriptionEndReason,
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
    for (const row of yield* findLiveOfSubscriber(sessionKey(sessionId))) {
      const live = yield* Schema.decodeUnknownEffect(SubscriptionRow)(row)
      const done = yield* end(live, reason, now)
      ended.push(done.subscription)
      cursor = done.cursor
    }
    return { subscriptions: ended, cursor }
  })

  const recordEvent = Effect.fnUntraced(function* (
    input: {
      readonly subscriber: KnownSubscriber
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
      subscriber: subscriberKey(input.subscriber),
      subscriptionId: input.subscriptionId ?? null,
      record,
      cursor
    })
    return { record, cursor }
  })

  /** The enabled workflows that follow the workstream for events of the kind. */
  const findWorkflowsFollowing = Effect.fnUntraced(function* (
    workstreamId: WorkstreamId,
    kind: AgentEventKind
  ) {
    const live = yield* findLiveOfTarget(workstreamTargetKey(workstreamId))
    return live.filter(
      ({ subscription: { target } }) => target.type === "workstream" && target.kinds.includes(kind)
    )
  })

  /**
   * Records what happened to a decision for each live subscriber: the
   * sessions that follow the decision, unless they are not to be told, and
   * the enabled workflows that follow its workstream for such an event
   * (workflows 0004). Answers with the cursor of the last, or none.
   */
  const notify = Effect.fnUntraced(function* (
    event: DecisionEvent | DecisionStale,
    now: number,
    { sourceEntryId, sessions }: { readonly sourceEntryId: EntryId; readonly sessions: boolean }
  ) {
    let last: number | undefined
    const followers = [
      ...(sessions ? yield* findLiveOfTarget(decisionTargetKey(event.decisionId)) : []),
      ...(yield* findWorkflowsFollowing(event.workstreamId, event.type))
    ]
    for (const { subscription } of followers) {
      const { subscriber } = subscription
      if (subscriber.type === "unknown") continue
      const { cursor } = yield* recordEvent(
        { subscriber, subscriptionId: subscription.id, sourceEntryId, event },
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
   * Ends what an enabled workflow follows, and with it what waits for it: the
   * events still pending are undelivered for the same reason. Its Agent Manager
   * need not come by them for that, and may never (team-coordinator 0024).
   */
  const endWorkflow = Effect.fnUntraced(function* (
    enablementId: EnablementId,
    live: SubscriptionRow | undefined,
    reason: WorkflowSubscriptionEndReason,
    now: number
  ) {
    const pending = yield* findPendingOf(enablementKey(enablementId))
    for (const row of yield* readableRows("EventRecord", EventRow)(pending))
      yield* setDelivery(row, { type: "undelivered", at: now, reason }, now)
    return live === undefined ? undefined : yield* end(live, reason, now)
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

  /** A commit by its full sha, once a reading of the item gave it. */
  const fullCommit = Effect.fnUntraced(function* (url: string) {
    if (!commitPath.test(url)) return url
    const found = Option.getOrUndefined(yield* findItem(url))
    return commitAt(url, found?.metadata.headSha) ?? url
  })

  /**
   * Has a source link the items in the workstream in place of what the sources
   * given linked, and keeps since when each item is linked there (workflows
   * 0009): one that nothing links any more is forgotten, and one linked before
   * and after is linked since it was. Every write that adds, removes or
   * supersedes a link ends with it, in its transaction.
   */
  const keepWorkstreamItems = Effect.fnUntraced(function* (
    workstreamId: WorkstreamId,
    source: string,
    items: ReadonlyArray<string>,
    replaced: ReadonlyArray<string>,
    at: number
  ) {
    const before = new Set<string>()
    for (const old of replaced) {
      for (const { url } of yield* findLinksOf({ workstreamId, source: old })) before.add(url)
      yield* deleteLinksOf({ workstreamId, source: old })
    }
    for (const item of items) {
      const url = yield* fullCommit(item)
      yield* insertLinkOf({ workstreamId, source, url })
      yield* insertWorkstreamItem({ workstreamId, url, at })
    }
    for (const url of before) yield* deleteUnlinkedItem({ workstreamId, url })
  })

  return {
    requireDecision,
    subscribe: (sessionId: SessionId, target: KnownTarget, createdBy: Author, now: number) =>
      follow({ type: "session", sessionId }, target, createdBy, now),
    follow,
    moveToVersion,
    end,
    endAllOf,
    endWorkflow,
    recordEvent,
    notify,
    setDelivery,
    keepItem,
    findSubscription: (id: SubscriptionId) => findSubscription(id),
    findEvent: (id: EventId) => findEvent(id),
    findLiveOfSubscriber: (sessionId: SessionId) => findLiveOfSubscriber(sessionKey(sessionId)),
    /** The enabled workflow's live subscription: it has one at most. */
    findLiveOfEnablement: Effect.fnUntraced(function* (enablementId: EnablementId) {
      const [row] = yield* findLiveOfSubscriber(enablementKey(enablementId))
      return row === undefined ? undefined : yield* Schema.decodeUnknownEffect(SubscriptionRow)(row)
    }),
    findWorkflowsFollowing,
    /** What enablements of the workflow follow in the workstream: of one, but in an older database. */
    findLiveOfWorkflow: Effect.fnUntraced(function* (
      workstreamId: WorkstreamId,
      workflowId: WorkflowId
    ) {
      const live = yield* findLiveOfTarget(workstreamTargetKey(workstreamId))
      return live.flatMap((row) => {
        const { subscriber } = row.subscription
        return subscriber.type === "workflow" && subscriber.workflowId === workflowId
          ? [{ row, enablementId: subscriber.enablementId }]
          : []
      })
    }),
    /**
     * Has a commit linked by a short sha be the item of its full one, `sha`,
     * which its provider returned, wherever it is linked. Before a reading of
     * it is told to anyone, so that a workflow hears of the one item.
     */
    nameCommit: Effect.fnUntraced(function* (address: string, sha: string | undefined) {
      const from = canonicalItemUrl(address)
      const to = commitAt(from, sha)
      if (to === undefined || to === from) return
      yield* renameLinks({ from, to })
      yield* deleteLinksTo(from)
      yield* renameItems({ from, to })
      yield* deleteItemsAt(from)
    }),
    /**
     * The workstreams an item is linked in now, each since when with no break,
     * by its canonical address alone: another address of it, polled for a
     * session or for its link, finds the same changes again.
     */
    findLinkingWorkstreams,
    /**
     * The items linked in a workstream that an enabled workflow follows for a
     * forge's events: polled for it, those the workstream links itself too,
     * each by its canonical address.
     */
    findWorkflowItemUrls: Effect.gen(function* () {
      const workstreams = new Set<string>()
      for (const { subscription } of yield* findLiveOfWorkstreams(undefined)) {
        const { target } = subscription
        if (target.type === "workstream" && target.kinds.some((kind) => kind.startsWith("forge_")))
          workstreams.add(target.workstreamId)
      }
      const [first, ...rest] = workstreams
      if (first === undefined) return []
      return (yield* findWorkstreamItems([first, ...rest])).map(({ url }) => url)
    }),
    /** Keeps the items a workstream links itself. */
    keepWorkstreamLinks: Effect.fnUntraced(function* (
      { id, links }: { readonly id: WorkstreamId; readonly links: ReadonlyArray<Link> },
      at: number
    ) {
      yield* keepWorkstreamItems(id, ownLinks, ownItemsOf(links), [ownLinks], at)
    }),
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
    keepLinks: Effect.fnUntraced(function* ({ id, workstreamId, body, createdAt }: Entry) {
      for (const url of linkedItemUrls(body)) yield* insertLinkedItem({ entryId: id, url })
      const superseded = body.type === "decision" ? body.supersedes : []
      for (const decisionId of superseded) yield* insertSuperseded(decisionId)
      yield* keepWorkstreamItems(workstreamId, id, workstreamItemsOf(body), superseded, createdAt)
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
