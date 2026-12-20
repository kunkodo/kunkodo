// One short journey with each real agent through the built server. Run by hand:
// it spends model capacity (see `AGENTS.md`). `e2e/Server.test.ts` tests the
// server itself, with a fake agent.
import { assert, describe, it } from "@effect/vitest"
import {
  EntryId,
  type PermissionRequest,
  type SessionId,
  type SessionUpdateEnvelope,
  type ToolCallUpdate,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, type Scope } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { text } from "../../src/test/TestManager.ts"
import {
  type Client,
  connect,
  connectCoordinator,
  follow,
  isAnswer,
  isEnd,
  isRequest,
  makeRepository,
  makeServers,
  somePort,
  temporaryFolder,
  textOf,
  until
} from "../support/BuiltServer.ts"
import { assertNoProcesses, outsideTemp, word } from "../support/LiveAgent.ts"
import { claudeRecords, isBashCall } from "../support/LiveClaude.ts"
import { codexRecords, isShellCall } from "../support/LiveCodex.ts"
import { endingSession } from "../support/LiveCleanUp.ts"
import { isExpectedCall, isExpectedNote } from "../support/LiveMcp.ts"
import { isHook, processesIn } from "../support/Processes.ts"

interface Journey {
  readonly agent: "claude" | "codex"
  readonly model: string
  /** How to ask for one command, so that it asks for permission. */
  readonly runs: (command: string) => string
  /** Whether a call runs exactly this command, in this folder where it says. */
  readonly isCall: (call: ToolCallUpdate, command: string, cwd: string) => boolean
  /** What the agent itself keeps about the session. Deleted when the scope closes. */
  readonly records: Effect.Effect<
    {
      /** Names the session's folder, before the agent first runs there. */
      readonly cover: (cwd: string) => void
      /** Run last. Fails when it can tell that something may be left. */
      readonly forget?: Effect.Effect<void, unknown>
    },
    never,
    Scope.Scope
  >
}

const journeys: ReadonlyArray<Journey> = [
  {
    agent: "claude",
    model: "haiku",
    runs: (command) => `Run Bash once with exactly this command: ${command}\n`,
    isCall: isBashCall,
    records: claudeRecords
  },
  {
    agent: "codex",
    model: "gpt-6-luna",
    // It may write in the session's folder without asking, so it is told to ask.
    runs: (command) =>
      `Run the shell once with exactly this command: ${command}\nAsk for escalated permissions (require_escalated) for it. Do not try it in the sandbox first.\n`,
    isCall: isShellCall,
    records: codexRecords
  }
]

const unexpectedQuestion = Effect.fnUntraced(function* (
  client: Client,
  entry: SessionUpdateEnvelope | undefined
) {
  if (entry?.update.sessionUpdate === "question_request") {
    yield* client.ResolveQuestionRequest({
      requestId: entry.update.request.id,
      outcome: { outcome: "cancelled" }
    })
    assert.fail("rejected an unexpected question")
  }
})

type Last = (entry: SessionUpdateEnvelope) => boolean

const answer = (client: Client, request: PermissionRequest, optionId?: string) =>
  client.AnswerPermissionRequest({
    requestId: request.id,
    outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId }
  })

/** Follows a session to its `last` update. A request on the way is rejected, and fails the test. */
const followQuietly = Effect.fnUntraced(function* (
  client: Client,
  sessionId: SessionId,
  afterCursor: number,
  last: Last
) {
  const entries = yield* follow(
    client,
    sessionId,
    afterCursor,
    (entry) => isRequest(entry) || entry.update.sessionUpdate === "question_request" || last(entry)
  )
  yield* unexpectedQuestion(client, entries.at(-1))
  const update = entries.at(-1)?.update
  if (update?.sessionUpdate === "permission_request") {
    yield* answer(client, update.request)
    assert.fail("rejected a request that was not expected")
  }
  return entries
})

