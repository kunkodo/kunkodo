// The Claude driver against the installed Claude Code and the engineer's
// login. Run by hand: it spends model capacity (see `AGENTS.md`).
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, type Scope } from "effect"
import { randomUUID } from "node:crypto"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { ClaudeDriver } from "../../src/drivers/ClaudeDriver.ts"
import { until } from "../support/BuiltServer.ts"
import {
  assertNoProcesses,
  checkStatus,
  diffIn,
  isText,
  type LiveRequest,
  oneToSixty,
  openAgent,
  openDriver,
  word
} from "../support/LiveAgent.ts"
import { claudeProject, isBashCall } from "../support/LiveClaude.ts"

const config = { mode: "default", model: "haiku" }

const live = <E>(name: string, test: Effect.Effect<void, E, ClaudeDriver | Scope.Scope>) =>
  it.live(name, () => test.pipe(Effect.provide(ClaudeDriver.layer)))

/** A test with a project, and an agent that is open in it. */
const started = Effect.gen(function* () {
  const driver = yield* ClaudeDriver
  const project = yield* claudeProject
  return { driver, project, agent: yield* openAgent(driver, project, config) }
})

const bash = (command: string, answer: "allow_once" | "reject_once"): LiveRequest => ({
  exactly: (call) => isBashCall(call, command),
  answer
})
const runs = (command: string) =>
  `Run Bash once with exactly this command: ${command}\nIf it is declined do not retry. Use no other tool. Reply ok.`
const numbers = "Write out the numbers from 1 to 200 in words, nothing else."

