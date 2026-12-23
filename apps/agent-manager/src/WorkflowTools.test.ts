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
  refusedDefinition,
  showDefinition,
  showStep
} from "./WorkflowTools.ts"
import { maxAnswerBytes } from "./ToolAnswers.ts"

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
    assert.isBelow(text.length, maxAnswerBytes)
    assert.include(text, "- and 980 more")
    // In bytes, as Codex counts: fewer problems, and never none.
    const wide = refusedDefinition(Array.from({ length: 20 }, () => "\u4e2d".repeat(500)))
    assert.isAtMost(Buffer.byteLength(wide), maxAnswerBytes)
    assert.match(wide, /- and \d+ more, once these are changed$/)
  })
})

const idsOf = ({ workflows }: ReturnType<typeof libraryPage>) => workflows.map(({ id }) => id)

describe("a page of the library", () => {
  it("is in the order they were made, and says how to go on only when there is more", () => {
    const full = Array.from({ length: libraryPageSize }, (_, n) => workflow(`w${n}`, n))
    assert.deepStrictEqual(libraryPage([]), { workflows: [] })
    assert.notProperty(libraryPage(full), "next")
    const page = libraryPage([workflow("a", 99), ...full.toReversed()])
    assert.deepStrictEqual(
      idsOf(page),
      full.map(({ id }) => id)
    )
    assert.strictEqual(page.next, full.at(-1)?.id)
    assert.deepStrictEqual(idsOf(libraryPage([workflow("a", 99), ...full], page.next)), [
      workflow("a", 99).id
    ])
  })
})

describe("a definition as it is shown", () => {
  const { trigger } = exampleDefinition

  it("is whole where it fits", () => {
    const { steps } = exampleDefinition
    assert.deepStrictEqual<unknown>(showDefinition({}, { trigger, steps }), {
      whole: true,
      definition: { trigger, steps }
    })
    assert.deepStrictEqual<unknown>(showStep({}, steps[0]!), { step: steps[0] })
  })

  it("bounds a step of a later version, whatever is in it", () => {
    const later = { type: "wait", id: "pause", list: Array.from({ length: 5000 }, () => "a b c") }
    const json = JSON.stringify(later)
    const cut = { id: "pause", type: "wait", cut: json.slice(0, 200), length: json.length }
    assert.deepStrictEqual<unknown>(showStep({}, later), { step: cut })
    assert.deepStrictEqual(showDefinition({}, { trigger: later, steps: [later] }), {
      whole: false,
      outline: { trigger: cut, stepCount: 1, shownSteps: [{ index: 0, step: cut }] }
    })
  })

  it("never cuts a text inside a character, and ends past its end", () => {
    const long = { id: "a", type: "agent", prompt: `x${"\u{1f600}".repeat(9000)}` }
    const shown = showStep({}, long)
    assert("text" in shown)
    assert.isTrue(shown.text.part.isWellFormed())
    assert.isTrue(JSON.stringify(shown.step).isWellFormed())
    assert.deepStrictEqual<unknown>(showStep({}, long, 50_000), {
      step: shown.step,
      text: { from: 50_000, part: "", length: long.prompt.length }
    })
  })
})