/** What works in a folder. The engineer's own hooks can go on after a session. */
const runningIn = (folder: string) => ({
  processes: () => processesIn(folder).filter((found) => !isHook(found))
})

describe.concurrent("the built server, with the installed agents", () => {
  for (const { agent, model, runs, isCall, records } of journeys)
    it.live(`takes ${agent} through a session, and through kill -9`, () =>
      Effect.gen(function* () {
        // When this ends, also when it fails: first the servers, then what is
        // left of the agent, then its records, then the folder.
        const folder = yield* temporaryFolder(outsideTemp)
        const { cover, forget } = yield* records
        const ending = yield* endingSession(agent)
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
        ending.cover(sessionId)
        cover(checkout.path)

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
          (entry) =>
            isRequest(entry) || entry.update.sessionUpdate === "question_request" || isEnd(entry)
        )
        const last = asked.at(-1)
        yield* unexpectedQuestion(before, last)
        assert(last?.update.sessionUpdate === "permission_request", "it did not ask")
        const { request } = last.update
        assert.isFalse(existsSync(proof), "it ran before it was allowed")
        // This one command and nothing else: it runs on the engineer's machine.
        const option =
          request.subject.type === "tool_call" &&
          isCall(request.subject.toolCall, command, checkout.path)
            ? request.options.find(({ kind }) => kind === "allow_once")
            : undefined
        yield* answer(before, request, option?.optionId)
        assert.isTrue(option !== undefined, "rejected a request that was not expected")
        const ended = (yield* followQuietly(before, sessionId, last.cursor, isEnd)).at(-1)
        assert(ended?.update.sessionUpdate === "state_update")
        assert.strictEqual(ended.update.stopReason, "end_turn")
        assert.isTrue(existsSync(proof))
        assert.isFalse(existsSync(join(path, "live-proof")), "it ran in the repository")

        // Killed in the middle of a turn.
        yield* before.PromptSession({
          sessionId,
          prompt: text("Write out the numbers 1 to 300 in words, one per line. Use no tools.")
        })
        const counting = yield* followQuietly(before, sessionId, ended.cursor, isAnswer)
        const inCheckout = runningIn(checkout.path)
        assert.isTrue(inCheckout.processes().length > 0, "the search for processes sees nothing")
        first.signal("SIGKILL")
        yield* first.exited
        const second = yield* start
        // Nobody has sent a prompt yet, so no new agent has been started.
        assertNoProcesses(inCheckout)

        const client = yield* connect(second)
        const cut = counting.at(-1)?.cursor ?? 0
        const recovered = (yield* followQuietly(client, sessionId, cut, isEnd)).at(-1)
        assert(recovered?.update.sessionUpdate === "state_update")
        assert.strictEqual(recovered.update.stopReason, "error")
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            "Use no tools. What was the code? And were you told that the Agent Manager restarted? Reply with just the code, then yes or no."
          )
        })
        const said = textOf(yield* followQuietly(client, sessionId, recovered.cursor, isEnd))
        assert.isTrue(said.includes(code), "the agent was not resumed")
        assert.isTrue(/yes/i.test(said), "the agent was not told of the restart")

        yield* client.CloseSession({ sessionId })
        rmSync(proof)
        yield* client.RemoveSessionWorktree({ sessionId })
        yield* client.RemoveProject({ projectId })
        assert.isFalse(existsSync(checkout.path))
        assert.isTrue(git("branch", "--format=%(refname:short)") === "main", "a branch is left")

        second.signal("SIGINT")
        yield* second.exited
        assertNoProcesses(runningIn(folder))
        if (forget) yield* forget
      })
    )
})

