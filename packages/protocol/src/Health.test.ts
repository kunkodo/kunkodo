import { describe, it } from "@effect/vitest"
import { assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import { HealthStatus } from "./Health.ts"

describe("HealthStatus", () => {
  it.effect("round-trips through JSON", () =>
    assertRoundTrip(HealthStatus, { status: "ok", version: "1.2.3" })
  )

  it.effect("rejects a status other than ok", () =>
    assertRejected(HealthStatus, { status: "down", version: "1.2.3" })
  )
})
