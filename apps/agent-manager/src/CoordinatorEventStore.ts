import { ChangeCursor, SessionId, type StoreError } from "@kunkodo/protocol"
import { Context, Effect, Layer, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

export class CoordinatorEventStore extends Context.Service<
  CoordinatorEventStore,
  {
    readonly cursor: Effect.Effect<number, StoreError>
    advance(cursor: number): Effect.Effect<void, StoreError>
    readonly closedSessions: Effect.Effect<ReadonlyArray<SessionId>, StoreError>
  }
>()("kunkodo/agent-manager/CoordinatorEventStore") {
  static readonly layer = Layer.effect(
    CoordinatorEventStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const read = SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ cursor: Schema.Natural }),
        execute: () => sql`SELECT cursor FROM coordinator_events WHERE id = 1`
      })
      const advance = SqlSchema.void({
        Request: ChangeCursor,
        execute: (cursor) =>
          sql`UPDATE coordinator_events SET cursor = MAX(cursor, ${cursor}) WHERE id = 1`
      })
      const closedSessions = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ id: SessionId }),
        execute: () => sql`SELECT id FROM sessions WHERE closed_at IS NOT NULL ORDER BY id`
      })
      return CoordinatorEventStore.of({
        cursor: read(undefined).pipe(
          Effect.map(({ cursor }) => cursor),
          Effect.catchTag("NoSuchElementError", Effect.die),
          Effect.catchTags(storeFailures("CoordinatorEventStore.cursor"))
        ),
        advance: (cursor) =>
          advance(cursor).pipe(Effect.catchTags(storeFailures("CoordinatorEventStore.advance"))),
        closedSessions: closedSessions(undefined).pipe(
          Effect.map((rows) => rows.map(({ id }) => id)),
          Effect.catchTags(storeFailures("CoordinatorEventStore.closedSessions"))
        )
      })
    })
  )
}
