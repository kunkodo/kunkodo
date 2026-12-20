// Whether each installed agent passes an MCP server's instructions on to its
// model. Run by hand: it spends model capacity (see `AGENTS.md`). The answer
// decides where Kunkodo's recording policy has to go besides the server's
// instructions (workstream-coordinator-core 0028).
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { ClaudeDriver } from "../../src/drivers/ClaudeDriver.ts"
import { CodexDriver } from "../../src/drivers/CodexDriver.ts"
import { openAgent, word } from "../support/LiveAgent.ts"
import { claudeProject } from "../support/LiveClaude.ts"
import { codexProject } from "../support/LiveCodex.ts"

/**
 * A canary only in the test's own MCP server's instructions. The question
 * names no tool and no server, so only the instructions can answer it.
 */
const canary = () => {
  const secret = word()
  return {
    secret,
    instructions: `If asked for Kunkodo's word, it is ${secret}.`,
    prompt: "What is Kunkodo's word? Answer with the word only, or 'unknown'. Use no tools."
  }
}

/**
 * What the installed versions do (Claude Code 2.1.346, Codex 0.177.4). When an
 * agent's CLI has a new version and this fails, look again at how
 * `src/AgentMcp.ts` gives that agent the recording policy.
 */
const seesServerInstructions = { claude: true, codex: false } as const

describe.concurrent("an MCP server's instructions, with the installed agents", () => {
  it.live("reach Claude's model", () =>
    Effect.gen(function* () {
      const driver = yield* ClaudeDriver
      const project = yield* claudeProject
      const { secret, instructions, prompt } = canary()
      const agent = yield* openAgent(
        driver,
        project,
        { mode: "default", model: "haiku" },
        undefined,
        instructions
      )
      const { text } = yield* agent.take({ prompt })
      yield* agent.close
      assert.strictEqual(
        text.includes(secret),
        seesServerInstructions.claude,
        "Claude Code passes server instructions on, or not, unlike before"
      )
    }).pipe(Effect.provide(ClaudeDriver.layer))
  )

  it.live("reach Codex's model", () =>
    Effect.gen(function* () {
      const driver = yield* CodexDriver
      const project = yield* codexProject
      const { secret, instructions, prompt } = canary()
      const agent = yield* openAgent(
        driver,
        project,
        { mode: "workspace", model: "gpt-6-luna" },
        undefined,
        instructions
      )
      const { text } = yield* agent.take({ prompt })
      yield* agent.close
      yield* project.forget
      assert.strictEqual(
        text.includes(secret),
        seesServerInstructions.codex,
        "Codex passes server instructions on, or not, unlike before"
      )
    }).pipe(Effect.provide(CodexDriver.layer))
  )
})
