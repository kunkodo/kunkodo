import {
  type Author,
  type EnablementId,
  IdempotencyKeyReused,
  type IdempotencyKey,
  type ManagerId,
  type MemberId,
  type StoreError,
  type SessionId
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import type { ChangeFeed } from "./ChangeFeed.ts"
import { ownTransaction } from "./ChangeLog.ts"

/**
 * Where an idempotency key belongs: a member's writes through the client
 * group, or those made for one session or one enabled workflow through the
 * Agent Manager's: an enabled workflow's by the Agent Manager that names it
 * too, so that no other gets its answers.
 */
export type KeyScope =
  | { readonly member: MemberId }
  // The old scope is used by migration fixtures for writes made before members.
  | { readonly client: true }
  | { readonly session: SessionId }
  | { readonly enablement: EnablementId; readonly managerId: ManagerId }

export interface Idempotency {
  readonly scope: KeyScope
  readonly key: IdempotencyKey
  readonly authorize?: Effect.Effect<void, StoreError>
}

/** The store reads a member's author name inside the transaction that uses it. */
export type WriteAuthor = Author | Effect.Effect<Author, StoreError>

export const resolveAuthor = (author: WriteAuthor) =>
  Effect.isEffect(author) ? author : Effect.succeed(author)

const scopeName = (scope: KeyScope) =>
  "session" in scope
    ? `session:${scope.session}`
    : "enablement" in scope
      ? `enablement:${scope.enablement}:${scope.managerId}`
      : "member" in scope
        ? `member:${scope.member}`
        : "client"

/**
 * How the stores write (workstream-coordinator-core 0012): each write in a
 * transaction of its own, with the log locked, waking the feed once it is
 * committed. `keyed` runs a write once per idempotency key, and a retry
 * decodes what the first call answered; `unkeyed` is for the Coordinator's
 * own writes, which no client retries.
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

  const keyed = <A, I, E, R>(
    operation: string,
    response: Schema.Codec<A, I>,
    { scope, key, authorize }: Idempotency,
    write: Effect.Effect<A, E, R>,
    permit?: Effect.Effect<void, E, R>
  ) => {
    const json = Schema.fromJsonString(response)
    const scoped = { scope: scopeName(scope), key }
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

  const unkeyed = <A, E, R>(operation: string, write: Effect.Effect<A, E, R>) =>
    sql
      .afterCommit(feed.wake)
      .pipe(
        Effect.andThen(write),
        committed,
        Effect.uninterruptible,
        Effect.withSpan(`${service}.${operation}`)
      )

  return { keyed, unkeyed }
}
