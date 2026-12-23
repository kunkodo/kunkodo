import { assert, describe, it } from "@effect/vitest"
import { workflowNameKey } from "./Workflow.ts"

describe("A workflow's name", () => {
  it("is the same in any case and however its accents are encoded", () => {
    assert.strictEqual(workflowNameKey("CAFE\u0301 review"), workflowNameKey("caf\u00e9 Review"))
    assert.notStrictEqual(workflowNameKey("a b"), workflowNameKey("ab"))
  })
})