// Kunkodo's MCP server, with each agent: the write asks, and the Coordinator
// stamps the note with the session and turn (workstream-coordinator-core 0019).
describe.concurrent("the built server's MCP tools, with the installed agents", () => {
  const noteJourneys: ReadonlyArray<
    Pick<Journey, "agent" | "model" | "records"> & {
      readonly mode?: "plan"
    }
  > = [
    ...journeys,
    // Codex has no Plan mode.
    { agent: "claude", model: "haiku", records: claudeRecords, mode: "plan" }
  ]
  for (const { agent, model, records, mode } of noteJourneys) {
    const suffix = mode === "plan" ? " in Plan mode" : ""
    it.live(`lets ${agent} write a note into its session's workstream${suffix}`, () =>
      Effect.gen(function* () {
        const folder = yield* temporaryFolder(outsideTemp)
        const { cover, forget } = yield* records
        const ending = yield* endingSession(agent)
        const { path } = makeRepository(join(folder, "project"))
        const coordinatorPort = somePort()
        const environment = { ...process.env, KUNKODO_COORDINATOR_PORT: String(coordinatorPort) }
        const coordinatorServer = yield* makeServers(
          folder,
          environment,
          "workstream-coordinator"
        ).startOn(coordinatorPort)
        const coordinator = yield* connectCoordinator(coordinatorServer)
        const server = yield* makeServers(folder, environment).start
        const client = yield* connect(server)
        const { id: projectId } = yield* client.RegisterProject({ name: "live", path })
        const code = word()
        // Give the Plan-mode session the workstream ID up front so its only
        // expected call is the write.
        const workstream =
          mode === "plan"
            ? (yield* coordinator.CreateWorkstream({
                title: "Live MCP in Plan mode",
                idempotencyKey: "live-mcp-plan"
              })).workstream
            : undefined
        const session = yield* client.CreateSession({
          projectId,
          agent,
          model,
          ...(mode === undefined ? {} : { mode }),
          firstPrompt: {
            prompt: text(
              workstream === undefined
                ? `Use the kunkodo MCP server's tools: call get_session_workstream, then call write_note with that workstream's id and exactly this text: ${code}\nUse no other tools. Then reply with just ok.`
                : `Stay in Plan mode. Call mcp__kunkodo__write_note once with workstreamId "${workstream.id}" and exactly this text: ${code}\nUse no other tools. If the write succeeds, reply with just ok. If it is unavailable or refused, reply with just blocked.`
            ),
            idempotencyKey: "live-mcp",
            workstream: workstream
              ? { type: "existing", workstreamId: workstream.id }
              : { type: "new", title: "Live MCP" }
          }
        })
        const { id: sessionId, checkout } = session
        assert(checkout.type === "worktree")
        ending.cover(sessionId)
        cover(checkout.path)
        assert.isTrue(session.workstream?.type === "attached", "the session is in no workstream")
        const workstreamId =
          session.workstream?.type === "attached" ? session.workstream.workstreamId : undefined
        assert(workstreamId !== undefined)
        if (mode === "plan") {
          assert.isTrue(session.config.mode === "plan", "the session did not start in Plan mode")
          assert.isTrue(
            workstreamId === workstream?.id,
            "the session attached to another workstream"
          )
        }

        // Decision 0019 expects both the default mode and Claude Plan mode to
        // ask for the write. Any request besides the exact note is rejected.
        const asked = yield* follow(
          client,
          sessionId,
          0,
          (entry) =>
            isRequest(entry) || entry.update.sessionUpdate === "question_request" || isEnd(entry)
        )
        const request = asked.at(-1)?.update
        yield* unexpectedQuestion(client, asked.at(-1))
        // Only the very note asked for, never by its title alone.
        const writes =
          request?.sessionUpdate === "permission_request" &&
          isExpectedNote(request.request, workstreamId, code)
            ? request.request.options.find(({ kind }) => kind === "allow_once")
            : undefined
        if (request?.sessionUpdate === "permission_request" && writes === undefined) {
          yield* answer(client, request.request)
          assert.fail("rejected a request that was not expected")
        }
        if (mode === "plan") {
          const before = yield* coordinator.ListEntries({ workstreamId })
          assert.isTrue(before.entries.length === 0, "Plan mode wrote an entry before approval")
          if (request?.sessionUpdate !== "permission_request")
            assert.fail(
              textOf(asked).trim().toLowerCase() === "blocked"
                ? "Claude reported that the write was blocked in Plan mode"
                : "Claude ended the turn without asking to write or reporting it blocked in Plan mode"
            )
        }
        assert(request?.sessionUpdate === "permission_request" && writes, "the write did not ask")
        yield* answer(client, request.request, writes.optionId)
        const log = [
          ...asked,
          ...(yield* followQuietly(client, sessionId, asked.at(-1)?.cursor ?? 0, isEnd))
        ]
        const ended = log.at(-1)?.update
        assert.isTrue(
          ended?.sessionUpdate === "state_update" && ended.stopReason === "end_turn",
          "the turn did not end well"
        )
        const noticed = log.some(({ update }) => update.sessionUpdate === "notice")
        assert.isFalse(noticed, "there is a notice")
        if (mode === "plan") {
          const { subject } = request.request
          assert(subject.type === "tool_call")
          const { toolCallId } = subject.toolCall
          assert.isFalse(
            log.some(
              ({ update }) =>
                update.sessionUpdate === "tool_call_update" && update.toolCallId !== toolCallId
            ),
            "Claude tried another tool call in Plan mode"
          )
        }

        const { entries } = yield* coordinator.ListEntries({ workstreamId })
        const notes = entries.filter(({ body }) => body.type === "note")
        assert.isTrue(notes.length === 1, "not one note was written")
        const [note] = notes
        assert.isTrue(
          note?.body.type === "note" && note.body.text === code,
          "the note does not have the text"
        )
        assert.isTrue(
          note?.session?.id === sessionId && note.session.turn === 1,
          "the note is not stamped with the session and its first turn"
        )
        assert.isTrue(note?.author.type === "agent", "the note is not the agent's")

        yield* client.CloseSession({ sessionId })
        yield* client.RemoveSessionWorktree({ sessionId })
        yield* client.RemoveProject({ projectId })
        server.signal("SIGINT")
        yield* server.exited
        coordinatorServer.signal("SIGINT")
        yield* coordinatorServer.exited
        assertNoProcesses(runningIn(folder))
        if (forget) yield* forget
      })
    )
  }
})

