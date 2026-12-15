// One short journey with each real agent through the built server. Run by hand:
// it spends model capacity (see `AGENTS.md`). `e2e/Server.test.ts` tests the
// server itself, with a fake agent.
import { assert, describe, it } from "@effect/vitest"
import type { AgentKind, PermissionRequest } from "@kunkodo/protocol"
import { Effect, type Scope } from "effect"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { text } from "../../src/test/TestManager.ts"
import {
  connect,
  follow,
  isAnswer,
  isEnd,
  isRequest,
  makeRepository,
  makeServers,
  temporaryFolder,
  textOf
} from "../support/BuiltServer.ts"
import { word } from "../support/LiveAgent.ts"
import { forgetClaudeSessions } from "../support/LiveClaude.ts"
import { codexSessionsIn, outsideTemp } from "../support/LiveCodex.ts"
import { isHook, processesIn } from "../support/Processes.ts"

interface Journey {
  readonly agent: AgentKind
  readonly model: string
  /** How to ask for one command, so that it asks for permission. */
  readonly runs: (command: string) => string
  /** The command as the agent names it in its request. */
  readonly commandIn: (asked: string) => string | undefined
  /** Has the agent's own records of a folder removed. Returns what to run last. */
  readonly forgetting: (
    cwd: string
  ) => Effect.Effect<{ readonly forget: Effect.Effect<void, unknown> }, never, Scope.Scope>
}

const journeys: ReadonlyArray<Journey> = [
  {
    agent: "claude",
    model: "haiku",
    runs: (command) => `Run Bash once with exactly this command: ${command}\n`,
    commandIn: (asked) => asked,
    forgetting: (cwd) => Effect.as(forgetClaudeSessions(cwd), { forget: Effect.void })
  },
  {
    agent: "codex",
    model: "gpt-6-luna",
    // It may write in the session's folder without asking, so it is told to ask.
    runs: (command) =>
      `Run the shell once with exactly this command: ${command}\nAsk for escalated permissions (require_escalated) for it. Do not try it in the sandbox first.\n`,
    // Codex runs it in a login shell.
    commandIn: (asked) => /^\S*sh -lc '([^']*)'$/.exec(asked)?.[1],
    forgetting: codexSessionsIn
  }
]

const commandOf = ({ subject }: PermissionRequest) => {
  const input = subject.type === "tool_call" ? subject.toolCall.rawInput : undefined
  return typeof input === "object" &&
    input !== null &&
    "command" in input &&
    typeof input.command === "string"
    ? input.command
    : ""
}

/** What works in a folder. The engineer's own hooks can go on after a session. */
const runningIn = (folder: string) => processesIn(folder).filter((found) => !isHook(found))

describe.concurrent("the built server, with the installed agents", () => {
  for (const { agent, model, runs, commandIn, forgetting } of journeys)
    it.live(`takes ${agent} through a session, and through kill -9`, () =>
      Effect.gen(function* () {
        const folder = yield* temporaryFolder(outsideTemp)
        const { path, git } = makeRepository(join(folder, "project"))
        const { start } = makeServers(folder, process.env)
        const first = yield* start
        const before = yield* connect(first)
        const status = yield* before.GetAgentStatus({ agent })
        assert.isTrue(status.found, `${agent} is not installed`)
        assert.isTrue(status.loggedIn, `${agent} is logged out`)
        const { id: projectId } = yield* before.RegisterProject({ name: "live", path })
        const session = yield* before.CreateSession({ projectId, agent, model })
        const { id: sessionId, checkout } = session
        assert(checkout.type === "worktree")
        const { forget } = yield* forgetting(checkout.path)

        // A command that has to be allowed.
        const code = word()
        const command = "touch live-proof"
        const proof = join(checkout.path, "live-proof")
        yield* before.PromptSession({
          sessionId,
          prompt: text(
            `The code is ${code}. I will ask you for it later. ${runs(command)}Use no other tools. Then reply with just ok.`
          )
        })
        const asked = yield* follow(
          before,
          sessionId,
          0,
          (entry) => isRequest(entry) || isEnd(entry)
        )
        const last = asked.at(-1)
        assert(last?.update.sessionUpdate === "permission_request", "it did not ask")
        const { request } = last.update
        assert.isFalse(existsSync(proof), "it ran before it was allowed")
        // This one command and nothing else: it runs on the engineer's machine.
        const option =
          commandIn(commandOf(request)) === command
            ? request.options.find(({ kind }) => kind === "allow_once")
            : undefined
        yield* before.AnswerPermissionRequest({
          requestId: request.id,
          outcome: option
            ? { outcome: "selected", optionId: option.optionId }
            : { outcome: "cancelled" }
        })
        assert.isDefined(option, `rejected a request that was not expected: ${request.title}`)
        const ended = (yield* follow(before, sessionId, last.cursor, isEnd)).at(-1)
        assert(ended?.update.sessionUpdate === "state_update")
        assert.strictEqual(ended.update.stopReason, "end_turn")
        assert.isTrue(existsSync(proof))
        assert.isFalse(existsSync(join(path, "live-proof")), "it ran in the repository")

        // Killed in the middle of a turn.
        yield* before.PromptSession({
          sessionId,
          prompt: text("Write out the numbers 1 to 300 in words, one per line. Use no tools.")
        })
        const counting = yield* follow(before, sessionId, ended.cursor, isAnswer)
        assert.isNotEmpty(runningIn(checkout.path), "the search for processes sees nothing")
        first.signal("SIGKILL")
        yield* first.exited
        const second = yield* start
        // Nobody has sent a prompt yet, so no new agent has been started.
        assert.deepStrictEqual(runningIn(checkout.path), [])

        const client = yield* connect(second)
        const cut = counting.at(-1)?.cursor ?? 0
        const recovered = (yield* follow(client, sessionId, cut, isEnd)).at(-1)
        assert(recovered?.update.sessionUpdate === "state_update")
        assert.strictEqual(recovered.update.stopReason, "error")
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            "Use no tools. What was the code? And were you told that the Agent Manager restarted? Reply with just the code, then yes or no."
          )
        })
        const answer = textOf(yield* follow(client, sessionId, recovered.cursor, isEnd))
        assert.include(answer, code, "the agent was not resumed")
        assert.match(answer, /yes/i, "the agent was not told of the restart")

        yield* client.CloseSession({ sessionId })
        rmSync(proof)
        yield* client.RemoveSessionWorktree({ sessionId })
        yield* client.RemoveProject({ projectId })
        assert.isFalse(existsSync(checkout.path))
        assert.strictEqual(git("branch", "--format=%(refname:short)"), "main")

        second.signal("SIGINT")
        yield* second.exited
        assert.deepStrictEqual(runningIn(folder), [])
        yield* forget
      })
    )
})
