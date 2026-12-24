import type { Principal } from "@kunkodo/local-server"
import { MachineId, SessionId, SessionNotOnMachine } from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"

/**
 * The machine that a session or an enablement belongs to: an enrolled one, or
 * null for the Coordinator's own, whose programs prove its local token
 * (team-coordinator 0004, 0017).
 */
export const OwningMachine = Schema.NullOr(MachineId)
export type OwningMachine = typeof OwningMachine.Type

/** The machine that a connection proved: never one that a payload names. */
export const machineOf = (principal: Principal): OwningMachine =>
  principal.type === "machine" ? principal.machineId : null

/** Which machine each session belongs to, for the stores' writes, in their transactions. */
export const makeSessionMachines = (sql: SqlClient.SqlClient) => {
  const find = SqlSchema.findOneOption({
    Request: SessionId,
    Result: Schema.Struct({ machine: OwningMachine }),
    execute: (sessionId) =>
      sql`SELECT machine_id AS machine FROM session_machines WHERE session_id = ${sessionId}`
  })

  /** A session that no machine has is this one's from now on; any other stays whose it is. */
  const claim = SqlSchema.void({
    Request: Schema.Struct({ sessionId: SessionId, machine: OwningMachine }),
    execute: ({ sessionId, machine }) =>
      sql`
        INSERT INTO session_machines (session_id, machine_id) VALUES (${sessionId}, ${machine})
        ON CONFLICT (session_id) DO NOTHING
      `
  })

  return {
    owner: (sessionId: SessionId) =>
      find(sessionId).pipe(
        Effect.map((found) => Option.getOrUndefined(found)?.machine ?? undefined)
      ),
    claim: (sessionId: SessionId, machine: OwningMachine) => claim({ sessionId, machine }),
    /** Whether the session is the machine's. One that no machine has is nobody's. */
    has: Effect.fnUntraced(function* (machine: OwningMachine, sessionId: SessionId) {
      const found = yield* find(sessionId)
      return Option.isSome(found) && found.value.machine === machine
    }),
    /** Refuses a write for another machine's session. The first to name one has it. */
    require: Effect.fnUntraced(function* (machine: OwningMachine, sessionId: SessionId) {
      const found = yield* find(sessionId)
      if (Option.isNone(found)) return yield* claim({ sessionId, machine })
      if (found.value.machine !== machine) return yield* new SessionNotOnMachine({ sessionId })
    })
  }
}