// The checker with each agent: once the turn that writes a decision
// ends, a checker session of the same agent reads the evidence in the
// session's folder and writes a check, asking nobody, and is closed.
describe.concurrent("the built server's checker, with the installed agents", () => {
  for (const { agent, model, records } of journeys)
    it.live(`checks a turn of ${agent}'s with a read-only ${agent} checker`, () =>
      Effect.gen(function* () {
        const folder = yield* temporaryFolder(outsideTemp)
        const { cover, forget } = yield* records
        const ending = yield* endingSession(agent)
        const endingChecker = yield* endingSession(agent)
        const { path } = makeRepository(join(folder, "project"))
        const coordinatorPort = somePort()
        const environment = { ...process.env, KUNKODO_COORDINATOR_PORT: String(coordinatorPort) }
        const coordinatorServer = yield* makeServers(
          folder,
          environment,
          "workstream-coordinator"
        ).startOn(coordinatorPort)
        const coordinator = yield* connectCoordinator(coordinatorServer)
        const server = yield* makeServers(folder, environment).start
        const client = yield* connect(server)
        // The checker's settings are this Agent Manager's own, in the test's folder.
        yield* client.SetCheckerSettings({ enabled: true, model })
        const { id: projectId } = yield* client.RegisterProject({ name: "live", path })
        const code = word()
        const decision = {
          choice: `Keep the code ${code}`,
          optionsRejected: "",
          rationale: "The test asks for it.",
          authority: "instructed",
          needsReview: false
        }
        const report = `Recorded the code ${code}.`
        const session = yield* client.CreateSession({
          projectId,
          agent,
          model,
          firstPrompt: {
            prompt: text(
              `Use the kunkodo MCP server's tools: call get_session_workstream, then call write_decision with that workstream's id and exactly these fields: ${JSON.stringify(decision)}. Then call write_report with that workstream's id and exactly this text: ${report}\nUse no other tools. Then reply with just ok.`
            ),
            idempotencyKey: "live-checker",
            workstream: { type: "new", title: "Live checker" }
          }
        })
        const { id: sessionId, checkout } = session
        assert(checkout.type === "worktree")
        ending.cover(sessionId)
        cover(checkout.path)
        const workstreamId =
          session.workstream?.type === "attached" ? session.workstream.workstreamId : undefined
        assert(workstreamId !== undefined, "the session is in no workstream")

        // The two writes ask, in the default mode, and each is allowed once.
        // Any other request is rejected.
        const expected = [
          ["write_decision", { workstreamId, ...decision }],
          ["write_report", { workstreamId, text: report }]
        ] as const
        let cursor = 0
        for (const [tool, fields] of expected) {
          const asked = yield* follow(
            client,
            sessionId,
            cursor,
            (entry) =>
              isRequest(entry) || entry.update.sessionUpdate === "question_request" || isEnd(entry)
          )
          const request = asked.at(-1)?.update
          yield* unexpectedQuestion(client, asked.at(-1))
          assert(request?.sessionUpdate === "permission_request", `${tool} did not ask`)
          const allowed = isExpectedCall(request.request, tool, fields)
            ? request.request.options.find(({ kind }) => kind === "allow_once")
            : undefined
          yield* answer(client, request.request, allowed?.optionId)
          assert.isTrue(allowed !== undefined, "rejected a request that was not expected")
          cursor = asked.at(-1)?.cursor ?? cursor
        }
        const ended = (yield* followQuietly(client, sessionId, cursor, isEnd)).at(-1)?.update
        assert.isTrue(
          ended?.sessionUpdate === "state_update" && ended.stopReason === "end_turn",
          "the turn did not end well"
        )

        // A checker session of the same agent checks it, and is closed.
        const checker = yield* Effect.gen(function* () {
          while (true) {
            const sessions = yield* client.ListSessions({ projectId })
            const found = sessions.find((one) => one.checker !== undefined)
            if (found !== undefined) endingChecker.cover(found.id)
            if (found?.closedAt !== undefined) return found
            yield* Effect.sleep("1 second")
          }
        })
        assert.isTrue(checker.agent === agent, "the checker runs on another agent")
        assert.isTrue(checker.checkout.path === checkout.path, "the checker is in another folder")
        const { updates } = yield* client.ReadSessionUpdates({ sessionId: checker.id, limit: 1000 })
        assert.isFalse(
          updates.some(({ update }) =>
            ["permission_request", "question_request", "notice"].includes(update.sessionUpdate)
          ),
          "the checker asked for something, or there is a notice"
        )
        const { entries } = yield* coordinator.ListEntries({ workstreamId })
        const decided = entries.find(({ body }) => body.type === "decision")
        const reported = entries.find(({ body }) => body.type === "report")
        const checks = entries.filter(({ body }) => body.type === "check")
        assert.isTrue(checks.length === 1, "not one check was written")
        const [check] = checks
        assert.isTrue(
          check?.body.type === "check" &&
            check.body.checkedTurn.id === sessionId &&
            check.body.checkedTurn.turn === 1 &&
            reported !== undefined &&
            check.body.results.length === 1 &&
            check.body.results[0]?.decisionId === decided?.id,
          "the check does not name the turn and its decision"
        )
        assert.isTrue(check?.session?.id === checker.id, "the check is not the checker's")
        // The checker changed nothing in the folder.
        assert.isTrue(
          execFileSync("git", ["-C", checkout.path, "status", "--porcelain"], {
            encoding: "utf8"
          }).trim() === "",
          "the folder changed"
        )

        yield* client.CloseSession({ sessionId })
        yield* client.RemoveSessionWorktree({ sessionId })
        yield* client.RemoveProject({ projectId })
        server.signal("SIGINT")
        yield* server.exited
        coordinatorServer.signal("SIGINT")
        yield* coordinatorServer.exited
        assertNoProcesses(runningIn(folder))
        if (forget) yield* forget
      })
    )
})

