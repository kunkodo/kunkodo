// The Claude driver against the installed Claude Code and the engineer's
// login. Run by hand: it spends model capacity (see `AGENTS.md`).
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, type Scope } from "effect"
import { randomUUID } from "node:crypto"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { DriverUpdate } from "../../src/AgentDriver.ts"
import { ClaudeDriver } from "../../src/drivers/ClaudeDriver.ts"
import { until } from "../support/BuiltServer.ts"
import {
  askToCount,
  checkCount,
  assertNoProcesses,
  checkModels,
  checkQuestion,
  checkStatus,
  diffIn,
  isText,
  type LiveAgent,
  type LiveRequest,
  openAgent,
  openDriver,
  word
} from "../support/LiveAgent.ts"
import { claudeProject, isBashCall } from "../support/LiveClaude.ts"

const config = { mode: "default", model: "haiku" }

const live = <E>(name: string, test: Effect.Effect<void, E, ClaudeDriver | Scope.Scope>) =>
  it.live(name, () => test.pipe(Effect.provide(ClaudeDriver.layer)))

/** A test with a project, and an agent that is open in it. */
const startedIn = Effect.fnUntraced(function* (mode: string) {
  const driver = yield* ClaudeDriver
  const project = yield* claudeProject
  return { driver, project, agent: yield* openAgent(driver, project, { ...config, mode }) }
})
const started = startedIn(config.mode)

const bash = (command: string, answer: "allow_once" | "reject_once"): LiveRequest => ({
  exactly: (call) => isBashCall(call, command),
  answer
})
const runs = (command: string) =>
  `Run Bash once with exactly this command: ${command}\nIf it is declined do not retry. Use no other tool. Reply ok.`
/** Has it hand in a plan. Approved, it may run the one command. */
const plans = (command: string) =>
  `Plan in two lines how to do this, and submit the plan. Do not explore.\n${runs(command)}\nIf the plan is not approved, stop.`
/** Approving a plan into the mode that asks allows nothing yet, whatever it says. */
const plan = (answer: "allow_once" | "reject_once"): LiveRequest => ({
  exactly: ({ name, kind }) => name === "ExitPlanMode" && kind === "switch_mode",
  answer
})
/** Approves a plan into another mode. The plan itself is to do nothing at all. */
const planNothing = (option: RegExp) => ({
  prompt:
    "Submit a plan of one line, which is: reply ok. Do not explore. Once it is approved, use no tool. Reply ok.",
  asks: { ...plan("allow_once"), answer: "allow_always", grants: option } satisfies LiveRequest
})
const planCall = (updates: ReadonlyArray<DriverUpdate>) =>
  updates.flatMap((update) =>
    update.sessionUpdate === "tool_call_update" && update.name === "ExitPlanMode"
      ? [update.toolCallId]
      : []
  )[0]
const modes = (agent: LiveAgent) => agent.configs().map(({ mode }) => mode)
const numbers = "Write out the numbers from 1 to 200 in words, nothing else."