describe.concurrent("the Claude driver, with the installed Claude Code", () => {
  live(
    "says that it is logged in, and nothing else of the account",
    Effect.flatMap(ClaudeDriver, checkStatus)
  )

  live(
    "answers from the project's CLAUDE.md",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      const { text } = yield* agent.take({ prompt: "Reply with just the project codeword." })
      assert.isTrue(text.includes(project.codeword), "it did not say the codeword")
      yield* agent.close
    })
  )

  live(
    "streams an answer, nothing twice",
    Effect.gen(function* () {
      const { agent } = yield* started
      const { text, chunks } = yield* agent.take({
        prompt: "Reply with the numbers 1 to 60 separated by spaces, nothing else."
      })
      assert.isTrue(chunks.length > 1, "not streamed")
      assert.isTrue(text.trim() === oneToSixty, "text missing or repeated")
      yield* agent.close
    })
  )

  live(
    "allow once runs the command",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      yield* agent.take({ prompt: runs("touch once"), asks: bash("touch once", "allow_once") })
      assert.isTrue(existsSync(join(project.cwd, "once")))
      yield* agent.close
    })
  )

  live(
    "reject once does not",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      yield* agent.take({ prompt: runs("touch denied"), asks: bash("touch denied", "reject_once") })
      assert.isFalse(existsSync(join(project.cwd, "denied")))
      yield* agent.close
    })
  )

  live(
    "allow always holds for a second call, and is written nowhere",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      const file = join(project.cwd, "always")
      yield* agent.take({
        prompt: runs("touch always"),
        asks: {
          exactly: (call) => isBashCall(call, "touch always"),
          answer: "allow_always",
          // This allows later calls too, which no other test does. So the rule
          // has to be about this command. The CLI may offer it with a wildcard
          // for arguments: it ends with the session, whose folder is temporary.
          grants: /^Allow Bash\(touch always(:\*| \*)?\) for this session$/
        }
      })
      assert.isTrue(existsSync(file))
      rmSync(file)
      yield* agent.take({ prompt: runs("touch always") })
      assert.isTrue(existsSync(file))
      yield* agent.close
    })
  )

  live(
    "shows a written file as a diff",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      const path = join(project.cwd, "hello.txt")
      const { updates } = yield* agent.take({
        prompt: "Use the Write tool to create hello.txt with the content hello. Reply ok.",
        asks: {
          exactly: ({ name, rawInput }) =>
            name === "Write" &&
            typeof rawInput === "object" &&
            rawInput !== null &&
            "file_path" in rawInput &&
            rawInput.file_path === path &&
            (rawInput.content === "hello" || rawInput.content === "hello\n"),
          answer: "allow_once"
        }
      })
      const diff = diffIn(updates)
      assert.isTrue(isDeepStrictEqual(diff?.changes, [{ operation: "add", path }]), "no diff")
      assert.isTrue(diff?.patch?.text.includes("+hello"), "no patch")
      yield* agent.close
    })
  )

  live(
    "shows a plan, and does not approve it",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      yield* agent.setConfig({ ...config, mode: "plan" })
      const { updates } = yield* agent.take({
        prompt:
          "Plan in two lines how to create plan.txt holding hi. Do not explore. Submit the plan."
      })
      const plan = updates.find((update) => update.sessionUpdate === "plan_update")?.plan
      assert(plan?.type === "markdown", "no plan")
      assert.isTrue(plan.content.includes("plan.txt"), "another plan")
      assert.isFalse(existsSync(join(project.cwd, "plan.txt")), "the plan was carried out")
      yield* agent.close
    })
  )

  for (const [when, interrupt] of [
    ["at once", "start"],
    ["in the middle of its answer", isText]
  ] as const)
    live(
      `stops when it is interrupted ${when}, and takes another prompt`,
      Effect.gen(function* () {
        const { agent } = yield* started
        const { text } = yield* agent.take({ prompt: numbers, interrupt })
        assert.isFalse(/two hundred/i.test(text), "the turn ran to its end")
        const next = word()
        const answer = yield* agent.take({ prompt: `Reply with just this word: ${next}` })
        assert.isTrue(answer.text.includes(next), "it did not answer the next prompt")
        yield* agent.close
      })
    )

  live(
    "an interrupt withdraws an open permission request",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      const { withdrawn } = yield* agent.take({
        prompt: runs("touch never"),
        asks: bash("touch never", "reject_once"),
        interrupt: "request"
      })
      assert.strictEqual(withdrawn, 1)
      assert.isFalse(existsSync(join(project.cwd, "never")), "the command ran")
      yield* agent.close
    })
  )

  live(
    "closing ends a command that has detached itself",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      const mark = word()
      const command = `nohup node -e "setTimeout(() => {}, 600000)" ${mark} >/dev/null 2>&1 & echo started`
      yield* agent.take({ prompt: runs(command), asks: bash(command, "allow_once") })
      const detached = project.processes().filter((found) => found.command.endsWith(` ${mark}`))
      assert.isTrue(detached.length === 1, "it is not running")
      yield* agent.close
    })
  )

  live(
    "a new process resumes the session, and gets a notice",
    Effect.gen(function* () {
      const { driver, project, agent } = yield* started
      const [code, notice] = [word(), word()]
      yield* agent.take({
        prompt: `The code is ${code}. I will ask you for it later. Use no tools. Reply ok.`
      })
      yield* agent.close
      const next = yield* openAgent(driver, project, config, agent.nativeSessionId())
      const { text } = yield* next.take({
        prompt: "Use no tools. Reply with two words: the code, and the word of the day.",
        context: `The word of the day is ${notice}.`
      })
      assert.isTrue(text.includes(code), "the earlier turn is forgotten")
      assert.isTrue(text.includes(notice), "the notice did not arrive")
      yield* next.close
    })
  )

  live(
    "giving up while it opens leaves nothing running",
    Effect.gen(function* () {
      const driver = yield* ClaudeDriver
      const project = yield* claudeProject
      const { sessionId, cwd, processes } = project
      const opening = yield* openDriver(driver, { sessionId, cwd, config }).pipe(
        Effect.andThen(Effect.never),
        Effect.scoped,
        Effect.forkChild
      )
      yield* Effect.raceFirst(
        Fiber.join(opening),
        until(() => processes().length > 0)
      )
      assert.isTrue(processes().length > 0)
      yield* Fiber.interrupt(opening)
      assertNoProcesses(project)
      project.checkSettings(new Set())
    })
  )
})

// On its own: the driver looks through the folders of all projects, and cannot
// tell when one goes away meanwhile, as they do when the tests above clean up.
describe("the Claude driver, with nothing else running", () => {
  live(
    "a session that is gone is lost",
    Effect.gen(function* () {
      const driver = yield* ClaudeDriver
      const project = yield* claudeProject
      const { sessionId, cwd } = project
      const error = yield* openDriver(driver, {
        sessionId,
        cwd,
        config,
        nativeSessionId: randomUUID()
      }).pipe(Effect.scoped, Effect.flip)
      assert.strictEqual(error._tag, "AgentSessionLost")
      assertNoProcesses(project)
    })
  )
})
