import { assert, it } from "@effect/vitest"
import { maxDescription, offeredModel } from "./AgentModels.ts"

const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6"

it("passes on a model's id and name as they are, also when they name an account", () => {
  // The id is what a session is given: cut or masked, it would choose nothing.
  assert.deepStrictEqual(offeredModel({ id: arn }), { id: arn, name: arn })
  assert.deepStrictEqual(offeredModel({ id: arn, displayName: "  Ours, in Virginia " }), {
    id: arn,
    name: "Ours, in Virginia"
  })
  assert.deepStrictEqual(offeredModel({ id: "opus", displayName: "", description: null }), {
    id: "opus",
    name: "opus"
  })
})

it("passes on no more of a description than a picker shows", () => {
  const short = "For everyday work."
  assert.strictEqual(offeredModel({ id: "sonnet", description: ` ${short} ` }).description, short)
  assert.strictEqual(offeredModel({ id: "sonnet", description: "   " }).description, undefined)

  const long = "word ".repeat(100)
  const { description = "" } = offeredModel({ id: "sonnet", description: long })
  assert.ok(description.length <= maxDescription)
  assert.ok(description.endsWith("word…"))
  assert.ok(long.startsWith(description.slice(0, -1)))
})

it("cuts a description between characters, never inside one", () => {
  // An emoji is two UTF-16 code units; the cut falls between them.
  const long = `${"a".repeat(maxDescription - 2)}😀 and more`
  const { description = "" } = offeredModel({ id: "sonnet", description: long })
  assert.ok(description.length <= maxDescription)
  assert.ok(description.isWellFormed())
  assert.strictEqual(description, `${"a".repeat(maxDescription - 2)}…`)
})

it("marks only the model that the agent says is its default", () => {
  assert.strictEqual(offeredModel({ id: "a", isDefault: true }).isDefault, true)
  for (const isDefault of [false, null, undefined])
    assert.ok(!("isDefault" in offeredModel({ id: "a", isDefault })))
})