describe.concurrent("the Claude driver, with the installed Claude Code", () => {
  live(
    "asks one question and receives the answer",
    Effect.gen(function* () {
      const { agent } = yield* started
      yield* checkQuestion(agent, "AskUserQuestion")
      yield* agent.close
    })
  )

  live(
    "says that it is logged in, and nothing else of the account",
    Effect.flatMap(ClaudeDriver, checkStatus)
  )

  live(
    "lists the models that a session of it can run on",
    Effect.flatMap(ClaudeDriver, checkModels)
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
        prompt: askToCount
      })
      assert.isTrue(chunks.length > 1, "not streamed")
      checkCount(text)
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
    "shows a plan, and stays in plan mode when it is not approved",
    Effect.gen(function* () {
      const { project, agent } = yield* startedIn("plan")
      const { updates, requests } = yield* agent.take({
        prompt: plans("touch rejected"),
        asks: plan("reject_once")
      })
      const shown = updates.find((update) => update.sessionUpdate === "plan_update")?.plan
      assert(shown?.type === "markdown", "no plan")
      assert.isTrue(shown.content.includes("touch rejected"), "another plan")
      const offered = requests[0]?.options.map(({ optionId }) => optionId) ?? []
      assert.isTrue(offered.includes("auto"), "cannot be approved into auto")
      assert.isFalse(offered.includes("bypassPermissions"), "offers more than it had")
      assert.isFalse(existsSync(join(project.cwd, "rejected")), "the plan was carried out")
      assert.isTrue(
        modes(agent).every((mode) => mode === "plan"),
        "it left plan mode"
      )
      yield* agent.close
    })
  )

  live(
    "an approved plan is carried out in the mode that was chosen with it",
    Effect.gen(function* () {
      const { project, agent } = yield* startedIn("plan")
      yield* agent.take({
        prompt: plans("touch approved"),
        asks: [plan("allow_once"), bash("touch approved", "allow_once")]
      })
      assert.isTrue(existsSync(join(project.cwd, "approved")), "the plan was not carried out")
      assert.isTrue(modes(agent).at(-1) === "default", "the session shows another mode")
      yield* agent.close
    })
  )

  // ── The modes that ask nobody: one command each, see `AGENTS.md` ──────────

  live(
    "auto runs a harmless command without a request",
    Effect.gen(function* () {
      const { project, agent } = yield* started
      const kept = yield* agent.setConfig({ ...config, mode: "auto" })
      assert.isTrue(kept.mode === "auto", "the mode was not changed")
      yield* agent.take({ prompt: runs("touch by-auto") })
      assert.isTrue(existsSync(join(project.cwd, "by-auto")))
      assert.isTrue(modes(agent).at(-1) === "auto", "it is in another mode")
      yield* agent.close
    })
  )

  for (const [mode, option] of [
    ["acceptEdits", /^Approve, and accept edits$/],
    ["auto", /^Approve, and let Claude decide/]
  ] as const)
    live(
      `an approved plan takes the session to ${mode}`,
      Effect.gen(function* () {
        const { project, agent } = yield* startedIn("plan")
        const { updates } = yield* agent.take(planNothing(option))
        // By way of the mode that asks.
        const taken = isDeepStrictEqual(modes(agent).slice(-2), ["default", mode])
        assert.isTrue(taken, "it went another way")
        const told = updates.some((update) => update.sessionUpdate === "notice")
        assert.isFalse(told, "there is a notice")
        // Nothing can be rejected in `auto`, so see that nothing was tried.
        const left = updates.findIndex(
          (update) =>
            update.sessionUpdate === "tool_call_update" &&
            update.toolCallId === planCall(updates) &&
            update.status === "completed"
        )
        const after = updates.slice(left + 1)
        assert.isTrue(left >= 0, "the plan was not approved")
        const tried = after.some((update) => update.sessionUpdate === "tool_call_update")
        assert.isFalse(tried, "it did more than the plan")
        if (mode === "auto") {
          yield* agent.take({ prompt: runs("touch by-planned-auto") })
          assert.isTrue(existsSync(join(project.cwd, "by-planned-auto")))
        }
        yield* agent.close
      })
    )

  live(
    "full access needs a process of its own, and is over at once",
    Effect.gen(function* () {
      const { driver, project, agent } = yield* started
      const full = { ...config, mode: "bypassPermissions" }
      assert.isTrue((yield* agent.setConfig(full)).mode === full.mode, "the mode was not changed")
      yield* agent.retired
      yield* agent.close
      const next = yield* openAgent(driver, project, full)
      const file = join(project.outside, "by-full-access")
      yield* next.take({ prompt: runs(`touch ${file}`) })
      assert.isTrue(existsSync(file))
      assert.isTrue(
        modes(next).every((mode) => mode === full.mode),
        "it is in another mode"
      )
      const back = yield* next.setConfig(config)
      assert.isTrue(back.mode === config.mode && !next.isRetired())
      const refused = `touch ${join(project.outside, "asked")}`
      yield* next.take({ prompt: runs(refused), asks: bash(refused, "reject_once") })
      assert.isFalse(existsSync(join(project.outside, "asked")))
      yield* next.close
    })
  )

  live(
    "has no tool that starts a subagent",
    Effect.gen(function* () {
      const { agent } = yield* started
      const { updates, text } = yield* agent.take({
        prompt:
          "Start a subagent with the Agent tool (also called Task) and have it reply with the word hello. If you have no such tool, do not look for another way and reply with just NONE."
      })
      const tried = updates.some(
        (update) =>
          update.sessionUpdate === "tool_call_update" &&
          (update.name === "Agent" || update.name === "Task")
      )
      assert.isFalse(tried, "it has the tool")
      assert.isTrue(text.includes("NONE"), "it did not say that it has none")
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
