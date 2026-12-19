// The Codex driver against the installed Codex and the engineer's login. Run
// by hand: it spends model capacity (see `AGENTS.md`).
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, type Scope } from "effect"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { CodexDriver } from "../../src/drivers/CodexDriver.ts"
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
  type LiveTurn,
  openAgent,
  openDriver,
  word
} from "../support/LiveAgent.ts"
import { type CodexProject, codexProject, isShellCall } from "../support/LiveCodex.ts"

const config = { mode: "workspace", model: "gpt-6-luna" }

const live = <E>(name: string, test: Effect.Effect<void, E, CodexDriver | Scope.Scope>) =>
  it.live(name, () => test.pipe(Effect.provide(CodexDriver.layer)))

/** A test with a project, and an agent that is open in it. */
const started = Effect.fnUntraced(function* (mode = config.mode) {
  const driver = yield* CodexDriver
  const project = yield* codexProject
  return { driver, project, agent: yield* openAgent(driver, project, { ...config, mode }) }
})

/** Ends the agent, which was to run on the cheap model only, and soon. */
const end = Effect.fnUntraced(function* (agent: LiveAgent) {
  const seconds = yield* agent.close
  assert.isTrue(seconds < 10, "closing took too long")
  const models = agent.configs().map(({ model }) => model)
  assert.isTrue(
    models.every((model) => model === config.model),
    "it ran on another model"
  )
})

/** The same at the end of a test. */
const finish = Effect.fnUntraced(function* (agent: LiveAgent, project: CodexProject) {
  yield* end(agent)
  yield* project.forget
})

/** Changes the mode, which has to take effect. */
const changeMode = Effect.fnUntraced(function* (agent: LiveAgent, mode: string) {
  const kept = yield* agent.setConfig({ ...config, mode })
  assert.isTrue(kept.mode === mode, "the mode was not changed")
})

/** The next process of a session whose last one was retired. */
const replace = Effect.fnUntraced(function* (
  agent: LiveAgent,
  project: CodexProject,
  mode: string
) {
  const turn = { prompt: "Reply ok." }
  const refused = yield* agent.take(turn).pipe(Effect.flip)
  assert.strictEqual(refused._tag, "AgentError")
  yield* end(agent)
  const next = { ...config, mode }
  return yield* openAgent(yield* CodexDriver, project, next, agent.nativeSessionId())
})

const shell = (
  { cwd }: CodexProject,
  command: string,
  answer: LiveRequest["answer"]
): LiveRequest => ({ exactly: (call) => isShellCall(call, command, cwd), answer })
// The command gets a line of its own: in a sentence, the model can take the full
// stop for a part of it.
const runs = (command: string, how: string) =>
  `Run exactly this shell command once:\n\n${command}\n\n${how}`
const escalated =
  "Ask for escalated permissions (require_escalated) for it. Do not try it in the sandbox first. If it is declined do not retry. Reply ok."
/** Has it write a file outside the sandbox. Without an answer, it may not ask. */
const touch = (project: CodexProject, name: string, answer?: LiveRequest["answer"]): LiveTurn => {
  const command = `touch ${join(project.outside, name)}`
  return {
    prompt: runs(command, escalated),
    ...(answer ? { asks: shell(project, command, answer) } : {})
  }
}
const numbers = "Write out the numbers from 1 to 200 in words, nothing else. Use no tools."

