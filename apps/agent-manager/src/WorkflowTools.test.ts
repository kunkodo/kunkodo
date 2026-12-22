import { assert, describe, it } from "@effect/vitest"
import {
  agentEventKinds,
  readWorkflowDefinition,
  type Workflow,
  WorkflowId
} from "@kunkodo/protocol"
import { offeredModes as claudeModes } from "./drivers/ClaudeDriver.ts"
import { offeredModes as codexModes } from "./drivers/CodexDriver.ts"
import {
  definitionGuide,
  exampleDefinition,
  libraryPage,
  libraryPageSize,
  modeProblems,
  refusedDefinition
} from "./WorkflowTools.ts"

const between = (from: string, to: string) =>
  definitionGuide.slice(definitionGuide.indexOf(from), definitionGuide.indexOf(to))
const modesIn = (words: string) =>
  words
    .replace(/^for \w+:|\([^)]*\)|[.;]/g, "")
    .split(",")
    .map((mode) => mode.trim())
    .toSorted()
const step = (agent: string, mode: unknown) => ({ type: "agent", id: "a", agent, mode })
const modesOf = (agent: string) => (agent === "claude" ? ["default"] : undefined)
const workflow = (name: string, n: number): Workflow => ({
  id: WorkflowId.make(`01a29e15-8a34-7be1-a519-${String(n).padStart(12, "0")}`),
  name,
  latestVersion: 1,
  createdAt: 1,
  updatedAt: 1
})
const namesOf = ({ workflows }: ReturnType<typeof libraryPage>) => workflows.map(({ name }) => name)

describe("the guide to a definition", () => {
  it.effect("shows an example that is a workflow", () =>
    readWorkflowDefinition({ name: "Example", ...exampleDefinition })
  )

  it("names every trigger, event, step, mode, target and action", () => {
    for (const name of [
      "event",
      "decisions_written",
      "manual",
      "agent",
      "write",
      "branch",
      "trigger_item",
      "address",
      "comment",
      "labels",
      "state",
      "jira_transition",
      "end"
    ])
      assert.include(definitionGuide, `"${name}"`)
    for (const kind of agentEventKinds) assert.include(definitionGuide, kind)
    const [claude, codex] = [between("for claude:", "for codex:"), between("for codex:", '"model"')]
    assert.deepStrictEqual(modesIn(claude), claudeModes.map(({ id }) => id).toSorted())
    assert.deepStrictEqual(modesIn(codex), codexModes.map(({ id }) => id).toSorted())
  })

  // It is in every session of both agents.
  it("stays short", () => assert.isAtMost(definitionGuide.length, 4500))
})

describe("the modes of a workflow's agent steps", () => {
  it("are checked where the agent's are known", () => {
    assert.deepStrictEqual(
      modeProblems(
        { steps: [step("claude", "default"), step("claude", "workspace"), step("codex", "any")] },
        modesOf
      ),
      ['steps[1].mode: "workspace" is not a mode of claude. Its modes: default']
    )
  })

  it("leave what is no agent step to the Coordinator", () => {
    for (const definition of [
      {},
      { steps: "none" },
      { steps: [null, "a", step("claude", 1), step("gemini", "x"), { type: "write", mode: "x" }] }
    ])
      assert.deepStrictEqual(modeProblems(definition, modesOf), [])
  })
})

describe("a refusal", () => {
  it("names the first problems of however many there are", () => {
    const steps = Array.from({ length: 1000 }, () => step("claude", "x".repeat(1000)))
    const text = refusedDefinition(modeProblems({ steps }, modesOf))
    assert.include(text, "steps[19].mode")
    // Claude Code cuts the middle out of an error past some 11,000 characters.
    assert.isBelow(text.length, 11_000)
  })
})

describe("a page of the library", () => {
  it("is by name whatever its case, and goes on after a name that is gone", () => {
    const workflows = ["b", "C", "A"].map(workflow)
    assert.deepStrictEqual(namesOf(libraryPage(workflows)), ["A", "b", "C"])
    assert.deepStrictEqual(namesOf(libraryPage(workflows, "B")), ["C"])
    assert.deepStrictEqual(namesOf(libraryPage(workflows, "aa")), ["b", "C"])
    assert.deepStrictEqual(libraryPage([], "z"), { workflows: [] })
  })

  it("says how to go on only when there is more", () => {
    const full = Array.from({ length: libraryPageSize }, (_, n) =>
      workflow(String(n).padStart(3, "0"), n)
    )
    assert.notProperty(libraryPage(full), "next")
    assert.strictEqual(libraryPage([...full, workflow("zzz", 99)]).next, "049")
  })
})
