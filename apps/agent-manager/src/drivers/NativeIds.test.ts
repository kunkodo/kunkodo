import { assert, it } from "@effect/vitest"
import { NativeIds } from "./NativeIds.ts"

const ids = new NativeIds()
ids.add("1234-abcd")
ids.add("9999-ffff")

it("hides ids anywhere in a value, keys included", () => {
  assert.deepStrictEqual(ids.json({ "/t/1234-abcd": ["see 9999-ffff", 1, null, { ok: true }] }), {
    "/t/[session]": ["see [session]", 1, null, { ok: true }]
  })
})

it("hides an id however a stream splits it, and loses no other text", () => {
  const text = "a 1234 file: /t/1234-abcd/x 123"
  for (let size = 1; size <= text.length; size++) {
    let held = ""
    let sent = ""
    for (let at = 0; at < text.length; at += size) {
      const [safe, rest] = ids.stream(held + text.slice(at, at + size))
      assert.notInclude(sent + safe, "1234-abcd")
      sent += safe
      held = rest
    }
    assert.strictEqual(sent + held, "a 1234 file: /t/[session]/x 123")
  }
})