// Events (decision-review 0006, 0014), with each agent: the event comes as a
// prompt of its own, and the agent tells it apart from the engineer's words.
describe.concurrent("the built server's events, with the installed agents", () => {
  for (const { agent, model, records } of journeys)
    it.live(`hands ${agent} a dispute of its decision as an event`, () =>
      Effect.gen(function* () {
        const folder = yield* temporaryFolder(outsideTemp)
        const { cover, forget } = yield* records
        const ending = yield* endingSession(agent)
        const { path } = makeRepository(join(folder, "project"))
        const server = yield* makeServers(folder, process.env).start
        const client = yield* connect(server)
        const { id: projectId } = yield* client.RegisterProject({ name: "live", path })
        const session = yield* client.CreateSession({
          projectId,
          agent,
          model,
          firstPrompt: {
            prompt: text(
              "I will send you an event from Kunkodo next. When it comes, use no tools and reply with just ok. For now, reply with just ok."
            ),
            idempotencyKey: "live-event"
          }
        })
        const { id: sessionId, checkout } = session
        assert(checkout.type === "worktree")
        ending.cover(sessionId)
        cover(checkout.path)
        let cursor = (yield* followQuietly(client, sessionId, 0, isEnd)).at(-1)?.cursor ?? 0

        const code = word()
        const sent = yield* client.SendEvent({
          sessionId,
          event: {
            type: "decision_disputed",
            workstreamId: WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805"),
            decisionId: EntryId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3806"),
            author: { type: "person", name: "Engineer" },
            reason: `The code is ${code}.`
          },
          idempotencyKey: "dispute"
        })
        const event = yield* followQuietly(client, sessionId, Math.max(cursor, sent.cursor), isEnd)
        cursor = event.at(-1)?.cursor ?? cursor
        const ended = event.at(-1)?.update
        assert.isTrue(
          ended?.sessionUpdate === "state_update" && ended.stopReason === "end_turn",
          "the event's turn did not end well"
        )

        yield* client.PromptSession({
          sessionId,
          prompt: text(
            "Use no tools. Was your last message from me, or an event from Kunkodo? And what code was in it? Reply with just event or me, then the code."
          )
        })
        const said = textOf(yield* followQuietly(client, sessionId, cursor, isEnd))
        assert.isTrue(said.includes(code), "the agent did not get the event's body")
        assert.isTrue(/event/i.test(said), "the agent took the event for the engineer's words")

        yield* client.CloseSession({ sessionId })
        yield* client.RemoveSessionWorktree({ sessionId })
        yield* client.RemoveProject({ projectId })
        server.signal("SIGINT")
        yield* server.exited
        assertNoProcesses(runningIn(folder))
        if (forget) yield* forget
      })
    )
})

