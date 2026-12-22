import { assert, describe, it } from "@effect/vitest"
import { kunkodoApproval } from "./AgentMcp.ts"

const ask = (input: unknown) => kunkodoApproval("write_workflow", input)

describe("what the engineer is asked before a workflow is saved", () => {
  const runsNothing =
    "Saving it runs nothing. It runs only once you enable it on the Workflows page."

  it("names the workflow and the version it changes, and says that saving runs nothing", () => {
    assert.deepStrictEqual(ask({ name: "Review decisions", definition: {} }), {
      title: "Save a workflow in the library?",
      description: `The agent wrote a new workflow: Review decisions\n\n${runsNothing}`
    })
    assert.strictEqual(
      ask({ name: "Review decisions", definition: {}, basedOn: { workflowId: "w", version: 2 } })
        ?.description,
      `The agent changed version 2 of a workflow: Review decisions\n\n${runsNothing}`
    )
  })

  // Asked before the MCP server has checked what the agent sent.
  it("shows no version that is not one", () => {
    for (const version of [
      { toString: "oops" },
      "2".repeat(15_000),
      -1,
      1.5,
      null,
      ["2"],
      Object.create(null)
    ])
      assert.strictEqual(
        ask({ name: "Review decisions", basedOn: { workflowId: "w", version } })?.description,
        `The agent changed a workflow: Review decisions\n\n${runsNothing}`
      )
    assert.include(ask({ basedOn: "x".repeat(15_000) })?.description, "changed a workflow.")
  })

  it("asks whatever the agent sent", () => {
    for (const input of [null, "text", { name: 1 }, { name: " " }])
      assert.strictEqual(
        ask(input)?.description,
        `The agent wrote a new workflow.\n\n${runsNothing}`
      )
    assert.isBelow(ask({ name: "n".repeat(10_000) })?.description.length ?? 0, 300)
  })
})
