import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { CoordinatorHealth, HealthStatus, ManagerCoordinatorHealth } from "./Health.ts"
import { ChangeLogId } from "./Ids.ts"

describe("HealthStatus", () => {
  it.effect("round-trips through JSON", () =>
    assertRoundTrip(HealthStatus, { status: "ok", version: "1.2.3" })
  )

  it.effect("rejects a status other than ok", () =>
    assertRejected(HealthStatus, { status: "down", version: "1.2.3" })
  )
})

describe("CoordinatorHealth", () => {
  const changeLogId = ChangeLogId.make("01a2a399-c3c7-7787-936f-2593fcbeb267")

  it.effect("round-trips through JSON, with its change log or from before it", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(CoordinatorHealth, { status: "ok", version: "0.9.0", changeLogId })
      yield* assertRoundTrip(CoordinatorHealth, { status: "ok", version: "0.8.0" })
    })
  )

  it.effect("tells an Agent Manager the log's end and the time, which older ones leave out", () =>
    Effect.gen(function* () {
      const health = {
        status: "ok",
        version: "0.9.0",
        changeLogId,
        headCursor: 0,
        time: 1
      } as const
      yield* assertRoundTrip(ManagerCoordinatorHealth, health)
      yield* assertRoundTrip(ManagerCoordinatorHealth, { status: "ok", version: "0.8.0" })
    })
  )

  it.effect("is read by a client from before the change log's id", () =>
    Effect.gen(function* () {
      const read = Schema.decodeUnknownEffect(HealthStatus)
      assert.deepStrictEqual(yield* read({ status: "ok", version: "0.9.0", changeLogId }), {
        status: "ok",
        version: "0.9.0"
      })
    })
  )
})