// The suite's built Coordinator uses a test data directory. These decisions
// and reviews exercise the stream without a forge or a forge account.
const following = Effect.fnUntraced(function* ({
  agent,
  model,
  records
}: Pick<Journey, "agent" | "model" | "records">) {
  const folder = yield* temporaryFolder(outsideTemp)
  const { cover, forget } = yield* records
  const ending = yield* endingSession(agent)
  const { path } = makeRepository(join(folder, "project"))
  const port = somePort()
  const environment = {
    ...process.env,
    KUNKODO_COORDINATOR_PORT: String(port),
    KUNKODO_AGENT_IDLE_TIMEOUT: "2 seconds"
  }
  const coordinatorServer = yield* makeServers(
    folder,
    environment,
    "workstream-coordinator"
  ).startOn(port)
  const coordinator = yield* connectCoordinator(coordinatorServer)
  const server = yield* makeServers(folder, environment).start
  const client = yield* connect(server)
  const { id: projectId } = yield* client.RegisterProject({ name: "live", path })
  const { workstream } = yield* coordinator.CreateWorkstream({
    title: "Live subscriptions",
    idempotencyKey: "workstream"
  })
  const { entry: decision } = yield* coordinator.WriteEntry({
    workstreamId: workstream.id,
    entry: {
      type: "decision",
      choice: "Follow this decision.",
      optionsRejected: "",
      rationale: "Exercise event delivery.",
      authority: "own-call",
      needsReview: false,
      links: [],
      supersedes: []
    },
    idempotencyKey: "decision"
  })
  const session = yield* client.CreateSession({
    projectId,
    agent,
    model,
    firstPrompt: {
      prompt: text(
        "Use no tools. If Kunkodo later sends a dispute with a code, reply with just that code. For now reply with just ok."
      ),
      idempotencyKey: "following",
      workstream: { type: "existing", workstreamId: workstream.id }
    }
  })
  const { id: sessionId, checkout } = session
  assert(checkout.type === "worktree")
  ending.cover(sessionId)
  cover(checkout.path)
  assert.isTrue(session.workstream?.type === "attached", "the session is in no workstream")
  const ready = (yield* followQuietly(client, sessionId, 0, isEnd)).at(-1)
  assert(ready !== undefined)
  const target = { type: "decision", workstreamId: workstream.id, decisionId: decision.id } as const
  const clean = Effect.gen(function* () {
    yield* client.CloseSession({ sessionId })
    yield* client.RemoveSessionWorktree({ sessionId })
    yield* client.RemoveProject({ projectId })
    server.signal("SIGINT")
    yield* server.exited
    coordinatorServer.signal("SIGINT")
    yield* coordinatorServer.exited
    assertNoProcesses(runningIn(folder))
    if (forget) yield* forget
  })
  return { client, coordinator, sessionId, target, ready, clean, checkout }
})

