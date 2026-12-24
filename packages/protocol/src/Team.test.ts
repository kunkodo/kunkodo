import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { ChangeEnvelope } from "./Change.ts"
import { Enrollment, MachineCredential } from "./Team.ts"
import { InvitationId, MachineId, ManagerId, MemberId } from "./Ids.ts"
import { assertRoundTrip } from "./test/SchemaAssertions.ts"

it.effect("round-trips enrolment and public team changes without credentials", () =>
  Effect.gen(function* () {
    const machineId = MachineId.make("01a27717-87aa-78f6-b04f-0728457e899e")
    const memberId = MemberId.make("01a27717-87aa-78f6-b04f-0728457e899f")
    const managerId = ManagerId.make("manager-a")
    yield* assertRoundTrip(Enrollment, { code: "A".repeat(22), label: "Laptop", managerId })
    yield* assertRoundTrip(MachineCredential, { machineId, secret: "A".repeat(43) })
    yield* assertRoundTrip(ChangeEnvelope, {
      cursor: 1,
      timestamp: 1,
      change: { type: "member", member: { id: memberId, name: "Ada", role: "admin", created: 1 } }
    })
    const machine = { id: machineId, memberId, managerId, label: "Laptop", created: 1, revoked: 2 }
    yield* assertRoundTrip(ChangeEnvelope, {
      cursor: 2,
      timestamp: 2,
      change: { type: "machine", machine }
    })
    const invitation = {
      id: InvitationId.make("01a27717-87aa-78f6-b04f-0728457e899a"),
      name: "Ada",
      role: "admin" as const,
      created: 0,
      expires: 86_400_000
    }
    yield* assertRoundTrip(ChangeEnvelope, {
      cursor: 3,
      timestamp: 2,
      change: { type: "invitation", invitation }
    })
    const encode = Schema.encodeEffect(Schema.fromJsonString(ChangeEnvelope))
    const json = yield* encode({ cursor: 4, timestamp: 2, change: { type: "machine", machine } })
    assert.notInclude(json, "secret")
  })
)