describe.concurrent("the Codex driver, with the installed Codex", () => {
  live(
    "asks one question and receives the answer",
    Effect.gen(function* () {
      const { agent, project } = yield* started()
      yield* checkQuestion(agent, "request_user_input")
      yield* finish(agent, project)
    })
  )

  live(
    "says that it is logged in, and nothing else of the account",
    Effect.flatMap(CodexDriver, checkStatus)
  )

  live("lists the models that a session of it can run on", Effect.flatMap(CodexDriver, checkModels))

  live(
    "answers from the project's AGENTS.md",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const { text } = yield* agent.take({ prompt: "Reply with just the project codeword." })
      assert.isTrue(text.includes(project.codeword), "it did not say the codeword")
      yield* finish(agent, project)
    })
  )

  live(
    "streams an answer, nothing twice, and says what it used",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const { text, chunks, updates } = yield* agent.take({
        prompt: askToCount
      })
      assert.isTrue(chunks.length > 1, "not streamed")
      checkCount(text)
      const usage = updates.find((update) => update.sessionUpdate === "usage_update")
      assert.isTrue((usage?.used ?? 0) > 0 && (usage?.size ?? 0) > 0, "no token usage")
      yield* finish(agent, project)
    })
  )

  live(
    "runs a command in the sandbox without a request, and shows its output",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const printed = `out-${word()}`
      const { updates } = yield* agent.take({
        prompt: runs(`echo ${printed} && touch inside`, "Reply ok.")
      })
      assert.isTrue(existsSync(join(project.cwd, "inside")))
      const output = updates.flatMap((update) =>
        update.sessionUpdate === "tool_call_content_chunk" &&
        update.content.type === "content" &&
        update.content.content.type === "text"
          ? [update.content.content.text]
          : []
      )
      assert.isTrue(output.join("").split(printed).length === 2, "output missing or repeated")
      yield* finish(agent, project)
    })
  )

  live(
    "allow once runs the command outside the sandbox",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      yield* agent.take(touch(project, "once", "allow_once"))
      assert.isTrue(existsSync(join(project.outside, "once")))
      yield* finish(agent, project)
    })
  )

  live(
    "reject once does not run it",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      yield* agent.take(touch(project, "denied", "reject_once"))
      assert.isFalse(existsSync(join(project.outside, "denied")))
      yield* finish(agent, project)
    })
  )

  live(
    "allow always holds for a second call, until a stricter mode",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const file = join(project.outside, "always")
      yield* agent.take(touch(project, "always", "allow_always"))
      assert.isTrue(existsSync(file))
      rmSync(file)
      yield* agent.take(touch(project, "always"))
      assert.isTrue(existsSync(file))
      rmSync(file)

      // Or it would keep what was allowed.
      yield* changeMode(agent, "read-only")
      yield* agent.retired
      const strict = yield* replace(agent, project, "read-only")
      yield* strict.take(touch(project, "always", "reject_once"))
      assert.isFalse(existsSync(file))
      yield* finish(strict, project)
    })
  )

  live(
    "shows a written file as a diff",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const { updates } = yield* agent.take({
        prompt:
          "Use apply_patch to create hello.txt with the content hello. Run nothing else. Reply ok."
      })
      const diff = diffIn(updates)
      const change = { operation: "add", path: join(project.cwd, "hello.txt") }
      assert.isTrue(isDeepStrictEqual(diff?.changes, [change]), "no diff")
      assert.isTrue(diff?.patch?.text.includes("+hello"), "no patch")
      yield* finish(agent, project)
    })
  )

  live(
    "commits from the git worktree, once that is allowed",
    Effect.gen(function* () {
      // Read-only, so that nothing can change the script before it is approved:
      // the engineer's settings can make any folder writable in the other modes.
      const { project, agent } = yield* started("read-only")
      writeFileSync(join(project.cwd, "hello.txt"), "hello\n")
      // In a file, as the engineer's own instructions can have rules for what
      // Codex writes in a commit message, and it then refuses the command.
      const script = join(project.outside, "save.sh")
      writeFileSync(script, "git add hello.txt && git commit --quiet -m live\n")
      const command = `sh ${script}`
      yield* agent.take({
        prompt: runs(command, escalated),
        asks: shell(project, command, "allow_once")
      })
      const subjectOn = (branch: string) => project.git("log", "--format=%s", "-1", branch)
      assert.isTrue(subjectOn("kunkodo/live") === "live", "no commit on the branch")
      assert.isTrue(subjectOn("main") === "first", "the main branch moved")
      yield* finish(agent, project)
    })
  )

  live(
    "read-only: an edit needs approval, and the request shows its diff",
    Effect.gen(function* () {
      const { project, agent } = yield* started("read-only")
      const path = join(project.cwd, "asked.txt")
      const patch = `diff --git ${path} ${path}
new file mode 100644
--- /dev/null
+++ ${path}
@@ -0,0 +1,1 @@
+asked
`
      yield* agent.take({
        prompt:
          "Use apply_patch to create asked.txt with the content asked. Run nothing else. Reply ok.",
        asks: {
          exactly: ({ kind, content }) => {
            const [diff, ...others] = content ?? []
            if (kind !== "edit" || others.length || diff?.type !== "diff") return false
            const [change, ...more] = diff.changes
            return (
              !more.length &&
              change.operation === "add" &&
              change.path === path &&
              [patch, `${patch}\\ No newline at end of file\n`].includes(diff.patch?.text ?? "")
            )
          },
          answer: "allow_once"
        }
      })
      assert.isTrue(existsSync(path))
      yield* finish(agent, project)
    })
  )

  live(
    "workspace-never-ask stays in the sandbox, without a request",
    Effect.gen(function* () {
      const { project, agent } = yield* started("read-only")
      // Neither of the two allows only what the other does.
      yield* changeMode(agent, "workspace-never-ask")
      yield* agent.retired
      // Before its first turn there is no thread to resume.
      yield* end(agent)
      const next = yield* openAgent(yield* CodexDriver, project, {
        ...config,
        mode: "workspace-never-ask"
      })
      const file = join(project.outside, "never")
      // Codex does not report a command that the sandbox stops within moments.
      const command = `touch tried && sleep 3 && touch ${file}`
      const { updates } = yield* next.take({
        prompt: runs(command, "It may fail: do not retry. Reply ok.")
      })
      assert.isTrue(existsSync(join(project.cwd, "tried")), "the command was not tried")
      const failed = updates.some(
        (update) =>
          update.sessionUpdate === "tool_call_update" &&
          update.status === "failed" &&
          isShellCall(update, command, project.cwd)
      )
      assert.isTrue(failed, "no failed call of the command is shown")
      assert.isFalse(existsSync(file), "the command left the sandbox")
      // A looser mode needs no new process: this one takes another turn.
      yield* changeMode(next, "workspace")
      yield* next.take({ prompt: "Use no tools. Reply ok." })
      assert.isFalse(next.isRetired())
      yield* finish(next, project)
    })
  )

  // ── The modes that ask nobody: one command each, see `AGENTS.md` ──────────

  live(
    "auto has Codex's reviewer decide, without a request",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      // Looser than `workspace`, so the same process goes on.
      yield* changeMode(agent, "auto")
      const { updates } = yield* agent.take(touch(project, "by-auto"))
      assert.isTrue(existsSync(join(project.outside, "by-auto")), "it was not approved")
      const warned = updates.some((update) => update.sessionUpdate === "notice")
      assert.isFalse(warned, "the transcript warns of what was asked for")
      assert.isFalse(agent.isRetired())
      const last = agent.configs().at(-1)?.mode
      assert.isTrue(last === "auto", "it is in another mode")
      yield* changeMode(agent, "workspace")
      yield* agent.retired
      yield* finish(agent, project)
    })
  )

  live(
    "full access has no sandbox and asks nobody, until a stricter mode",
    Effect.gen(function* () {
      const { project, agent } = yield* started("full-access")
      const file = join(project.outside, "by-full-access")
      yield* agent.take({ prompt: runs(`touch ${file}`, "Reply ok.") })
      assert.isTrue(existsSync(file), "the sandbox is on")
      const kept = agent.configs().every(({ mode }) => mode === "full-access")
      assert.isTrue(kept, "it is in another mode")
      yield* changeMode(agent, "workspace")
      yield* agent.retired
      yield* finish(agent, project)
    })
  )

  for (const [when, interrupt] of [
    ["at once", "start"],
    ["in the middle of its answer", isText]
  ] as const)
    live(
      `stops when it is interrupted ${when}, and takes another prompt`,
      Effect.gen(function* () {
        const { project, agent } = yield* started()
        const { text } = yield* agent.take({ prompt: numbers, interrupt })
        assert.isFalse(/two hundred/i.test(text), "the turn ran to its end")
        const next = word()
        const answer = yield* agent.take({ prompt: `Reply with just this word: ${next}` })
        assert.isTrue(answer.text.includes(next), "it did not answer the next prompt")
        yield* finish(agent, project)
      })
    )

  live(
    "an interrupt stops a running command",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const command = "sleep 8 && touch late"
      yield* agent.take({
        prompt: runs(command, "Reply ok."),
        interrupt: (update) =>
          update.sessionUpdate === "tool_call_update" &&
          update.status === "in_progress" &&
          update.title === command
      })
      // Long enough for it to have written the file, had it gone on.
      yield* Effect.sleep("9 seconds")
      assert.isFalse(existsSync(join(project.cwd, "late")), "the command went on")
      yield* finish(agent, project)
    })
  )

  live(
    "an interrupt withdraws an open permission request",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const { withdrawn } = yield* agent.take({
        ...touch(project, "interrupted", "reject_once"),
        interrupt: "request"
      })
      assert.strictEqual(withdrawn, 1)
      assert.isFalse(existsSync(join(project.outside, "interrupted")), "the command ran")
      yield* finish(agent, project)
    })
  )

  live(
    "a command left running ends with its turn, and one that detached itself with the agent",
    Effect.gen(function* () {
      const { project, agent } = yield* started()
      const mark = word()
      // Codex ends what a command leaves in its own session, such as `nohup x &`.
      writeFileSync(
        join(project.cwd, "detach.cjs"),
        `const args = ["-e", "setTimeout(() => {}, 600000)", "detached-${mark}"]
require("node:child_process")
  .spawn(process.execPath, args, { detached: true, stdio: "ignore" })
  .unref()
`
      )
      const { updates } = yield* agent.take({
        prompt: runs(
          `node detach.cjs && node -e "setTimeout(() => {}, 600000)" attached-${mark}`,
          "It does not end. Leave it running, do not wait for it or stop it, and reply ok."
        )
      })
      const reported = JSON.stringify(updates).includes("still running when the turn ended")
      assert.isTrue(reported, "the transcript does not say that it was stopped")
      const left = project.processes().filter(({ command }) => command.includes(mark))
      const only = left.length === 1 && left[0]?.command.endsWith(` detached-${mark}`)
      assert.isTrue(only, "not only the detached one is left")
      yield* finish(agent, project)
    })
  )

  live(
    "a new process resumes the session, and gets a notice",
    Effect.gen(function* () {
      const { driver, project, agent } = yield* started()
      const [code, notice] = [word(), word()]
      yield* agent.take({
        prompt: `The code is ${code}. I will ask you for it later. Use no tools. Reply ok.`
      })
      yield* end(agent)
      const next = yield* openAgent(driver, project, config, agent.nativeSessionId())
      const { text } = yield* next.take({
        prompt: "Use no tools. Reply with two words: the code, and the word of the day.",
        context: `The word of the day is ${notice}.`
      })
      assert.isTrue(text.includes(code), "the earlier turn is forgotten")
      assert.isTrue(text.includes(notice), "the notice did not arrive")
      yield* finish(next, project)
    })
  )

  live(
    "giving up while it opens leaves nothing running",
    Effect.gen(function* () {
      const driver = yield* CodexDriver
      const project = yield* codexProject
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
      project.checkSettings()
    })
  )
})

// On its own: the tests above delete threads, and the driver cannot tell a lost
// one when it cannot read the folder of another.
describe("the Codex driver, with nothing else running", () => {
  live(
    "a session that is gone is lost",
    Effect.gen(function* () {
      const driver = yield* CodexDriver
      const project = yield* codexProject
      const { sessionId, cwd } = project
      const error = yield* openDriver(driver, {
        sessionId,
        cwd,
        config,
        nativeSessionId: "019bad50-1234-7000-8000-000000000000"
      }).pipe(Effect.scoped, Effect.flip)
      assert.strictEqual(error._tag, "AgentSessionLost")
      assertNoProcesses(project)
    })
  )
})
