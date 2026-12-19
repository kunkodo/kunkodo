import { AgentKind, type StoreError, Timestamp } from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

/**
 * What the engineer chose for the new sessions of each agent, in place of the
 * driver's own default, in the Agent Manager's database. Only the mode so far.
 *
 * It keeps whatever it is given. Whether a driver still offers the mode is the
 * caller's to check, when it is set and again each time it is used: a driver
 * of a later version may no longer have it.
 */
export class AgentDefaultsStore extends Context.Service<
  AgentDefaultsStore,
  {
    /** The engineer's choice for the agent, or none when they made none. */
    mode(agent: AgentKind): Effect.Effect<Option.Option<string>, StoreError>
    /** Replaces the choice for the agent, and returns it as it is stored. */
    setMode(agent: AgentKind, mode: string): Effect.Effect<string, StoreError>
  }
>()("kunkodo/agent-manager/AgentDefaultsStore") {
  static readonly layer = Layer.effect(
    AgentDefaultsStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const Chosen = Schema.Struct({ mode: Schema.NonEmptyString })

      const find = SqlSchema.findOneOption({
        Request: AgentKind,
        Result: Chosen,
        execute: (agent) => sql`SELECT mode FROM agent_defaults WHERE agent = ${agent}`
      })

      // Returns the row as stored, in the one statement that writes it.
      const upsert = SqlSchema.findOne({
        Request: Schema.Struct({ agent: AgentKind, mode: Schema.NonEmptyString, at: Timestamp }),
        Result: Chosen,
        execute: ({ agent, mode, at }) =>
          sql`
            INSERT INTO agent_defaults (agent, mode, updated_at) VALUES (${agent}, ${mode}, ${at})
            ON CONFLICT (agent) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at
            RETURNING mode
          `
      })

      const mode = Effect.fn("AgentDefaultsStore.mode")(
        function* (agent: AgentKind) {
          return Option.map(yield* find(agent), (row) => row.mode)
        },
        Effect.catchTags(storeFailures("AgentDefaultsStore.mode"))
      )

      const setMode = Effect.fn("AgentDefaultsStore.setMode")(
        function* (agent: AgentKind, chosen: string) {
          const stored = yield* upsert({ agent, mode: chosen, at: yield* Clock.currentTimeMillis })
          return stored.mode
        },
        // An upsert that succeeds returns its row.
        Effect.catchTag("NoSuchElementError", Effect.die),
        Effect.catchTags(storeFailures("AgentDefaultsStore.setMode"))
      )

      return AgentDefaultsStore.of({ mode, setMode })
    })
  )
}