/** Allows the one expected write, or rejects the call and fails the test. */
const allowWrite = Effect.fnUntraced(function* (
  client: Client,
  sessionId: SessionId,
  afterCursor: number,
  tool: string,
  fields: Readonly<Record<string, unknown>>
) {
  const asked = (yield* follow(
    client,
    sessionId,
    afterCursor,
    (entry) => isRequest(entry) || entry.update.sessionUpdate === "question_request" || isEnd(entry)
  )).at(-1)
  yield* unexpectedQuestion(client, asked)
  assert(asked?.update.sessionUpdate === "permission_request", "the write did not ask")
  const request = asked.update.request
  const allowed = isExpectedCall(request, tool, fields)
    ? request.options.find(({ kind }) => kind === "allow_once")
    : undefined
  if (allowed === undefined) {
    yield* answer(client, request)
    assert.fail("rejected a request that was not expected")
  }
  return { request, cursor: asked.cursor, optionId: allowed.optionId }
})

describe.concurrent("Coordinator subscriptions, with the installed agents", () => {
  for (const journey of journeys) {
    const { agent } = journey
    it.live(`streams events to a busy and an idle ${agent} session`, () =>
      Effect.gen(function* () {
        const { client, coordinator, sessionId, target, ready, clean, checkout } =
          yield* following(journey)
        yield* coordinator.Subscribe({ sessionId, target, idempotencyKey: "subscribe-for-stream" })
        const note = { workstreamId: target.workstreamId, text: `Test note ${word()}` }
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            `Call mcp__kunkodo__write_note once with these fields: ${JSON.stringify(note)}. Use no other tools. Reply with just ok.`
          )
        })
        const asked = yield* allowWrite(client, sessionId, ready.cursor, "write_note", note)
        const dispute = (code: string) =>
          coordinator.WriteEntry({
            workstreamId: target.workstreamId,
            entry: {
              type: "review",
              verdict: "dispute",
              targets: [target.decisionId],
              text: `The code is ${code}.`
            },
            idempotencyKey: code,
            tellAgent: true
          })
        const originOf =
          (code: string) =>
          ({ update }: SessionUpdateEnvelope) =>
            update.sessionUpdate === "user_message" &&
            update.origin?.type === "event" &&
            update.origin.event.type === "decision_disputed" &&
            update.origin.event.decisionId === target.decisionId &&
            update.origin.event.reason === `The code is ${code}.`

        const busyCode = word()
        const inCheckout = runningIn(checkout.path)
        assert.isTrue(inCheckout.processes().length > 0, "the active agent process was not found")
        yield* dispute(busyCode)
        const queued = yield* followQuietly(client, sessionId, asked.cursor, originOf(busyCode))
        assert.isFalse(queued.some(isEnd), "the active turn ended before the event queued")
        yield* answer(client, asked.request, asked.optionId)
        const noteEnd = (yield* followQuietly(client, sessionId, asked.cursor, isEnd)).at(-1)
        assert(noteEnd !== undefined)
        const busy = yield* followQuietly(client, sessionId, noteEnd.cursor, isEnd)
        assert.isTrue(textOf(busy).includes(busyCode), "the agent did not answer the queued event")

        // Let the idle timeout end the process, so the next event exercises native resume.
        yield* until(() => inCheckout.processes().length === 0)
        const idleCode = word()
        yield* dispute(idleCode)
        const idle = yield* followQuietly(
          client,
          sessionId,
          busy.at(-1)?.cursor ?? noteEnd.cursor,
          isEnd
        )
        assert.isTrue(idle.some(originOf(idleCode)), "the idle event prompt has no event origin")
        assert.isTrue(textOf(idle).includes(idleCode), "the resumed agent did not answer the event")
        yield* clean
      })
    )

    it.live(`lets ${agent} subscribe, list subscriptions and unsubscribe through MCP`, () =>
      Effect.gen(function* () {
        const { client, coordinator, sessionId, target, ready, clean } = yield* following(journey)
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            `Call mcp__kunkodo__subscribe once with these arguments: ${JSON.stringify({ target, idempotencyKey: "live-subscribe" })}. Use no other tools. Reply with just ok.`
          )
        })
        const subscribe = yield* allowWrite(client, sessionId, ready.cursor, "subscribe", {
          target
        })
        yield* answer(client, subscribe.request, subscribe.optionId)
        const subscribed = (yield* followQuietly(client, sessionId, subscribe.cursor, isEnd)).at(-1)
        assert(subscribed !== undefined)
        // Subscribing through the client returns the existing subscription.
        // The author confirms the MCP tool created it first.
        const { subscription } = yield* coordinator.Subscribe({
          sessionId,
          target,
          idempotencyKey: "read-followed-target"
        })
        assert.isTrue(subscription.createdBy.type === "agent", "the agent did not subscribe")
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            "Call mcp__kunkodo__list_subscriptions exactly once. Use no other tools. Reply with just the subscription id returned by the tool."
          )
        })
        const listed = yield* followQuietly(client, sessionId, subscribed.cursor, isEnd)
        assert.isTrue(
          textOf(listed).includes(subscription.id),
          "the agent did not list the subscription"
        )
        const removing = { subscriptionId: subscription.id }
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            `Call mcp__kunkodo__unsubscribe once with these arguments: ${JSON.stringify(removing)}. Use no other tools. Reply with just ok.`
          )
        })
        const unsubscribe = yield* allowWrite(
          client,
          sessionId,
          listed.at(-1)?.cursor ?? subscribed.cursor,
          "unsubscribe",
          removing
        )
        yield* answer(client, unsubscribe.request, unsubscribe.optionId)
        yield* followQuietly(client, sessionId, unsubscribe.cursor, isEnd)
        // A new subscription to the target can be made only after the old one ended.
        const refollow = yield* coordinator.Subscribe({
          sessionId,
          target,
          idempotencyKey: "refollow"
        })
        assert.isTrue(refollow.subscription.id !== subscription.id, "the agent did not unsubscribe")
        yield* clean
      })
    )
  }
})
