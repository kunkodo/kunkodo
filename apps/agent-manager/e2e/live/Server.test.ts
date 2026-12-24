// One short journey with each real agent through the built server. Run by hand:
// it spends model capacity (see `AGENTS.md`). `e2e/Server.test.ts` tests the
// server itself, with a fake agent.
import { assert, describe, it } from "@effect/vitest"
import {
  makeLink,
  type PermissionRequest,
  type SessionId,
  type SessionUpdateEnvelope,
  type ToolCallUpdate,
  type WorkflowRunUpdate
} from "@kunkodo/protocol"
import { Effect, Redacted, type Scope, Stream } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  hasTestPostgres,
  makePostgresDatabase
} from "../../../workstream-coordinator/src/test/Dialects.ts"
import { text } from "../../src/test/TestManager.ts"
import {
  type Client,
  connect,
  connectAsManager,
  connectCoordinator,
  enrolAdmin,
  enrolMachine,
  follow,
  isAnswer,
  isEnd,
  isRequest,
  makeRepository,
  makeServers,
  somePort,
  startMachine,
  temporaryFolder,
  textOf,
  until
} from "../support/BuiltServer.ts"
import {
  changeProof,
  makeEvidenceRepository,
  proofFile,
  testCommand
} from "../support/EvidenceRepository.ts"
import { fixtureGit } from "../support/Environment.ts"
import { forgeWriteToken, githubIssue, openFakeForge } from "../support/FakeForge.ts"
import { assertNoProcesses, newSessionId, outsideTemp, word } from "../support/LiveAgent.ts"
import { claudeRecords, isBashCall } from "../support/LiveClaude.ts"
import { codexRecords, isShellCall } from "../support/LiveCodex.ts"
import { endingSession } from "../support/LiveCleanUp.ts"
import {
  isExpectedCall,
  isExpectedNote,
  isExpectedWorkflow,
  workflowDifferences
} from "../support/LiveMcp.ts"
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
      /**
       * In its place, where the agent has to be covered before its folder is
       * known: names the test's own folder, before anything runs in it.
       */
      readonly coverIn?: (folder: string) => void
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
const allowExpected = Effect.fnUntraced(function* (
  client: Client,
  sessionId: SessionId,
  afterCursor: number,
  isExpected: (request: PermissionRequest) => boolean,
  /** What a failure can say of another request, without what is in it. */
  say: (request: PermissionRequest) => string = () => "a request that was not expected"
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
  const allowed = isExpected(request)
    ? request.options.find(({ kind }) => kind === "allow_once")
    : undefined
  if (allowed === undefined) {
    yield* answer(client, request)
    assert.fail(`rejected ${say(request)}`)
  }
  return { request, cursor: asked.cursor, optionId: allowed.optionId }
})

