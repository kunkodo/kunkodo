import {
  type Author,
  IdempotencyKeyReused,
  type IdempotencyKey,
  type MemberId,
  type StoreError,
  type SessionId
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import type { ChangeFeed } from "./ChangeFeed.ts"
import { ownTransaction } from "./ChangeLog.ts"
import { makeSessionMachines, type OwningMachine } from "./SessionMachines.ts"
import { type Enablement, makeWorkflowRows } from "./WorkflowRows.ts"

/** Where a member's idempotency key belongs: the client group's writes. */
export type KeyScope =
  | { readonly member: MemberId }
  // The old scope is used by migration fixtures for writes made before members.
  | { readonly client: true }

export interface Idempotency {
  readonly scope: KeyScope
  readonly key: IdempotencyKey
  /** The machine the member writes from: a session that the write is the first to name is its. */
  readonly machine: OwningMachine
  readonly authorize?: Effect.Effect<void, StoreError>
}

/**
 * An Agent Manager's write: its key, and the machine that its connection
 * proved, which has to be the one that the session or the enablement it is
 * for belongs to (team-coordinator 0004). `authorize` checks in the write's
 * transaction that the machine is still enrolled.
 */
export interface ManagerWrite {
  readonly key: IdempotencyKey
  readonly machine: OwningMachine
  readonly authorize: Effect.Effect<void, StoreError>
}

/** The store reads a member's author name inside the transaction that uses it. */
export type WriteAuthor = Author | Effect.Effect<Author, StoreError>

export const resolveAuthor = (author: WriteAuthor) =>
  Effect.isEffect(author) ? author : Effect.succeed(author)

const scopeName = (scope: KeyScope) => ("member" in scope ? `member:${scope.member}` : "client")

/**
 * How the stores write (workstream-coordinator-core 0012): each write in a
 * transaction of its own, with the log locked, waking the feed once it is
 * committed. `keyed` runs a write once per idempotency key, and a retry
 * decodes what the first call answered; `unkeyed` is for the Coordinator's
 * own writes, which no client retries.
 *
 * An Agent Manager's write goes through `keyedForSession` or
 * `keyedForEnablement`, which first check that the session or the enablement
 * is the connection's machine's, in the same transaction and before the key
 * is looked up, so that no other machine gets its answers either.
 */
export const makeWrites = (
  service: string,
  sql: SqlClient.SqlClient,
  feed: typeof ChangeFeed.Service
) => {
  const committed = ownTransaction(sql)

  const findKey = SqlSchema.findOneOption({
    Request: Schema.Struct({ scope: Schema.String, key: Schema.String }),
    Result: Schema.Struct({ operation: Schema.String, response: Schema.String }),
    execute: ({ scope, key }) =>
      sql`
        SELECT operation, response_json AS response FROM idempotency_keys
        WHERE scope = ${scope} AND idempotency_key = ${key}
      `
  })

  const insertKey = SqlSchema.void({
    Request: Schema.Struct({
      scope: Schema.String,
      key: Schema.String,
      operation: Schema.String,
      response: Schema.String
    }),
    execute: ({ scope, key, operation, response }) =>
      sql`
        INSERT INTO idempotency_keys (scope, idempotency_key, operation, response_json)
        VALUES (${scope}, ${key}, ${operation}, ${response})
      `
  })

  const sessions = makeSessionMachines(sql)
  const { requireMachine } = makeWorkflowRows(sql)

  const once = <A, I, E, R, E2 = never, R2 = never>(
    operation: string,
    response: Schema.Codec<A, I>,
    scoped: { readonly scope: string; readonly key: string },
    authorize: Effect.Effect<void, StoreError> | undefined,
    write: Effect.Effect<A, E, R>,
    permit?: Effect.Effect<void, E2, R2>
  ) => {
    const json = Schema.fromJsonString(response)
    return Effect.gen(function* () {
      // Registered first, so that a retry wakes the feed too: should the
      // first call's wake have been lost, a subscriber still reads on.
      // It runs only once the transaction has committed, even if
      // releasing the connection then fails.
      yield* sql.afterCommit(feed.wake)
      if (authorize !== undefined) yield* authorize
      if (permit !== undefined) yield* permit
      const found = yield* findKey(scoped)
      if (Option.isSome(found)) {
        if (found.value.operation !== operation) {
          return yield* new IdempotencyKeyReused({ operation: found.value.operation })
        }
        return yield* Schema.decodeEffect(json)(found.value.response)
      }
      const value = yield* write
      yield* insertKey({
        ...scoped,
        operation,
        response: yield* Schema.encodeEffect(json)(value)
      })
      return value
    }).pipe(committed, Effect.uninterruptible, Effect.withSpan(`${service}.${operation}`))
  }

  const keyed = <A, I, E, R>(
    operation: string,
    response: Schema.Codec<A, I>,
    { scope, key, authorize }: Idempotency,
    write: Effect.Effect<A, E, R>,
    permit?: Effect.Effect<void, E, R>
  ) => once(operation, response, { scope: scopeName(scope), key }, authorize, write, permit)

  /** For a session of the connection's machine: one no machine has yet becomes its. */
  const keyedForSession = <A, I, E, R>(
    operation: string,
    response: Schema.Codec<A, I>,
    { key, machine, authorize }: ManagerWrite,
    sessionId: SessionId,
    write: Effect.Effect<A, E, R>
  ) =>
    once(
      operation,
      response,
      { scope: `session:${sessionId}`, key },
      authorize,
      write,
      sessions.require(machine, sessionId)
    )

  /**
   * For an enabled workflow of the connection's machine, by the name of its
   * Agent Manager too. One not seen before is the machine's once `write` has
   * saved it.
   */
  const keyedForEnablement = <A, I, E, R>(
    operation: string,
    response: Schema.Codec<A, I>,
    { key, machine, authorize }: ManagerWrite,
    { enablementId, managerId }: Pick<Enablement, "enablementId" | "managerId">,
    write: Effect.Effect<A, E, R>
  ) =>
    once(
      operation,
      response,
      { scope: `enablement:${enablementId}:${managerId}`, key },
      authorize,
      write,
      requireMachine(machine, enablementId)
    )

  const unkeyed = <A, E, R>(operation: string, write: Effect.Effect<A, E, R>) =>
    sql
      .afterCommit(feed.wake)
      .pipe(
        Effect.andThen(write),
        committed,
        Effect.uninterruptible,
        Effect.withSpan(`${service}.${operation}`)
      )

  return { keyed, keyedForSession, keyedForEnablement, unkeyed }
}