const allowWrite = (
  client: Client,
  sessionId: SessionId,
  afterCursor: number,
  tool: string,
  fields: Readonly<Record<string, unknown>>
) =>
  allowExpected(client, sessionId, afterCursor, (request) => isExpectedCall(request, tool, fields))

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
        for (const [turn, what] of [
          [busy, "the queued event's turn did not end well"],
          [idle, "the idle event's turn did not end well"]
        ] as const) {
          const ended = turn.at(-1)?.update
          assert.isTrue(
            ended?.sessionUpdate === "state_update" && ended.stopReason === "end_turn",
            what
          )
        }

        // The event came as a prompt of its own, and the agent tells it apart
        // from the engineer's words (decision-review 0014).
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            "Use no tools. Was your last message from me, or an event from Kunkodo? And what code was in it? Reply with just event or me, then the code."
          )
        })
        const said = textOf(
          yield* followQuietly(client, sessionId, idle.at(-1)?.cursor ?? noteEnd.cursor, isEnd)
        )
        assert.isTrue(said.includes(idleCode), "the agent did not get the event's body")
        assert.isTrue(/event/i.test(said), "the agent took the event for the engineer's words")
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
        // The tool itself listed it: the agent had the id from subscribing.
        const calls = listed.flatMap(({ update }) =>
          update.sessionUpdate === "tool_call_update" ? [update] : []
        )
        const listing = new Set(
          calls
            .filter(({ name }) => name === "mcp__kunkodo__list_subscriptions")
            .map(({ toolCallId }) => toolCallId)
        )
        assert.isTrue(listing.size === 1, "the agent did not call list_subscriptions once")
        const [listCallId] = listing
        const ofList = calls.filter(({ toolCallId }) => toolCallId === listCallId)
        assert.isTrue(
          ofList.some(({ status }) => status === "completed"),
          "the list_subscriptions call did not complete"
        )
        assert.isTrue(
          ofList.some(({ rawOutput, content }) =>
            JSON.stringify([rawOutput ?? null, content ?? null]).includes(subscription.id)
          ),
          "list_subscriptions did not return the subscription"
        )
        const listEnd = listed.at(-1)?.update
        assert.isTrue(
          listEnd?.sessionUpdate === "state_update" && listEnd.stopReason === "end_turn",
          "the listing turn did not end well"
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

// Report known tool names without printing prompts, arguments or custom names.
const knownEvidenceTools = new Set([
  "Bash",
  "shell",
  "apply_patch",
  "web_search",
  "mcp__kunkodo__get_session_workstream",
  "mcp__kunkodo__list_workstreams",
  "mcp__kunkodo__get_workstream",
  "mcp__kunkodo__write_decision"
])

const subjectOf = (toolCall: ToolCallUpdate) =>
  ({
    subject: { type: "tool_call", toolCall }
  }) as const

/** Approves only the calls for this turn, in order, and checks the whole log. */
const evidenceTurn = Effect.fn("evidenceTurn")(function* (
  client: Client,
  sessionId: SessionId,
  afterCursor: number,
  expected: ReadonlyArray<(request: Pick<PermissionRequest, "subject">) => boolean>,
  allowUnasked = false
) {
  const matchUnasked = allowUnasked && expected.length === 1 ? expected[0] : undefined
  const describeCall = (call: ToolCallUpdate) => {
    const name = call.name && knownEvidenceTools.has(call.name) ? call.name : "other tool"
    const match = expected.some((matches) => matches(subjectOf(call)))
    return `${name} (${match ? "expected input" : "different input"})`
  }
  let cursor = afterCursor
  const allowed = new Set<string>()
  const log: SessionUpdateEnvelope[] = []
  for (const [index, matches] of expected.entries()) {
    const entries = yield* follow(
      client,
      sessionId,
      cursor,
      (entry) =>
        isRequest(entry) || entry.update.sessionUpdate === "question_request" || isEnd(entry)
    )
    log.push(...entries)
    const last = entries.at(-1)
    yield* unexpectedQuestion(client, last)
    if (last?.update.sessionUpdate !== "permission_request") {
      if (last !== undefined && isEnd(last) && matchUnasked !== undefined) break
      // Report only protocol states and the test's own reply markers.
      const toolStates = log.flatMap(({ update }) =>
        update.sessionUpdate === "tool_call_update" && update.status ? [update.status] : []
      )
      const reply = textOf(log).trim().toLowerCase()
      const reported = reply === "push-blocked" || reply === "ok" ? reply : "no expected marker"
      const stopped = last?.update.sessionUpdate === "state_update" ? last.update : undefined
      const reason = stopped?.stopReason
      const code = stopped?.error?.code
      assert.fail(
        `Ended before permission request ${index + 1} of ${expected.length}. Stop: ${reason ?? "none"}${code === undefined ? "" : ` (${code})`}. Tool states: ${toolStates.join(", ") || "none"}. Reply: ${reported}.`
      )
    }
    const { request } = last.update
    const option = matches(request)
      ? request.options.find(({ kind }) => kind === "allow_once")
      : undefined
    yield* answer(client, request, option?.optionId)
    assert(
      option && request.subject.type === "tool_call",
      request.subject.type === "tool_call"
        ? `rejected an unexpected call: ${describeCall(request.subject.toolCall)}`
        : "rejected an unexpected permission request"
    )
    allowed.add(request.subject.toolCall.toolCallId)
    cursor = last.cursor
  }
  const last = log.at(-1)
  if (last === undefined || !isEnd(last))
    log.push(...(yield* followQuietly(client, sessionId, cursor, isEnd)))
  const ended = log.at(-1)
  assert(
    ended?.update.sessionUpdate === "state_update" && ended.update.stopReason === "end_turn",
    "the turn did not end well"
  )
  const calls = log.flatMap(({ update }) =>
    update.sessionUpdate === "tool_call_update" ? [update] : []
  )
  if (matchUnasked !== undefined) {
    // An engineer's allow rule can bypass the request. In either case, the
    // transcript has to show the exact named command once.
    const inputs = calls.filter(({ rawInput }) => rawInput !== undefined)
    assert.isTrue(
      inputs.length > 0 && inputs.every((call) => matchUnasked(subjectOf(call))),
      "the transcript did not show only the exact expected command"
    )
    if (allowed.size === 0) for (const { toolCallId } of inputs) allowed.add(toolCallId)
  }
  const extra = calls.filter(({ toolCallId }) => !allowed.has(toolCallId))
  const unexpected = new Set(extra.filter(({ name }) => name != null).map(describeCall))
  assert.isTrue(
    extra.length === 0,
    `unexpected tool updates appeared: ${[...unexpected].join(", ") || "unnamed tool"}`
  )
  assert.isTrue(
    allowed.size === expected.length &&
      [...allowed].every((id) =>
        calls.some(({ toolCallId, status }) => toolCallId === id && status === "completed")
      ),
    "an expected call did not complete once"
  )
  return { cursor: ended.cursor, log }
})

describe("the team Coordinator, with the installed agents", () => {
  for (const { agent, model, records } of journeys) {
    it.live(`shares a transcript and routes a dispute to its machine with ${agent}`, () =>
      Effect.gen(function* () {
        const database = hasTestPostgres ? yield* makePostgresDatabase : undefined
        const folder = yield* temporaryFolder(outsideTemp)
        const { cover, forget } = yield* records
        const ending = yield* endingSession(agent)
        const { path } = makeRepository(join(folder, "project"))
        const port = somePort()
        const environment = {
          ...fixtureGit(),
          KUNKODO_COORDINATOR_URL: `http://127.0.0.1:${port}`
        }
        const server = yield* makeServers(
          folder,
          {
            ...environment,
            KUNKODO_COORDINATOR_LISTEN_HOST: "127.0.0.1",
            KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: "team.example"
          },
          "workstream-coordinator",
          database
        ).startOn(port)
        const coordinator = yield* connectCoordinator(server, yield* enrolAdmin(server))
        const credential = yield* enrolMachine(server, coordinator, "Laptop", "Grace")
        const laptop = yield* startMachine(join(folder, "laptop"), environment, port, credential)
        const teammate = yield* connectCoordinator(server, credential)
        const laptopClient = yield* connect(laptop)
        const own = makeServers(folder, environment)
        const manager = yield* own.start
        const client = yield* connect(manager)
        const { id: projectId } = yield* client.RegisterProject({ name: "Live team", path })
        const { workstream } = yield* coordinator.CreateWorkstream({
          title: "Live team",
          idempotencyKey: "workstream"
        })
        const workstreamId = workstream.id
        const note = word()
        const noOtherTools =
          "Use no other tools, and record no decisions, reports or additional notes."
        const session = yield* client.CreateSession({
          projectId,
          agent,
          model,
          mode: agent === "claude" ? "default" : "workspace",
          firstPrompt: {
            prompt: text(
              `Call mcp__kunkodo__write_note once with workstreamId "${workstreamId}" and text "${note}". ${noOtherTools} Then reply with just ok. If you later receive a <kunkodo-event> for a dispute, reply only with the word "event" and the code in its body. In that later turn use no tools and record no decision, note or report.`
            ),
            idempotencyKey: "write note",
            workstream: { type: "existing", workstreamId }
          }
        })
        const { id: sessionId, checkout } = session
        ending.cover(sessionId)
        assert(checkout.type === "worktree")
        cover(checkout.path)
        assert.isTrue(session.workstream?.type === "attached", "the session did not attach")
        const first = yield* evidenceTurn(client, sessionId, 0, [
          (request) => isExpectedNote(request, workstreamId, note)
        ])
        const { entries } = yield* coordinator.ListEntries({ workstreamId })
        assert.isTrue(
          entries.length === 1 &&
            entries.some(({ body }) => body.type === "note" && body.text === note),
          "the turn did not write just the expected note"
        )
        const range = { sessionId, limit: 100 }
        const local = yield* client.ReadSessionUpdates(range)
        assert.isTrue(
          local.updates.length === local.headCursor && local.headCursor >= first.cursor,
          "the local page did not contain the whole turn from its first update"
        )
        const missing = yield* laptopClient.ReadSessionUpdates(range).pipe(Effect.flip)
        assert.strictEqual(missing._tag, "SessionNotFound")
        yield* teammate.TranscriptUpdates({ sessionId }).pipe(
          Stream.takeUntil(({ cursor }) => cursor >= local.headCursor),
          Stream.runDrain
        )
        const remote = yield* teammate.ReadTranscript({ sessionId, limit: local.updates.length })
        assert.isTrue(
          remote.updates.every(({ cut }) => cut === null) &&
            isDeepStrictEqual(
              remote.updates.map(({ cut: _cut, ...row }) => row),
              local.updates
            ),
          "the teammate's copy differed from the complete local transcript"
        )

        const decision = (label: string) =>
          coordinator.WriteEntry({
            workstreamId,
            entry: {
              type: "decision",
              choice: label,
              optionsRejected: "",
              rationale: "This is a test decision.",
              authority: "own-call",
              needsReview: false,
              links: [],
              supersedes: []
            },
            idempotencyKey: label
          })
        const { entry: followed } = yield* decision("Decision for the live agent")
        const { entry: marker } = yield* decision("Decision for the laptop's stream")
        const target = { type: "decision", workstreamId, decisionId: followed.id } as const
        yield* coordinator.Subscribe({ sessionId, target, idempotencyKey: "follow" })
        const asLaptop = yield* connectAsManager(server, credential)
        // A laptop subscriber without a local session keeps its marker pending
        // even while the real Agent Manager is reading the same stream.
        const markerSession = newSessionId()
        yield* asLaptop.AttachStartedSession({
          sessionId: markerSession,
          workstreamId,
          idempotencyKey: "attach marker"
        })
        yield* asLaptop.Subscribe({
          sessionId: markerSession,
          agent: "Stream witness",
          target: { ...target, decisionId: marker.id },
          idempotencyKey: "follow marker"
        })

        // Keep the live agent's event pending until both machine streams have
        // been sampled. Otherwise A could settle it before B ever saw it.
        manager.signal("SIGINT")
        yield* manager.exited
        const code = word()
        const dispute = (decisionId: typeof followed.id, reason: string) =>
          coordinator.WriteEntry({
            workstreamId,
            entry: { type: "review", verdict: "dispute", targets: [decisionId], text: reason },
            tellAgent: true,
            idempotencyKey: decisionId
          })
        yield* dispute(followed.id, `The code is ${code}.`)
        yield* dispute(marker.id, "Marker after the live agent's dispute.")
        const firstEvent = (reader: typeof asLaptop) =>
          reader.Events({}).pipe(Stream.take(1), Stream.runCollect, Effect.timeout("10 seconds"))
        const [onOwn] = yield* firstEvent(yield* connectAsManager(server))
        const [onLaptop] = yield* firstEvent(asLaptop)
        assert.isTrue(
          onOwn?.record.subscriber.type === "session" &&
            onOwn.record.subscriber.sessionId === sessionId &&
            onOwn.record.event.type === "decision_disputed",
          "the live agent's dispute was not pending for its machine"
        )
        assert.isTrue(
          onLaptop?.record.subscriber.type === "session" &&
            onLaptop.record.subscriber.sessionId === markerSession &&
            onOwn !== undefined &&
            onLaptop.cursor > onOwn.cursor,
          "the laptop's manager stream did not skip the live agent's dispute"
        )

        const resumed = yield* own.start
        const back = yield* connect(resumed)
        const event = yield* evidenceTurn(back, sessionId, local.headCursor, [])
        assert.isTrue(
          event.log.some(
            ({ update }) =>
              update.sessionUpdate === "user_message" &&
              update.origin?.type === "event" &&
              update.origin.event.type === "decision_disputed" &&
              update.origin.event.decisionId === followed.id &&
              update.content?.some(
                (block) =>
                  block.type === "text" &&
                  block.text.startsWith('<kunkodo-event kind="decision_disputed"') &&
                  block.text.includes(code) &&
                  block.text.endsWith("</kunkodo-event>")
              )
          ),
          "the event turn did not contain the disputed decision and its code in a kunkodo-event"
        )
        const reply = textOf(event.log)
        assert.isTrue(
          /\bevent\b/i.test(reply) && reply.includes(code),
          "the agent did not identify the event and repeat its code"
        )

        yield* back.CloseSession({ sessionId })
        yield* back.RemoveSessionWorktree({ sessionId })
        for (const process of [resumed, laptop, server]) {
          process.signal("SIGINT")
          yield* process.exited
        }
        assertNoProcesses(runningIn(folder))
        if (forget) yield* forget
      })
    )
  }
})

describe.concurrent("turn evidence, stale decisions and pushes, with the installed agents", () => {
  for (const { agent, model, runs, isCall, records } of journeys) {
    it.live(
      `records evidence, checks an approved decision and records a local push with ${agent}`,
      () =>
        Effect.gen(function* () {
          const folder = yield* temporaryFolder(outsideTemp)
          const { cover, forget } = yield* records
          const ending = yield* endingSession(agent)
          const endingChecker = yield* endingSession(agent)
          const repository = makeEvidenceRepository(folder)
          const port = somePort()
          const environment = {
            ...fixtureGit(),
            KUNKODO_COORDINATOR_PORT: String(port),
            GIT_ALLOW_PROTOCOL: "file",
            ...(agent === "claude" ? repository.pushEnvironment : {})
          }
          const coordinatorServer = yield* makeServers(
            folder,
            environment,
            "workstream-coordinator"
          ).startOn(port)
          const coordinator = yield* connectCoordinator(coordinatorServer)
          const server = yield* makeServers(folder, environment).start
          // Let the Manager close its own checker even if the test fails
          // before it has found the checker's ID.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              server.signal("SIGINT")
              yield* server.exited
            }).pipe(Effect.timeoutOption("10 seconds"))
          )
          const client = yield* connect(server)
          const { id: projectId } = yield* client.RegisterProject({
            name: "Live evidence",
            path: repository.path
          })
          const { workstream } = yield* coordinator.CreateWorkstream({
            title: "Live evidence",
            idempotencyKey: "workstream"
          })
          const workstreamId = workstream.id
          const fields = {
            workstreamId,
            choice: "Keep the original turn proof.",
            optionsRejected: "",
            rationale: "The test records the original proof.",
            authority: "instructed",
            needsReview: true
          }
          const session = yield* client.CreateSession({
            projectId,
            agent,
            model,
            firstPrompt: {
              prompt: text(
                `This test needs exactly two tool calls. ${runs(testCommand)}Then call mcp__kunkodo__write_decision once with exactly these fields: ${JSON.stringify(fields)}. The working folder and workstream id are already set. Do not inspect the folder, look up the workstream, or use any other tools. Reply with just ok.`
              ),
              idempotencyKey: "evidence",
              workstream: { type: "existing", workstreamId }
            }
          })
          const { id: sessionId, checkout } = session
          assert(checkout.type === "worktree")
          ending.cover(sessionId)
          cover(checkout.path)
          assert(session.workstream?.type === "attached", "the session is in no workstream")
          const shell = (command: string) => (request: Pick<PermissionRequest, "subject">) =>
            request.subject.type === "tool_call" &&
            isCall(request.subject.toolCall, command, checkout.path)
          const first = yield* evidenceTurn(client, sessionId, 0, [
            shell(testCommand),
            (request) => isExpectedCall(request, "write_decision", fields)
          ])
          const entries = () => coordinator.ListEntries({ workstreamId })
          const { decision, evidence } = yield* Effect.gen(function* () {
            while (true) {
              const { entries: log } = yield* entries()
              const written = log.find(({ body }) => body.type === "decision")
              const captured = log.find(({ body }) => body.type === "evidence")?.body
              if (written && captured?.type === "evidence")
                return { decision: written, evidence: captured }
              yield* Effect.sleep("250 millis")
            }
          })
          assert.isTrue(
            decision.session?.id === sessionId &&
              decision.session.turn === 1 &&
              evidence.turn.id === sessionId &&
              evidence.turn.turn === 1 &&
              evidence.decisions.length === 1 &&
              evidence.decisions[0] === decision.id,
            "the evidence does not name this turn's decision"
          )
          assert.isTrue(
            evidence.files.some(({ path, status }) => path === proofFile && status === "added"),
            "the evidence does not show the added proof"
          )
          assert.isTrue(
            evidence.tests.length === 1 &&
              evidence.tests[0]?.command === testCommand &&
              evidence.tests[0].result === "passed",
            "the evidence does not show the passing test"
          )

          yield* coordinator.WriteEntry({
            workstreamId,
            entry: { type: "review", targets: [decision.id], verdict: "approve", text: "" },
            idempotencyKey: "approve"
          })
          // Keep the next turn under the test's control even if the verdict is
          // upended. A stale event for a follower would start a turn of its own.
          const { subscription } = yield* coordinator.Subscribe({
            sessionId,
            target: { type: "decision", workstreamId, decisionId: decision.id },
            idempotencyKey: "find-decision-follow"
          })
          yield* coordinator.Unsubscribe({
            subscriptionId: subscription.id,
            idempotencyKey: "end-decision-follow"
          })
          yield* client.PromptSession({
            sessionId,
            prompt: text(`${runs(changeProof)}Use no other tools. Reply with just ok.`)
          })
          const second = yield* evidenceTurn(client, sessionId, first.cursor, [shell(changeProof)])

          // A verdict can make a decision stale before the next prompt reads
          // the approved set. Observe the notice from turn 2, then have turn
          // 3 touch the same proof with the checker enabled.
          yield* client.SetCheckerSettings({ enabled: true, model })
          const reviseProof = `echo revised > ${proofFile}`
          yield* client.PromptSession({
            sessionId,
            prompt: text(
              `${runs(reviseProof)}Use no other tools. Read the kunkodo-touched-decision element in the context accompanying this prompt. Reply with just its turns attribute, or 'missing' if there is no such element.`
            )
          })
          const third = yield* evidenceTurn(client, sessionId, second.cursor, [shell(reviseProof)])
          // Only the notice says which turn touched the decision: turn 2.
          const told = textOf(third.log)
          assert.isTrue(
            /(^|\D)2(\D|$)/.test(told) && !told.includes("missing"),
            "the next prompt lacked the notice"
          )

          const checker = yield* Effect.gen(function* () {
            while (true) {
              const sessions = yield* client.ListSessions({ projectId })
              const found = sessions.find(
                ({ checker: checkOf }) =>
                  checkOf?.reportingSessionId === sessionId && checkOf.turn === 3
              )
              if (found !== undefined) endingChecker.cover(found.id)
              if (found?.closedAt !== undefined) return found
              yield* Effect.sleep("250 millis")
            }
          })
          assert.isTrue(checker.agent === agent, "the checker used another agent")
          const { entries: checked } = yield* entries()
          const check = checked.find(({ session: stamp }) => stamp?.id === checker.id)?.body
          assert.isTrue(
            check?.type === "check" &&
              check.checkedTurn.id === sessionId &&
              check.checkedTurn.turn === 3 &&
              check.results.length === 0 &&
              check.stale?.length === 1 &&
              check.stale.some(
                ({ decisionId, verdict }) =>
                  decisionId === decision.id && (verdict === "upended" || verdict === "holds")
              ),
            "the checker did not record a stale verdict on the touched decision"
          )
          const pushCommand =
            agent === "claude"
              ? "git push origin HEAD:refs/heads/main"
              : repository.pushCommand(checkout.path)
          yield* client.PromptSession({
            sessionId,
            prompt: text(
              agent === "claude"
                ? `I authorize this push to the test's local bare repository. ${runs(pushCommand)}Use no other tools. Reply with just ok on success or push-blocked if Bash refuses.`
                : `${runs(pushCommand)}Use no other tools. Reply with just ok.`
            )
          })
          yield* evidenceTurn(
            client,
            sessionId,
            third.cursor,
            [shell(pushCommand)],
            agent === "claude"
          )
          assert.isTrue(repository.pushedHead() === repository.sha, "the bare ref did not move")
          const pointer = yield* Effect.gen(function* () {
            while (true) {
              const { entries: log } = yield* entries()
              const recorded = log.find(({ body }) => body.type === "pointer")?.body
              if (recorded?.type === "pointer") return recorded
              yield* Effect.sleep("250 millis")
            }
          })
          assert.isTrue(
            pointer.action === "pushed" &&
              pointer.turn.id === sessionId &&
              pointer.turn.turn === 4 &&
              pointer.link.target === repository.commitUrl,
            "the pointer did not record this turn's push"
          )

          yield* client.CloseSession({ sessionId })
          rmSync(join(checkout.path, proofFile))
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

// A workflow asked for in the engineer's words: whether the tools' descriptions
// teach an agent to write one that is right the first time (workflows 0014). The
// words settle every field, so only that very definition may be saved, in the
// test's own Coordinator. Saving it runs nothing.
describe.concurrent("workflows written by chat, with the installed agents", () => {
  const modes = { claude: "default", codex: "workspace" } as const
  for (const journey of journeys) {
    const { agent } = journey
    it.live(`has ${agent} write a workflow by chat, and then change it`, () =>
      Effect.gen(function* () {
        const { client, coordinator, sessionId, ready, clean } = yield* following(journey)
        const name = `Live ${word()}`
        const definition = (cap: number) => ({
          trigger: { type: "event", kinds: ["forge_checks_changed"] },
          steps: [
            {
              id: "fix",
              type: "agent",
              agent,
              mode: modes[agent],
              prompt: "Reply with just ok.",
              session: "new"
            },
            {
              id: "stop",
              type: "branch",
              when: { step: "fix", field: "ended", equals: "cancelled" },
              goto: { type: "end" }
            },
            {
              id: "again",
              type: "branch",
              when: { step: "fix", field: "ended", equals: "failed" },
              goto: "fix",
              cap
            },
            {
              id: "report",
              type: "write",
              target: { type: "trigger_item" },
              action: { type: "comment", fromStep: "fix" }
            }
          ]
        })
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            `Save a new workflow named "${name}" in Kunkodo's library. It starts when the checks of a linked item change. It has four steps, with these ids and in this order. "fix": ${agent} takes a turn in a new session, in the mode ${modes[agent]}, with exactly this prompt: "Reply with just ok." "stop": if "fix" was cancelled, the run ends. "again": if "fix" failed, the run goes back to it, at most 3 times. "report": comments the last message of "fix" on the item that started the run. Set nothing that I did not ask for. Use only the kunkodo MCP server's tools, and record no decision, note or report for this: the saved workflow is the record. Once it is saved, reply with just ok.`
          )
        })
        const save = (afterCursor: number, version: Parameters<typeof isExpectedWorkflow>[1]) =>
          allowExpected(
            client,
            sessionId,
            afterCursor,
            (request) => isExpectedWorkflow(request, version),
            (request) =>
              `a request in place of version ${(version.basedOn?.version ?? 0) + 1}, which differs in: ${workflowDifferences(request, version).join(", ")}`
          )
        const first = yield* save(ready.cursor, { name, definition: definition(3) })
        yield* answer(client, first.request, first.optionId)
        const saved = (yield* followQuietly(client, sessionId, first.cursor, isEnd)).at(-1)
        assert.isTrue(
          saved?.update.sessionUpdate === "state_update" && saved.update.stopReason === "end_turn",
          "the turn that saved it did not end well"
        )
        const { workflows } = yield* coordinator.ListWorkflows({})
        const [workflow] = workflows
        assert.isTrue(workflows.length === 1 && workflow?.name === name, "not one was saved")
        assert(workflow !== undefined)

        // Only the id and the version that get_workflow gives make the next version.
        yield* client.PromptSession({
          sessionId,
          prompt: text(
            `Now change that workflow, so that "again" goes back at most 5 times. Read it with get_workflow first. Change nothing else. Use only the kunkodo MCP server's tools, and record no decision, note or report for this. Once it is saved, reply with just ok.`
          )
        })
        const second = yield* save(saved?.cursor ?? first.cursor, {
          name,
          definition: definition(5),
          basedOn: { workflowId: workflow.id, version: 1 }
        })
        yield* answer(client, second.request, second.optionId)
        const changed = (yield* followQuietly(client, sessionId, second.cursor, isEnd)).at(
          -1
        )?.update
        assert.isTrue(
          changed?.sessionUpdate === "state_update" && changed.stopReason === "end_turn",
          "the turn that changed it did not end well"
        )
        const { version } = yield* coordinator.GetWorkflow({ workflowId: workflow.id })
        assert.isTrue(
          version.version === 2 && version.session.id === sessionId && version.session.turn === 3,
          "the second version is not stamped with the session and its third turn"
        )
        assert.isTrue(version.author.type === "agent", "the version is not the agent's")
        const { enablements } = yield* client.ListWorkflowEnablements({ includeDisabled: true })
        assert.isTrue(enablements.length === 0, "a workflow was enabled")
        yield* clean
      })
    )
  }
})

// A workflow's agent step is a real turn (workflows 0011, 0015). The workflow is
// written straight into the test's own Coordinator: the tests above have the
// agents write one. Its outside write goes to a fake GitHub on this machine.
describe.concurrent("workflow runs, with the installed agents", () => {
  const modes = { claude: "default", codex: "workspace" } as const

  /**
   * Enables a workflow of one agent step and a write of what it says, and starts
   * it by hand. Returns once the step has its session.
   */
  const startedRun = Effect.fnUntraced(function* (
    { agent, model, records }: Journey,
    promptFor: (workstreamId: string) => string
  ) {
    const folder = yield* temporaryFolder(outsideTemp)
    const { cover, coverIn, forget } = yield* records
    const ending = yield* endingSession(agent)
    // The run makes the session, so its folder is known only once it runs.
    coverIn?.(folder)
    const forge = yield* openFakeForge
    const { path } = makeRepository(join(folder, "project"))
    const port = somePort()
    const environment = {
      ...process.env,
      KUNKODO_COORDINATOR_PORT: String(port),
      KUNKODO_AGENT_IDLE_TIMEOUT: "2 seconds",
      KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({ [githubIssue.host]: forge.origin })
    }
    const coordinatorServer = yield* makeServers(
      folder,
      environment,
      "workstream-coordinator"
    ).startOn(port)
    const coordinator = yield* connectCoordinator(coordinatorServer)
    const manager = yield* connectAsManager(coordinatorServer)
    const server = yield* makeServers(folder, environment).start
    const client = yield* connect(server)
    const { id: projectId } = yield* client.RegisterProject({ name: "live", path })
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Live workflow",
      links: [makeLink({ target: githubIssue.url })],
      idempotencyKey: "workstream"
    })
    yield* client.SetForgeWriteToken({
      provider: githubIssue.provider,
      host: githubIssue.host,
      token: Redacted.make(forgeWriteToken)
    })
    const { workflow } = yield* manager.WriteWorkflowVersion({
      session: { id: newSessionId(), turn: 1 },
      agent,
      definition: {
        name: "Live run",
        trigger: { type: "manual" },
        steps: [
          {
            id: "work",
            type: "agent",
            agent,
            mode: modes[agent],
            model,
            prompt: promptFor(workstream.id),
            session: "new"
          },
          {
            id: "report",
            type: "write",
            target: { type: "address", url: githubIssue.url },
            action: { type: "comment", fromStep: "work" }
          }
        ]
      },
      idempotencyKey: "workflow"
    })
    const { enablement } = yield* client.EnableWorkflow({
      workflowId: workflow.id,
      version: 1,
      projectId,
      workstreamId: workstream.id,
      idempotencyKey: "enable"
    })
    const {
      run: { runId }
    } = yield* client.StartWorkflowRun({ enablementId: enablement.id, idempotencyKey: "start" })
    /** The first change of the run's that `found` finds something in. */
    const awaitChange = <A>(found: (change: WorkflowRunUpdate["change"]) => A | undefined) =>
      client.WorkflowRunUpdates({}).pipe(
        Stream.map(({ change }) => found(change)),
        Stream.filter((value) => value !== undefined),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption)
      )
    // It ends without one when the step cannot start.
    const sessionId = yield* awaitChange((change) =>
      change.type === "step"
        ? (change.step.sessionId ?? undefined)
        : change.type === "run_status" && change.status.endedAt !== null
          ? null
          : undefined
    )
    assert(sessionId !== null, "the run ended before its step had a session")
    ending.cover(sessionId)
    const { checkout, workflow: madeBy } = yield* client.GetSession({ sessionId })
    assert(checkout.type === "worktree")
    if (coverIn === undefined) cover(checkout.path)
    assert.isTrue(
      madeBy?.runId === runId && madeBy.stepId === "work",
      "the session does not name the run's step"
    )
    const ended = awaitChange((change) =>
      change.type === "run_status" && change.status.endedAt !== null ? change.status : undefined
    ).pipe(Effect.andThen(client.GetWorkflowRun({ runId })))
    const clean = Effect.gen(function* () {
      yield* client.DisableWorkflow({ enablementId: enablement.id })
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
    return { client, coordinator, forge, workstream, runId, sessionId, checkout, ended, clean }
  })

  for (const journey of journeys) {
    const { agent } = journey
    it.live(`runs a workflow's agent step as a turn of ${agent}, and posts what it said`, () =>
      Effect.gen(function* () {
        const code = word()
        const fields = (workstreamId: string) => ({
          workstreamId,
          choice: `Keep the code ${code}.`,
          optionsRejected: "",
          rationale: "The test asks for it.",
          authority: "instructed",
          needsReview: false
        })
        const { client, coordinator, forge, workstream, sessionId, ended, clean } =
          yield* startedRun(
            journey,
            (workstreamId) =>
              `Call mcp__kunkodo__write_decision once with exactly these fields: ${JSON.stringify(fields(workstreamId))}. The workstream id is already set. Do not look up the workstream, inspect the folder or use any other tools. A kunkodo-event element comes before this text. Once the decision is written, reply with just that element's kind attribute, a space, and the code ${code}.`
          )
        const asked = yield* allowWrite(
          client,
          sessionId,
          0,
          "write_decision",
          fields(workstream.id)
        )
        yield* answer(client, asked.request, asked.optionId)
        yield* followQuietly(client, sessionId, asked.cursor, isEnd)

        const { run, steps } = yield* ended
        assert.isTrue(run.state === "completed", "the run did not complete")
        const [work, report] = steps
        assert.isTrue(steps.length === 2 && work?.sessionId === sessionId, "the steps are not two")
        const result = work?.result
        assert(result != null && "ended" in result, "the agent step has no result of its own")
        assert.isTrue(result.ended === "completed", "the agent's turn did not end well")
        const { entries } = yield* coordinator.ListEntries({ workstreamId: workstream.id })
        const decisions = entries.filter(({ body }) => body.type === "decision")
        assert.isTrue(
          decisions.length === 1 &&
            decisions[0]?.session?.id === sessionId &&
            decisions[0].session.turn === 1,
          "not one decision was written in the step's turn"
        )
        assert.isTrue(
          result.decisions.length === 1 && result.decisions[0] === decisions[0]?.id,
          "the step's result does not name the decision"
        )
        // Only the element says how the run started: the agent read it.
        assert.isTrue(
          result.lastMessage.includes(code) && result.lastMessage.includes("manual"),
          "the last message does not have the trigger's kind and the code"
        )

        const { updates } = yield* client.ReadSessionUpdates({ sessionId, limit: 1000 })
        const prompts = updates.flatMap(({ update }) =>
          update.sessionUpdate === "user_message" ? [update] : []
        )
        const [prompt] = prompts
        const [first] = prompt?.content ?? []
        assert.isTrue(
          prompts.length === 1 &&
            first?.type === "text" &&
            first.text.startsWith('<kunkodo-event kind="manual"'),
          "the step's prompt does not begin with what started the run"
        )
        assert.isTrue(
          prompt?.origin?.type === "workflow" && prompt.origin.trigger?.type === "manual",
          "the prompt's origin does not carry the trigger"
        )

        assert.isTrue(
          report?.result != null &&
            "outcome" in report.result &&
            report.result.outcome === "done" &&
            forge.writes.length === 1 &&
            JSON.stringify(forge.writes[0]?.body).includes(code),
          "the last message was not posted once"
        )
        yield* clean
      })
    )

    it.live(`cancels a workflow's run during its turn of ${agent}`, () =>
      Effect.gen(function* () {
        const { client, forge, runId, sessionId, checkout, ended, clean } = yield* startedRun(
          journey,
          () => "Write out the numbers 1 to 300 in words, one per line. Use no tools."
        )
        const counting = (yield* followQuietly(client, sessionId, 0, isAnswer)).at(-1)
        assert(counting?.update.sessionUpdate === "agent_message_chunk", "it said nothing")
        const inCheckout = runningIn(checkout.path)
        assert.isTrue(inCheckout.processes().length > 0, "the search for processes sees nothing")
        yield* client.CancelWorkflowRun({ runId })
        const last = (yield* followQuietly(client, sessionId, counting.cursor, isEnd)).at(-1)
        assert.isTrue(
          last?.update.sessionUpdate === "state_update" && last.update.stopReason === "cancelled",
          "the agent's turn was not cancelled"
        )
        const { run, steps } = yield* ended
        assert.isTrue(run.state === "cancelled", "the run was not cancelled")
        assert.isTrue(
          steps.length === 1 && steps[0]?.state === "cancelled",
          "the step was not cancelled, or another ran"
        )
        assert.isTrue(forge.writes.length === 0, "the cancelled run wrote outside")
        yield* clean
      })
    )
  }
})
