// The server as it is built, as a process of its own, with a fake Codex in
// place of a model. What it starts is real: processes, worktrees, a database.
// Who may connect is tested in `src/Server.test.ts`.
import { assert, it } from "@effect/vitest"
import { AgentManagerClient } from "@kunkodo/client"
import { clientTokenPath } from "@kunkodo/data-directory"
import {
  type FirstPrompt,
  type PermissionRequest,
  type SessionId,
  type SessionListCursor,
  type SessionUpdateEnvelope,
  subscriberSession,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Fiber, Layer, Option, Redacted, type Scope, Stream } from "effect"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { kunkodoInstructions } from "../src/AgentMcp.ts"
import { requiredVersion as claudeVersion } from "../src/drivers/ClaudeCli.ts"
import { requiredVersion as codexVersion } from "../src/drivers/CodexCli.ts"
import { isolatedGit } from "../src/test/TestGit.ts"
import { statelessRequest } from "../src/test/McpHttp.ts"
import { brief, text } from "../src/test/TestManager.ts"
import { exampleDefinition } from "../src/WorkflowTools.ts"
import {
  type Client,
  connect,
  connectCoordinator,
  endingAllIn,
  follow,
  isAnswer,
  isEnd,
  isRequest,
  makeRepository,
  makeServers,
  opensFor,
  proofFor,
  somePort,
  temporaryFolder,
  textOf,
  tokenOf,
  until,
  urlOf
} from "./support/BuiltServer.ts"
import { installFakeCodex } from "./support/FakeCodexHome.ts"
import { processesIn } from "./support/Processes.ts"

/** What a test has to itself. */
interface Place {
  readonly folder: string
  readonly repository: ReturnType<typeof makeRepository>
  readonly codex: ReturnType<typeof installFakeCodex>
  readonly start: ReturnType<typeof makeServers>["start"]
  /** On a port that the test names: the one that a client still tries. */
  readonly startOn: ReturnType<typeof makeServers>["startOn"]
  readonly startCoordinator: ReturnType<typeof makeServers>["start"]
  /** What its servers have logged. */
  readonly log: () => string
}

const e2e = <E>(
  name: string,
  test: (place: Place) => Effect.Effect<void, E, Scope.Scope>,
  coordinatorEnvironment: NodeJS.ProcessEnv = {}
) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder(tmpdir())
      // All of it is the test's own.
      yield* endingAllIn(folder)
      const [home, temp] = [join(folder, "home"), join(folder, "tmp")]
      mkdirSync(home)
      mkdirSync(temp)
      const codex = installFakeCodex(folder)
      // Nothing of the engineer's but PATH, which has git.
      const coordinatorPort = somePort()
      const environment = {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: temp,
        KUNKODO_CLAUDE_PATH: join(folder, "no claude"),
        ...codex.environment,
        ...isolatedGit,
        KUNKODO_COORDINATOR_PORT: String(coordinatorPort)
      }
      const { start, startOn, log } = makeServers(folder, environment)
      const coordinator = makeServers(
        folder,
        { ...environment, ...coordinatorEnvironment },
        "workstream-coordinator"
      )
      const startCoordinator = coordinator.startOn(coordinatorPort)
      const repository = makeRepository(join(folder, "my project"))
      const forbidden = () =>
        codex.journal().flatMap((entry) => (entry.event === "forbidden" ? [entry.what] : []))
      // At once: the driver copes with a refusal, or tries again for long.
      const refused = until(() => forbidden().length > 0).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.die(new Error(`Forbidden by the fake Codex: ${forbidden().join(", ")}`))
          )
        )
      )
      yield* Effect.raceFirst(
        test({ folder, repository, codex, start, startOn, startCoordinator, log }),
        refused
      ).pipe(
        Effect.tap(() => Effect.sync(() => assert.deepStrictEqual(forbidden(), []))),
        Effect.onError(() =>
          Effect.sync(() => {
            console.error(`The log of the servers in "${name}":\n${log()}`)
            const coordinatorLog = coordinator.log()
            if (coordinatorLog !== "") console.error(coordinatorLog)
          })
        )
      )
    })
  )

/** A project and a session in it, with a worktree of its own. */
const newSession = Effect.fnUntraced(function* (client: Client, { repository }: Place) {
  const projects = yield* client.ListProjects({})
  const project =
    projects[0] ??
    // A folder inside it does as well.
    (yield* client.RegisterProject({ name: "project", path: join(repository.path, "src") }))
  const session = yield* client.CreateSession({ projectId: project.id, agent: "codex" })
  assert(session.checkout.type === "worktree")
  return { project, sessionId: session.id, checkout: session.checkout }
})

const prompt = (client: Client, sessionId: SessionId, words: string) =>
  client.PromptSession({ sessionId, prompt: text(words) })

const firstPrompts = Effect.fnUntraced(function* (place: Place) {
  const client = yield* connect(yield* place.start)
  const project = yield* client.RegisterProject({ name: "project", path: place.repository.path })
  const create = (firstPrompt: FirstPrompt) =>
    client.CreateSession({
      projectId: project.id,
      agent: "codex",
      checkout: "shared",
      firstPrompt
    })
  const awaitAnswer = (sessionId: SessionId, answer: string) =>
    follow(client, sessionId, 0, isEnd).pipe(
      Effect.map((log) => assert.strictEqual(textOf(log), answer))
    )
  return { client, project, create, awaitAnswer }
})

e2e(
  "runs Codex first prompts, reports an unavailable Coordinator, and attaches when it returns",
  (place) =>
    Effect.gen(function* () {
      const { client, project, create, awaitAnswer } = yield* firstPrompts(place)
      const offline = {
        prompt: text("say no Coordinator"),
        idempotencyKey: "offline",
        workstream: { type: "new" }
      } as const
      const startedOffline = yield* create(offline)
      assert.deepStrictEqual(startedOffline.workstream, { type: "failed", reason: "token" })
      assert.isFalse(existsSync(join(place.folder, "data", "workstream-coordinator")))
      yield* awaitAnswer(startedOffline.id, "no Coordinator")

      const running = yield* place.startCoordinator
      const coordinator = yield* connectCoordinator(running)
      assert.isNull(
        (yield* coordinator.FindSessionWorkstream({ sessionId: startedOffline.id })).workstream
      )
      const inNew = {
        prompt: text("say new workstream\nAnother line"),
        idempotencyKey: "new",
        workstream: { type: "new" }
      } as const
      const fresh = yield* create(inNew)
      assert.strictEqual(fresh.title, "say new workstream")
      assert(fresh.workstream?.type === "attached")
      const found = yield* coordinator.GetWorkstream({
        workstreamId: fresh.workstream.workstreamId
      })
      assert.strictEqual(found.workstream.title, fresh.title)
      assert.strictEqual(found.workstream.stage, "active")
      assert.deepStrictEqual(
        found.sessions.map(({ sessionId }) => sessionId),
        [fresh.id]
      )
      yield* awaitAnswer(fresh.id, "new workstream\nAnother line")
      const repeated = yield* create(inNew)
      assert.strictEqual(repeated.id, fresh.id)
      assert.deepStrictEqual(repeated.workstream, fresh.workstream)

      const { workstream: backlog } = yield* coordinator.CreateWorkstream({
        title: "Existing workstream",
        idempotencyKey: "backlog"
      })
      const existing = yield* create({
        prompt: text("say existing"),
        idempotencyKey: "existing",
        workstream: { type: "existing", workstreamId: backlog.id }
      })
      assert(existing.workstream?.type === "attached")
      assert.strictEqual(existing.workstream.workstreamId, backlog.id)
      const activated = yield* coordinator.GetWorkstream({ workstreamId: backlog.id })
      assert.strictEqual(activated.workstream.stage, "active")
      assert.deepStrictEqual(
        activated.sessions.map(({ sessionId }) => sessionId),
        [existing.id]
      )
      yield* awaitAnswer(existing.id, "existing")

      // The port is down now but the token still exists.
      running.signal("SIGTERM")
      yield* running.exited
      const afterShutdown = yield* create({ ...offline, idempotencyKey: "stopped" })
      assert.deepStrictEqual(afterShutdown.workstream, { type: "failed", reason: "challenge" })
      yield* awaitAnswer(afterShutdown.id, "no Coordinator")

      // The running Agent Manager picks up the new token on its next call.
      rmSync(clientTokenPath(running.dataDir))
      const restarted = yield* place.startCoordinator
      const back = yield* connectCoordinator(restarted)
      assert.isNull((yield* back.FindSessionWorkstream({ sessionId: afterShutdown.id })).workstream)
      assert.strictEqual((yield* back.ListWorkstreams({})).workstreams.length, 2)
      const retryOffline = yield* create(offline)
      assert.strictEqual(retryOffline.id, startedOffline.id)
      assert.deepStrictEqual(retryOffline.workstream, startedOffline.workstream)
      assert.strictEqual((yield* client.ListSessions({ projectId: project.id })).length, 4)
      const afterRestart = yield* create({
        prompt: text("say connected again"),
        idempotencyKey: "reconnected",
        workstream: { type: "existing", workstreamId: backlog.id }
      })
      assert(afterRestart.workstream?.type === "attached")
      assert.strictEqual(
        (yield* back.FindSessionWorkstream({ sessionId: afterRestart.id })).workstream?.id,
        backlog.id
      )
      yield* awaitAnswer(afterRestart.id, "connected again")
    })
)

e2e("bounds a stalled Coordinator proof and runs the first prompt", (place) =>
  Effect.gen(function* () {
    const running = yield* place.startCoordinator
    const { create, awaitAnswer } = yield* firstPrompts(place)
    yield* Effect.acquireRelease(
      Effect.sync(() => running.signal("SIGSTOP")),
      () => Effect.sync(() => running.signal("SIGCONT"))
    )
    // Allow up to three extra seconds, as a slow runner may need, for the local session setup.
    const session = yield* create({
      prompt: text("say proof timed out"),
      idempotencyKey: "stalled-proof",
      workstream: { type: "new" }
    }).pipe(Effect.timeout("6 seconds"))
    assert.deepStrictEqual(session.workstream, { type: "failed", reason: "challenge" })
    yield* awaitAnswer(session.id, "proof timed out")
  })
)

e2e(
  "reports an unconfirmed Coordinator write on time and exposes the attachment when it commits",
  (place) =>
    Effect.gen(function* () {
      const running = yield* place.startCoordinator
      const { create, awaitAnswer } = yield* firstPrompts(place)
      const session = yield* Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => running.signal("SIGCONT")))
        const pending = yield* create({
          prompt: text("say write timed out"),
          idempotencyKey: "stalled-write",
          workstream: { type: "new" }
        }).pipe(Effect.timeout("6 seconds"), Effect.forkChild)
        // The built Coordinator has accepted the authenticated write.
        yield* until(() =>
          existsSync(join(place.folder, "coordinator-attachment-before-commit"))
        ).pipe(Effect.timeout("5 seconds"))
        const unconfirmed = yield* Fiber.join(pending)
        assert.deepStrictEqual(unconfirmed.workstream, { type: "failed", reason: "unconfirmed" })
        yield* awaitAnswer(unconfirmed.id, "write timed out")
        return unconfirmed
      }).pipe(Effect.scoped)

      const coordinator = yield* connectCoordinator(running)
      const { workstream } = yield* coordinator.FindSessionWorkstream({ sessionId: session.id })
      assert.strictEqual(workstream?.title, "say write timed out")
    }),
  {
    NODE_OPTIONS: `--import=${new URL("./support/PauseCoordinatorWrite.mjs", import.meta.url).href}`
  }
)

e2e("reports a refusal to attach to a missing workstream and runs the first prompt", (place) =>
  Effect.gen(function* () {
    const running = yield* place.startCoordinator
    const { create, awaitAnswer } = yield* firstPrompts(place)
    const session = yield* create({
      prompt: text("say workstream missing"),
      idempotencyKey: "missing-workstream",
      workstream: {
        type: "existing",
        workstreamId: WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
      }
    })
    assert.deepStrictEqual(session.workstream, { type: "failed", reason: "workstream_not_found" })
    yield* awaitAnswer(session.id, "workstream missing")
    const coordinator = yield* connectCoordinator(running)
    assert.isNull((yield* coordinator.FindSessionWorkstream({ sessionId: session.id })).workstream)
  })
)

e2e(
  "lets the fake Codex write a note and a decision into its session's workstream through MCP",
  (place) =>
    Effect.gen(function* () {
      const coordinator = yield* connectCoordinator(yield* place.startCoordinator)
      const server = yield* place.start
      const client = yield* connect(server)
      const project = yield* client.RegisterProject({
        name: "project",
        path: place.repository.path
      })
      const session = yield* client.CreateSession({
        projectId: project.id,
        agent: "codex",
        checkout: "shared",
        firstPrompt: {
          prompt: text("say ready"),
          idempotencyKey: "mcp",
          workstream: { type: "new", title: "Through MCP" }
        }
      })
      assert(session.workstream?.type === "attached")
      const own = session.workstream.workstreamId
      let cursor = 0
      /** Runs one prompt to its end, and returns what the agent answered. */
      /** The titles of what the engineer was asked, in order. */
      const asked: Array<string> = []
      /** Runs one prompt to its end, answering a permission request as told. */
      const ask = Effect.fnUntraced(function* (words: string, allowed = true) {
        const { cursor: sent } = yield* prompt(client, session.id, words)
        let log = yield* follow(client, session.id, Math.max(cursor, sent - 1), isRequestOrEnd)
        const last = log.at(-1)?.update
        if (last?.sessionUpdate === "permission_request") {
          asked.push(last.request.title)
          if (last.request.title === "Record a decision in this session's workstream?") {
            writeFileSync(join(place.repository.path, "src", "change.txt"), "evidence\n")
            place.repository.git("add", "src/change.txt")
            place.repository.git("commit", "-m", "Record a change")
          }
          if (allowed) yield* allow(client, last.request)
          else
            yield* client.ResolvePermissionRequest({
              requestId: last.request.id,
              outcome: { outcome: "selected", optionId: "reject_once" }
            })
          log = [...log, ...(yield* follow(client, session.id, log.at(-1)?.cursor ?? 0, isEnd))]
        }
        cursor = log.at(-1)?.cursor ?? cursor
        return textOf(log)
      })
      const started = yield* follow(client, session.id, 0, isEnd)
      cursor = started.at(-1)?.cursor ?? 0
      // Codex has started the server: no notice says otherwise.
      assert.deepStrictEqual(
        started.flatMap(({ update }) => (update.sessionUpdate === "notice" ? [update.title] : [])),
        []
      )
      const mcp = (tool: string, input: object, allowed?: boolean) =>
        ask(`mcp ${tool} ${JSON.stringify(input)}`, allowed)

      // Turn 2: it finds its workstream, without asking: reads are approved.
      assert.include(yield* mcp("get_session_workstream", {}), own)
      assert.deepStrictEqual(asked, [])
      // Turns 3 to 5: a note, written once although it was asked twice with
      // its key, and a decision, each asked about first, in Workspace.
      const note = { workstreamId: own, text: "Found it", idempotencyKey: "found" }
      assert.notMatch(yield* mcp("write_note", note), /^error:/)
      assert.notMatch(yield* mcp("write_note", note), /^error:/)
      assert.notMatch(
        yield* mcp("write_decision", {
          workstreamId: own,
          choice: "Keep it",
          optionsRejected: "",
          rationale: "It works",
          authority: "own-call",
          needsReview: true
        }),
        /^error:/
      )
      assert.deepStrictEqual(asked, [
        "Write a note in this session's workstream?",
        "Write a note in this session's workstream?",
        "Record a decision in this session's workstream?"
      ])
      // Turn 6: the engineer says no, and nothing is written.
      const declined = yield* mcp("write_report", { workstreamId: own, text: "No" }, false)
      assert.match(declined, /^error: user rejected/)
      const entries = yield* Effect.gen(function* () {
        while (true) {
          const list = yield* coordinator.ListEntries({ workstreamId: own })
          if (list.entries.some(({ body }) => body.type === "evidence")) return list.entries
          yield* Effect.sleep("50 millis")
        }
      })
      assert.deepStrictEqual(
        entries.map(({ author, session: stamped, body }) => ({
          author,
          session: stamped,
          type: body.type
        })),
        [
          {
            author: { type: "agent", name: "Codex" },
            session: { id: session.id, turn: 3 },
            type: "note"
          },
          {
            author: { type: "agent", name: "Codex" },
            session: { id: session.id, turn: 5 },
            type: "decision"
          },
          {
            author: { type: "agent", name: "Codex" },
            session: { id: session.id, turn: 5 },
            type: "evidence"
          }
        ]
      )
      const [, decidedOnTurn, evidenceEntry] = entries
      const evidence = evidenceEntry?.body
      assert(decidedOnTurn?.body.type === "decision")
      assert(evidence?.type === "evidence")
      assert.deepStrictEqual(evidence.decisions, [decidedOnTurn.id])
      assert.deepStrictEqual(evidence.lateDecisions, [])
      assert.deepStrictEqual(evidence.commits, [
        { sha: place.repository.git("rev-parse", "HEAD"), subject: "Record a change" }
      ])
      assert.deepStrictEqual(evidence.files, [
        {
          path: "src/change.txt",
          status: "added",
          added: 1,
          removed: 0,
          hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 }]
        }
      ])
      assert.isFalse(evidence.cut)
      assert.include(evidence.diff, "+evidence")
      assert.isAbove(evidence.span.toCursor, evidence.span.fromCursor)

      // Another workstream: the Coordinator refuses, and nothing is written.
      const { workstream: other } = yield* coordinator.CreateWorkstream({
        title: "Someone else's",
        idempotencyKey: "other"
      })
      const refused = yield* mcp("write_note", { workstreamId: other.id, text: "Not mine" })
      assert.match(refused, /^error: .*only to its own session's workstream/)
      assert.deepStrictEqual(
        (yield* coordinator.ListEntries({ workstreamId: other.id })).entries,
        []
      )

      // In a mode that never asks, a write is refused without asking, and a
      // read still runs. A stricter mode has a new process, with a new token.
      yield* client.SetSessionConfig({
        sessionId: session.id,
        configId: "mode",
        value: "workspace-never-ask"
      })
      const before = asked.length
      const unasked = yield* mcp("write_note", { workstreamId: own, text: "Unasked" })
      assert.match(unasked, /^error: .*approval policy is never/)
      assert.include(yield* mcp("get_session_workstream", {}), own)
      assert.strictEqual(asked.length, before)
      assert.strictEqual((yield* coordinator.ListEntries({ workstreamId: own })).entries.length, 3)

      // With full access nobody is asked, as Codex runs an MCP call under the
      // policy `never` with no sandbox: the write runs.
      yield* client.SetSessionConfig({
        sessionId: session.id,
        configId: "mode",
        value: "full-access"
      })
      const unrestricted = yield* mcp("write_note", { workstreamId: own, text: "Full access" })
      assert.notMatch(unrestricted, /^error:/)
      assert.strictEqual(asked.length, before)
      const afterAll = (yield* coordinator.ListEntries({ workstreamId: own })).entries
      assert.deepStrictEqual(
        afterAll.map(({ body }) => (body.type === "note" ? body.text : body.type)),
        ["Found it", "decision", "evidence", "Full access"]
      )

      const decided = afterAll.find(({ body }) => body.type === "decision")
      assert(decided !== undefined)
      const review = yield* coordinator.WriteEntry({
        workstreamId: own,
        entry: {
          type: "review",
          verdict: "dispute",
          targets: [decided.id],
          text: "Reconsider it."
        },
        idempotencyKey: "dispute-for-stream",
        tellAgent: true
      })
      const told = yield* follow(client, session.id, cursor, isEnd)
      assert.include(textOf(told), "decision_disputed")
      assert.isTrue(
        told.some(
          ({ update }) =>
            update.sessionUpdate === "user_message" &&
            update.origin?.type === "event" &&
            update.origin.event.type === "decision_disputed" &&
            update.origin.event.decisionId === decided.id
        )
      )
      yield* coordinator.Changes({ afterCursor: review.cursor - 1 }).pipe(
        Stream.filter(
          ({ change }) =>
            change.type === "event" &&
            change.record.sourceEntryId === review.entry.id &&
            change.record.delivery.type === "delivered"
        ),
        Stream.take(1),
        Stream.runDrain
      )

      // The token it was given, which only its own process has.
      const opened = place.codex
        .journal()
        .flatMap((entry) => (entry.event === "opened" ? [entry] : []))
      const { url, headers } = opened.at(-1)?.mcp ?? assert.fail("The fake Codex opened no thread")
      assert.strictEqual(url, `http://127.0.0.1:${server.port}/mcp`)
      const status = (with_: Record<string, string>) =>
        statelessRequest(server.port, "tools/list", {}, with_).pipe(
          Effect.map((answer) => answer.status)
        )
      assert.strictEqual(yield* status(headers), 200)
      assert.strictEqual(yield* status({}), 403)
      assert.strictEqual(
        yield* status(
          Object.fromEntries(Object.keys(headers).map((name) => [name, "x".repeat(43)]))
        ),
        403
      )

      // It still opens the server after a restart of the Agent Manager.
      server.signal("SIGTERM")
      yield* server.exited
      const restarted = yield* place.startOn(server.port)
      assert.strictEqual(yield* status(headers), 200)
      const read = yield* statelessRequest(
        restarted.port,
        "tools/call",
        { name: "get_workstream", arguments: { workstreamId: own } },
        headers
      )
      assert.include(JSON.stringify(read.message?.result?.structuredContent), "Found it")

      // And no longer once the session is closed.
      const again = yield* connect(restarted)
      yield* again.CloseSession({ sessionId: session.id })
      assert.strictEqual(yield* status(headers), 403)
      assert.notInclude(place.log(), Object.values(headers)[0] ?? "no token")
    })
)

e2e("lets the fake Codex save a workflow in the library through MCP and read it back", (place) =>
  Effect.gen(function* () {
    const coordinator = yield* connectCoordinator(yield* place.startCoordinator)
    const client = yield* connect(yield* place.start)
    const { sessionId } = yield* newSession(client, place)
    let cursor = 0
    /** Calls one tool in a turn of its own, allowing it if that is asked. */
    const mcp = Effect.fnUntraced(function* (tool: string, input: object, asks = false) {
      const { cursor: sent } = yield* prompt(
        client,
        sessionId,
        `mcp ${tool} ${JSON.stringify(input)}`
      )
      let log = yield* follow(client, sessionId, Math.max(cursor, sent - 1), isRequestOrEnd)
      const last = log.at(-1)?.update
      assert.strictEqual(last?.sessionUpdate === "permission_request", asks, tool)
      if (last?.sessionUpdate === "permission_request") {
        assert.strictEqual(last.request.title, "Save a workflow in the library?")
        assert.include(last.request.description ?? "", "Saving it runs nothing.")
        yield* allow(client, last.request)
        log = yield* follow(client, sessionId, log.at(-1)?.cursor ?? 0, isEnd)
      }
      cursor = log.at(-1)?.cursor ?? cursor
      return textOf(log)
    })

    // Turn 1: a wrong one is refused with what to change, and nothing is saved.
    const { trigger, steps } = exampleDefinition
    const wrong = yield* mcp(
      "write_workflow",
      { name: "Review decisions", definition: { trigger, steps: steps.slice(1) } },
      true
    )
    assert.match(wrong, /^error: Nothing was saved\. Change this in the workflow/)
    assert.include(wrong, 'names the step "review", which is not in the workflow')
    assert.deepStrictEqual((yield* coordinator.ListWorkflows({})).workflows, [])

    // Turn 2: the session is in no workstream, which the library does not need.
    const saved = JSON.parse(
      yield* mcp(
        "write_workflow",
        { name: "Review decisions", definition: exampleDefinition },
        true
      )
    )
    assert.strictEqual(saved.version, 1)
    const { workflow, version } = yield* coordinator.GetWorkflow({ workflowId: saved.workflowId })
    assert.strictEqual(workflow.name, "Review decisions")
    assert.deepStrictEqual(version.author, { type: "agent", name: "Codex" })
    assert.deepStrictEqual(version.session, { id: sessionId, turn: 2 })
    assert.deepStrictEqual<unknown>(version.body, {
      type: "data",
      definition: { name: "Review decisions", ...exampleDefinition }
    })
    // Saved is not enabled.
    assert.deepStrictEqual((yield* client.ListWorkflowEnablements({})).enablements, [])

    // It is listed and read without asking, and what is read makes the next version.
    const listed = JSON.parse(yield* mcp("list_workflows", {}))
    assert.deepStrictEqual(listed, { workflows: [workflow] })
    const read = JSON.parse(yield* mcp("get_workflow", { name: "review decisions" }))
    assert.deepStrictEqual(read.definition, exampleDefinition)
    const next = {
      name: "Review decisions",
      definition: { ...read.definition, trigger: { type: "manual" } },
      basedOn: { workflowId: read.workflow.id, version: read.version.version }
    }
    assert.strictEqual(JSON.parse(yield* mcp("write_workflow", next, true)).version, 2)
    // The same call again saves nothing twice.
    assert.include(yield* mcp("write_workflow", next, true), "has a newer version, 2")
    const latest = yield* coordinator.GetWorkflow({ workflowId: workflow.id })
    assert.strictEqual(latest.workflow.latestVersion, 2)
    assert(latest.version.body.type === "data")
    assert.deepStrictEqual(latest.version.body.definition.trigger, { type: "manual" })

    // Enabled by the engineer, its step is told what started the run, by the
    // rule for events, and then does as its prompt says.
    const step = { ...exampleDefinition.steps[0], mode: "workspace", prompt: "say done" }
    yield* mcp(
      "write_workflow",
      {
        ...next,
        definition: { trigger: { type: "manual" }, steps: [step] },
        basedOn: { workflowId: workflow.id, version: 2 }
      },
      true
    )
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Reviewed",
      idempotencyKey: "reviewed"
    })
    const [project] = yield* client.ListProjects({})
    assert(project !== undefined)
    const { enablement } = yield* client.EnableWorkflow({
      workflowId: workflow.id,
      version: 3,
      projectId: project.id,
      workstreamId: workstream.id,
      idempotencyKey: "enable"
    })
    const {
      run: { runId }
    } = yield* client.StartWorkflowRun({
      enablementId: enablement.id,
      idempotencyKey: "start"
    })
    yield* client.WorkflowRunUpdates({}).pipe(
      Stream.filter(({ change }) => change.type === "run_status" && change.status.endedAt !== null),
      Stream.take(1),
      Stream.runDrain
    )
    const { run, steps: ran } = yield* client.GetWorkflowRun({ runId })
    assert.strictEqual(run.state, "completed")
    assert.deepStrictEqual<unknown>(
      ran.map(({ result }) => result),
      [{ ended: "completed", decisions: [], lastMessage: "done" }]
    )
    // A client reads the same in one call, and each action's receipt is a
    // cursor of the feed it follows from there.
    const { runs, position, next: more } = yield* client.ListWorkflowRuns({})
    assert.deepStrictEqual(runs, [{ run, steps: ran }])
    assert.isNull(more)
    const disabled = yield* client.DisableWorkflow({ enablementId: enablement.id })
    assert.isAbove(disabled.position.cursor, position.cursor)
    const heard = yield* client.WorkflowRunUpdates({ after: position }).pipe(
      Stream.filter((update) => update.cursor >= disabled.position.cursor),
      Stream.runHead
    )
    assert.deepStrictEqual(Option.getOrUndefined(heard)?.change, {
      type: "enablement",
      enablement: disabled.enablement
    })
  })
)

e2e("reports a replayed dispute as undelivered after its session closed offline", (place) =>
  Effect.gen(function* () {
    const runningCoordinator = yield* place.startCoordinator
    const coordinator = yield* connectCoordinator(runningCoordinator)
    const runningManager = yield* place.start
    const client = yield* connect(runningManager)
    const project = yield* client.RegisterProject({
      name: "project",
      path: place.repository.path
    })
    const session = yield* client.CreateSession({
      projectId: project.id,
      agent: "codex",
      checkout: "shared",
      firstPrompt: {
        prompt: text("say ready"),
        idempotencyKey: "closed-subscriber",
        workstream: { type: "new", title: "Offline closure" }
      }
    })
    assert(session.workstream?.type === "attached")
    assert.strictEqual(textOf(yield* follow(client, session.id, 0, isEnd)), "ready")
    const { workstreamId } = session.workstream
    const { entry } = yield* coordinator.WriteEntry({
      workstreamId,
      entry: {
        type: "decision",
        choice: "Keep the index",
        optionsRejected: "",
        rationale: "It serves search.",
        authority: "own-call",
        needsReview: true,
        supersedes: [],
        links: []
      },
      idempotencyKey: "offline-decision"
    })
    const { subscription, cursor } = yield* coordinator.Subscribe({
      sessionId: session.id,
      target: { type: "decision", workstreamId, decisionId: entry.id },
      idempotencyKey: "offline-follow"
    })

    // Close locally while the Coordinator is unavailable, then leave the
    // Agent Manager down while the Coordinator records the dispute.
    runningCoordinator.signal("SIGTERM")
    yield* runningCoordinator.exited
    const closed = yield* client.CloseSession({ sessionId: session.id })
    assert.isDefined(closed.closedAt)
    runningManager.signal("SIGTERM")
    yield* runningManager.exited
    const back = yield* connectCoordinator(yield* place.startCoordinator)
    yield* back.WriteEntry({
      workstreamId,
      entry: {
        type: "review",
        verdict: "dispute",
        targets: [entry.id],
        text: "Search now uses another index."
      },
      tellAgent: true,
      idempotencyKey: "offline-dispute"
    })
    const { changes } = yield* back.ReadChanges({ afterCursor: cursor, limit: 100 })
    const pending = changes.find(({ change }) => change.type === "event")?.change
    assert(pending?.type === "event")
    assert.strictEqual(subscriberSession(pending.record.subscriber), session.id)
    assert.strictEqual(pending.record.subscriptionId, subscription.id)
    assert.strictEqual(pending.record.event.type, "decision_disputed")
    assert.strictEqual(pending.record.delivery.type, "pending")

    const again = yield* connect(yield* place.startOn(runningManager.port))
    // The Agent Manager reports the closure, which ends the subscription,
    // whether or not it delivers anything.
    const ending = yield* back.Changes({ afterCursor: cursor }).pipe(
      Stream.filter(
        ({ change }) =>
          change.type === "subscription" &&
          change.subscription.id === subscription.id &&
          change.subscription.ended !== undefined
      ),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild
    )
    const [receipt] = yield* back.Changes({ afterCursor: cursor }).pipe(
      Stream.filter(
        ({ change }) =>
          change.type === "event" &&
          change.record.id === pending.record.id &&
          change.record.delivery.type !== "pending"
      ),
      Stream.take(1),
      Stream.runCollect
    )
    assert(receipt?.change.type === "event")
    assert.deepInclude(receipt.change.record.delivery, {
      type: "undelivered",
      reason: "session_closed"
    })
    const [ended] = yield* Fiber.join(ending)
    assert(ended?.change.type === "subscription")
    assert.strictEqual(ended.change.subscription.ended?.reason, "session_closed")
    const { updates } = yield* again.ReadSessionUpdates({ sessionId: session.id, limit: 1000 })
    assert.isFalse(
      updates.some(
        ({ update }) => update.sessionUpdate === "user_message" && update.origin?.type === "event"
      )
    )
    const dismissed = yield* back.DismissEvent({
      eventId: pending.record.id,
      idempotencyKey: "dismiss-offline-dispute"
    })
    assert.strictEqual(dismissed.record.delivery.type, "dismissed")
  })
)

e2e(
  "checks a turn that writes a decision with a read-only checker session, which writes its check",
  (place) =>
    Effect.gen(function* () {
      const coordinator = yield* connectCoordinator(yield* place.startCoordinator)
      const client = yield* connect(yield* place.start)
      assert.deepStrictEqual(yield* client.GetCheckerSettings({}), { enabled: false, rules: "" })
      yield* client.SetCheckerSettings({ enabled: true, rules: "Show me new dependencies." })
      const project = yield* client.RegisterProject({
        name: "project",
        path: place.repository.path
      })
      const session = yield* client.CreateSession({
        projectId: project.id,
        agent: "codex",
        // Its writes are not asked about, so that the test needs no answers.
        mode: "full-access",
        firstPrompt: {
          prompt: text("say ready"),
          idempotencyKey: "checked",
          workstream: { type: "new", title: "Checked" }
        }
      })
      assert(session.workstream?.type === "attached")
      assert(session.checkout.type === "worktree")
      const own = session.workstream.workstreamId
      let cursor = (yield* follow(client, session.id, 0, isEnd)).at(-1)?.cursor ?? 0
      const mcp = Effect.fnUntraced(function* (tool: string, input: object) {
        const { cursor: sent } = yield* prompt(
          client,
          session.id,
          `mcp ${tool} ${JSON.stringify(input)}`
        )
        const log = yield* follow(client, session.id, Math.max(cursor, sent), isEnd)
        cursor = log.at(-1)?.cursor ?? cursor
        return textOf(log)
      })
      assert.notMatch(
        yield* mcp("write_report", { workstreamId: own, text: "Prior research." }),
        /^error:/
      )
      assert.isFalse((yield* listed(client)).sessions.some((one) => one.checker !== undefined))
      const decided = yield* mcp("write_decision", {
        workstreamId: own,
        choice: "Keep it",
        optionsRejected: "",
        rationale: "It works",
        authority: "own-call",
        needsReview: false
      })
      assert.notMatch(decided, /^error:/)

      // A checker session starts, checks, and is closed.
      const checker = yield* Effect.gen(function* () {
        while (true) {
          const { sessions } = yield* listed(client)
          const found = sessions.find((one) => one.checker !== undefined)
          if (found?.closedAt !== undefined) return found
          yield* Effect.sleep("50 millis")
        }
      })
      const { entries } = yield* coordinator.ListEntries({ workstreamId: own })
      const decision = entries.find(({ body }) => body.type === "decision")
      const check = entries.find(({ body }) => body.type === "check")
      assert.deepStrictEqual(checker.checker, {
        turn: 3,
        reportingSessionId: session.id,
        workstreamId: own
      })
      // In the reporting session's folder, read-only, never asking.
      assert.strictEqual(checker.checkout.path, session.checkout.path)
      assert.strictEqual(checker.config.mode, "read-only-never-ask")
      assert.deepStrictEqual(
        check && { author: check.author, session: check.session?.id, body: check.body },
        {
          author: { type: "agent", name: "Codex" },
          session: checker.id,
          body: {
            type: "check",
            checkedTurn: { id: session.id, turn: 3 },
            results: [
              {
                decisionId: decision?.id ?? "",
                result: "corroborated",
                reason: "The fake Codex corroborates it."
              }
            ],
            undeclared: ""
          }
        } as never
      )
      // Its transcript says nothing went wrong, and the reporting session's too.
      const checked = yield* client.ReadSessionUpdates({ sessionId: checker.id, limit: 1000 })
      assert.deepStrictEqual(notices(checked.updates), [])
      const reported = yield* client.ReadSessionUpdates({ sessionId: session.id, limit: 1000 })
      assert.deepStrictEqual(notices(reported.updates), [])
    })
)

const isRequestOrEnd = (entry: SessionUpdateEnvelope) => isRequest(entry) || isEnd(entry)

/** The titles of the notices in a log. */
const notices = (log: ReadonlyArray<SessionUpdateEnvelope>) =>
  log.flatMap(({ update }) => (update.sessionUpdate === "notice" ? [update.title] : []))

/** Allows the call once, and returns the cursor of that answer. */
const allow = (client: Client, { id, options }: PermissionRequest) => {
  const option = options.find(({ kind }) => kind === "allow_once")
  assert.isDefined(option)
  return client.ResolvePermissionRequest({
    requestId: id,
    outcome: { outcome: "selected", optionId: option.optionId }
  })
}

/** The list of sessions after a cursor, up to where it has caught up. */
const listed = (client: Client, after?: SessionListCursor) =>
  client.SessionListUpdates(after === undefined ? {} : { after }).pipe(
    Stream.takeUntil((update) => update.type === "caught_up"),
    Stream.runCollect,
    Effect.map((updates) => {
      const end = updates.at(-1)
      assert(end?.type === "caught_up")
      return {
        sessions: updates.flatMap((update) => (update.type === "session" ? [update.session] : [])),
        cursor: end.cursor,
        snapshot: end.snapshot
      }
    })
  )

const last = (entries: ReadonlyArray<SessionUpdateEnvelope>) => {
  const entry = entries.at(-1)
  assert.isDefined(entry)
  return entry
}
const requestIn = (entries: ReadonlyArray<SessionUpdateEnvelope>) => {
  const { update } = last(entries)
  assert(update.sessionUpdate === "permission_request", `ended with: ${brief(update)}`)
  return update.request
}

/** Sends `count` and waits until the agent does. Returns the cursor it has reached. */
const startCounting = Effect.fnUntraced(function* (client: Client, sessionId: SessionId) {
  const { headCursor } = yield* client.GetSession({ sessionId })
  yield* prompt(client, sessionId, "count")
  return last(yield* follow(client, sessionId, headCursor, isAnswer)).cursor
})

/** Has the agent run a command, and allows it. */
const startCommand = Effect.fnUntraced(function* (
  client: Client,
  sessionId: SessionId,
  command: string
) {
  const { headCursor } = yield* client.GetSession({ sessionId })
  yield* prompt(client, sessionId, `run ${command}`)
  const asked = yield* follow(
    client,
    sessionId,
    headCursor,
    (entry) => isRequest(entry) || isEnd(entry)
  )
  yield* allow(client, requestIn(asked))
  return last(asked).cursor
})

// Node, because macOS shows nobody the environment of its own programs, by
// which the Agent Manager finds a command that has detached itself.
const node = `"${process.execPath}"`
const waits = `-e "setTimeout(() => {}, 600000)"`
/** Runs until it is ended. */
const inFront = `exec ${node} ${waits} in-front`

/** Has the agent leave a command running, in a session of the system's own, past its turn. */
const leaveCommandBehind = Effect.fnUntraced(function* (
  client: Client,
  sessionId: SessionId,
  { folder }: Place
) {
  const script = join(folder, "detach.cjs")
  writeFileSync(
    script,
    `require("node:child_process")
  .spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)", "left-behind"], {
    detached: true,
    stdio: "ignore"
  })
  .unref()
`
  )
  const cursor = yield* startCommand(client, sessionId, `${node} "${script}"`)
  yield* follow(client, sessionId, cursor, isEnd)
})

/** What runs in a folder, in words. */
const runningIn = (folder: string) =>
  processesIn(folder)
    .map(({ command }) =>
      command.includes("FakeCodex.ts")
        ? "agent"
        : command.endsWith(" in-front")
          ? "command"
          : command.endsWith(" left-behind")
            ? "command left behind"
            : command
    )
    .toSorted()

e2e("answers a Codex question from a second client and replays the resolution", (place) =>
  Effect.gen(function* () {
    const server = yield* place.start
    const first = yield* connect(server)
    const { sessionId } = yield* newSession(first, place)
    yield* prompt(first, sessionId, "ask")
    const asked = yield* follow(
      first,
      sessionId,
      0,
      (e) =>
        isEnd(e) ||
        (e.update.sessionUpdate === "state_update" && e.update.state === "requires_action")
    )
    const question = asked.find((e) => e.update.sessionUpdate === "question_request")?.update
    assert(question?.sessionUpdate === "question_request")
    const { request } = question
    assert.strictEqual(request.questions[0].question, "Which color?")
    const client = yield* connect(server)
    assert.deepStrictEqual(yield* client.ListPendingQuestionRequests({ sessionId }), {
      requests: [request]
    })
    assert.deepStrictEqual(yield* client.ListPendingPermissionRequests({ sessionId }), [])
    const waiting = yield* listed(client)
    assert.strictEqual(waiting.sessions[0]?.pendingQuestions, 1)
    const requestId = request.id
    const outcome = { outcome: "answered", answers: [{ selected: [1] }] } as const
    const { cursor } = yield* client.ResolveQuestionRequest({ requestId, outcome })
    const rest = yield* follow(first, sessionId, last(asked).cursor, isEnd)
    assert.deepStrictEqual(rest.find((e) => e.cursor === cursor)?.update, {
      sessionUpdate: "question_resolved",
      requestId,
      outcome
    })
    assert.strictEqual(textOf(rest), "Blue")
    assert.strictEqual((yield* listed(first, waiting.cursor)).sessions[0]?.pendingQuestions, 0)
    const again = yield* Effect.flip(first.ResolveQuestionRequest({ requestId, outcome }))
    assert.strictEqual(again._tag, "QuestionAlreadyAnswered")
    yield* first.CloseSession({ sessionId })
  })
)

e2e("takes a session from its project to the removal of its worktree", (place) =>
  Effect.gen(function* () {
    const { repository, codex, start } = place
    const server = yield* start
    // All that it serves a browser: no client, and nothing that runs.
    assert.include(server.page, "The Kunkodo Agent Manager is running")
    assert.notInclude(server.page, "<script")
    const command = "echo hello > made.txt && cat made.txt"

    // The first connection: it goes away while the agent waits for an answer.
    const { project, sessionId, checkout, asked } = yield* Effect.gen(function* () {
      const client = yield* connect(server)
      assert.strictEqual((yield* client.Health()).status, "ok")
      assert.deepStrictEqual(yield* client.GetAgentStatus({ agent: "codex" }), {
        found: true,
        path: codex.path,
        version: codexVersion,
        requiredVersion: codexVersion,
        loggedIn: true,
        plan: "plus"
      })
      assert.deepStrictEqual(yield* client.GetAgentStatus({ agent: "claude" }), {
        found: false,
        requiredVersion: claudeVersion,
        loggedIn: false
      })
      // The models are the installed Codex's own. With no Claude Code to ask,
      // the names that every one of them takes.
      const codexOptions = yield* client.GetAgentOptions({ agent: "codex" })
      assert.deepStrictEqual(
        [codexOptions.models.map(({ id }) => id), codexOptions.modelsFrom],
        [["fake-model", "fake-small"], "agent"]
      )
      assert.deepStrictEqual(
        codexOptions.modes.filter(({ loosens }) => loosens).map(({ id }) => id),
        ["auto", "full-access"]
      )
      const claudeOptions = yield* client.GetAgentOptions({ agent: "claude" })
      assert.deepStrictEqual(
        [claudeOptions.models.map(({ id }) => id), claudeOptions.modelsFrom],
        [["sonnet", "opus", "haiku"], "fallback"]
      )
      const session = yield* newSession(client, place)
      assert.strictEqual(session.project.path, repository.path)
      assert.strictEqual(session.checkout.branch, `kunkodo/${session.sessionId}`)
      const said = yield* prompt(client, session.sessionId, "say hello to you")
      const greeting = yield* follow(client, session.sessionId, 0, isEnd)
      assert.strictEqual(textOf(greeting), "hello to you")
      // The prompt is where the call said it would be.
      const sent = greeting.find(({ cursor }) => cursor === said.cursor)
      assert(sent?.update.sessionUpdate === "user_message")
      assert.strictEqual(sent.update.messageId, said.messageId)
      yield* prompt(client, session.sessionId, `run ${command}`)
      const request = yield* follow(
        client,
        session.sessionId,
        last(greeting).cursor,
        (entry) => isRequest(entry) || isEnd(entry)
      )
      return { ...session, asked: [...greeting, ...request] }
    }).pipe(Effect.scoped)
    const request = requestIn(asked)
    assert(request.subject.type === "tool_call")
    assert.strictEqual(request.subject.toolCall.title, command)

    yield* Effect.gen(function* () {
      const client = yield* connect(server)
      const made = join(checkout.path, "made.txt")
      const pending = yield* client.ListPendingPermissionRequests({ sessionId })
      assert.deepStrictEqual(pending, [request])
      assert.isFalse(existsSync(made), "it ran before it was allowed")
      const allowed = yield* allow(client, request)
      const rest = yield* follow(client, sessionId, last(asked).cursor, isEnd)
      assert.strictEqual(brief(last(rest).update), "idle: end_turn")
      const answer = rest.find(({ cursor }) => cursor === allowed.cursor)
      assert.strictEqual(answer && brief(answer.update), "answered: allow_once")
      assert.strictEqual(textOf(rest), "It exited with 0.")
      assert.strictEqual(readFileSync(made, "utf8"), "hello\n")
      assert.isFalse(existsSync(join(repository.path, "made.txt")), "it ran in the repository")

      // Both connections together: nothing twice, nothing lost.
      const seen = [...asked, ...rest]
      assert.deepStrictEqual(
        seen.map(({ cursor }) => cursor),
        seen.map((_, index) => index + 1)
      )
      const log = yield* client.ReadSessionUpdates({ sessionId, limit: 1000 })
      assert.deepStrictEqual(log.updates, seen)
      // No trace of the agent's own id in anything a client can read.
      const [opened] = codex.journal()
      assert(opened?.event === "opened")
      assert.notInclude(JSON.stringify([log, project]), opened.thread)

      const counting = yield* startCounting(client, sessionId)
      yield* client.CancelSession({ sessionId })
      const stopped = yield* follow(client, sessionId, counting, isEnd)
      assert.strictEqual(brief(last(stopped).update), "idle: cancelled")

      assert.deepStrictEqual(runningIn(checkout.path), ["agent"])
      assert.isDefined((yield* client.CloseSession({ sessionId })).closedAt)
      assert.deepStrictEqual(runningIn(checkout.path), [])

      const refused = yield* client.RemoveSessionWorktree({ sessionId }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, "WorktreeHasUncommittedChanges")
      assert.isTrue(existsSync(made))
      rmSync(made)
      yield* client.RemoveSessionWorktree({ sessionId })
      assert.isFalse(existsSync(checkout.path))
      assert.strictEqual(repository.git("branch", "--format=%(refname:short)"), "main")
      yield* client.RemoveProject({ projectId: project.id })
    }).pipe(Effect.scoped)
  })
)

e2e(
  "lets in only a client that proves the token, over a restart and after it was replaced",
  (place) =>
    Effect.gen(function* () {
      const first = yield* place.start
      // For the engineer's own user alone, the database beside it included.
      const file = clientTokenPath(first.dataDir)
      assert.strictEqual(statSync(file).mode & 0o777, 0o600)
      assert.strictEqual(statSync(first.dataDir).mode & 0o777, 0o700)
      const token = yield* tokenOf(first)

      // By hand: the server proves the token to who has it, and opens for a
      // proof of it, once.
      const other = Redacted.make("a".repeat(43))
      const right = yield* proofFor(first, token)
      const wrong = yield* proofFor(first, other)
      assert.isTrue(right.serverProved)
      assert.isFalse(wrong.serverProved)
      assert.isFalse(yield* opensFor(first, []))
      assert.isFalse(yield* opensFor(first, wrong.subprotocols))
      assert.isTrue(yield* opensFor(first, right.subprotocols))
      assert.isFalse(yield* opensFor(first, right.subprotocols))

      // A client that asks for the token with every connection, as the desktop
      // app's does. It stays the same one to the end.
      const client = yield* Layer.build(
        AgentManagerClient.layer({ url: urlOf(first), token: tokenOf(first) })
      ).pipe(Effect.map((context) => AgentManagerClient.pipe(Effect.provide(context))))
      // After a restart it is told that the connection broke, until it has
      // another.
      const connected = Effect.gen(function* () {
        const { Health } = yield* client
        while ((yield* Effect.result(Health()))._tag === "Failure") yield* Effect.sleep("50 millis")
      })
      yield* connected

      // The same token after a restart. A proof from before it opens nothing:
      // the challenge that it answers went with the process.
      const before = yield* proofFor(first, token)
      first.signal("SIGTERM")
      yield* first.exited
      const second = yield* place.startOn(first.port)
      assert.strictEqual(Redacted.value(yield* tokenOf(second)), Redacted.value(token))
      assert.isFalse(yield* opensFor(second, before.subprotocols))
      yield* connected

      // The engineer deletes the file: the next start makes a new token, the old
      // one proves nothing, and the client finds the new one by itself.
      second.signal("SIGTERM")
      yield* second.exited
      rmSync(file)
      const third = yield* place.startOn(first.port)
      const renewed = yield* tokenOf(third)
      assert.notStrictEqual(Redacted.value(renewed), Redacted.value(token))
      assert.strictEqual(statSync(file).mode & 0o777, 0o600)
      const old = yield* proofFor(third, token)
      assert.isFalse(old.serverProved)
      assert.isFalse(yield* opensFor(third, old.subprotocols))
      assert.isTrue(yield* opensFor(third, (yield* proofFor(third, renewed)).subprotocols))
      yield* connected

      // Each of them refused a client, and none of them wrote down a token, or
      // what a client offered.
      assert.include(place.log(), "Refused a connection: its proof is wrong")
      assert.include(place.log(), "Refused a connection: its proof is for no challenge")
      for (const secret of [token, renewed, other]) {
        assert.notInclude(place.log(), Redacted.value(secret))
      }
      assert.notInclude(place.log(), "kunkodo.proof")
    })
)

e2e("a second server on the same data refuses to start, and leaves the first one alone", (place) =>
  Effect.gen(function* () {
    const client = yield* connect(yield* place.start)
    const { sessionId, checkout } = yield* newSession(client, place)
    const counting = yield* startCounting(client, sessionId)
    const before = processesIn(checkout.path)
    assert.deepStrictEqual(runningIn(checkout.path), ["agent"])

    const refused = yield* place.start.pipe(
      Effect.andThen(Effect.die(new Error("The second server started."))),
      Effect.flip
    )
    assert.strictEqual(refused.code, 1)
    assert.include(place.log(), "KUNKODO_DATA_DIR")

    assert.deepStrictEqual(processesIn(checkout.path), before)
    const { headCursor, state } = yield* client.GetSession({ sessionId })
    assert.strictEqual(state, "running")
    // The same turn still gets somewhere.
    yield* follow(client, sessionId, headCursor, isAnswer)
    const entries = yield* client.ReadSessionUpdates({
      sessionId,
      afterCursor: counting,
      limit: 1000
    })
    assert.deepStrictEqual([...new Set(entries.updates.map(isAnswer))], [true])
  })
)

e2e("after kill -9 it ends what the agents left, and goes on with what waits", (place) =>
  Effect.gen(function* () {
    const { codex, start } = place
    const first = yield* start
    const { waiting, quiet, cut } = yield* Effect.gen(function* () {
      const client = yield* connect(first)
      const [one, other] = [yield* newSession(client, place), yield* newSession(client, place)]
      yield* leaveCommandBehind(client, one.sessionId, place)
      const cursors = {
        waiting: yield* startCounting(client, one.sessionId),
        quiet: yield* startCounting(client, other.sessionId)
      }
      yield* prompt(client, one.sessionId, "recall")
      return { waiting: one, quiet: other, cut: cursors }
    }).pipe(Effect.scoped)

    first.signal("SIGKILL")
    yield* first.exited
    // Once they have noticed, and gone on all the same: nothing here may end by
    // itself, or the rest would prove nothing.
    yield* until(() => codex.journal().filter((e) => e.event === "output broken").length === 2)
    assert.deepStrictEqual(runningIn(waiting.checkout.path), ["agent", "command left behind"])
    assert.deepStrictEqual(runningIn(quiet.checkout.path), ["agent"])
    const left = processesIn(place.folder).map(({ pid }) => pid)

    const client = yield* connect(yield* start)
    // Nobody has sent this one a prompt, so only the start can have ended it.
    assert.deepStrictEqual(runningIn(quiet.checkout.path), [])
    const ended = last(yield* follow(client, quiet.sessionId, cut.quiet, isEnd))
    assert.strictEqual(brief(ended.update), "idle: error")

    const { sessionId, checkout } = waiting
    const recovered = yield* follow(client, sessionId, cut.waiting, isEnd)
    assert.strictEqual(brief(last(recovered).update), "idle: error")
    const next = yield* follow(client, sessionId, last(recovered).cursor, isEnd)
    assert.strictEqual(brief(last(next).update), "idle: end_turn")
    const recalled = textOf(next)
    // The recording policy first, once: the resumed thread is not told again.
    const policy = `notice: ${kunkodoInstructions}\n`
    assert.isTrue(recalled.startsWith(policy), "the new thread was not told the recording policy")
    assert.strictEqual(recalled.split(kunkodoInstructions).length, 2, "told more than once")
    assert.match(recalled.slice(policy.length), /^prompt: run .+\nprompt: count\nnotice: /)
    assert.include(recalled, "The Agent Manager restarted while your last turn was running.")

    const openings = codex.journal().filter((entry) => entry.event === "opened")
    assert.deepStrictEqual(
      openings
        .filter(({ cwd }) => cwd === checkout.path)
        .map(({ resumed, others }) => ({ resumed, others })),
      [
        { resumed: false, others: [] },
        // Everything had been ended before it came.
        { resumed: true, others: [] }
      ]
    )
    assert.deepStrictEqual(runningIn(checkout.path), ["agent"])
    const now = processesIn(place.folder).map(({ pid }) => pid)
    assert.deepStrictEqual(
      now.filter((pid) => left.includes(pid)),
      []
    )
  })
)

e2e(
  "after kill -9 a list of sessions goes on from its cursor, in the engineer's default mode",
  (place) =>
    Effect.gen(function* () {
      const { codex, start } = place
      const first = yield* start
      const before = yield* Effect.gen(function* () {
        const client = yield* connect(first)
        const standard = yield* client.GetAgentDefaults({ agent: "codex" })
        assert.deepStrictEqual(standard, { mode: "workspace", standardMode: "workspace" })
        const chosen = yield* client.SetAgentDefaultMode({ agent: "codex", mode: "read-only" })
        assert.deepStrictEqual(chosen, { mode: "read-only", standardMode: "workspace" })

        const quiet = yield* newSession(client, place)
        const renamed = yield* client.RenameSession({ sessionId: quiet.sessionId, title: "Quiet" })
        assert.strictEqual(renamed.config.mode, "read-only")
        // What a client has when it goes away, or the Agent Manager does.
        const seen = yield* listed(client)
        assert.isTrue(seen.snapshot)
        assert.deepStrictEqual(seen.sessions, [
          { ...renamed, pendingPermissions: 0, pendingQuestions: 0 }
        ])

        const busy = yield* newSession(client, place)
        yield* startCounting(client, busy.sessionId)
        return { quiet, busy, cursor: seen.cursor }
      }).pipe(Effect.scoped)

      first.signal("SIGKILL")
      yield* first.exited
      yield* until(() => codex.journal().some((entry) => entry.event === "output broken"))

      const client = yield* connect(yield* start)
      assert.strictEqual((yield* client.GetAgentDefaults({ agent: "codex" })).mode, "read-only")
      // Only what changed since: the session that was created, ran and was cut off.
      const since = yield* listed(client, before.cursor)
      assert.isFalse(since.snapshot)
      assert.deepStrictEqual(
        since.sessions.map(({ id, state, config }) => [id, state, config.mode]),
        [[before.busy.sessionId, "idle", "read-only"]]
      )
      assert.strictEqual(since.cursor.storeId, before.cursor.storeId)
      assert.isAbove(since.cursor.revision, before.cursor.revision)

      // A cursor that is not of this database gets everything, and is told so.
      const all = yield* listed(client, { storeId: "another", revision: since.cursor.revision })
      assert.isTrue(all.snapshot)
      assert.deepStrictEqual(
        all.sessions.map(({ id, title }) => [id, title]),
        [
          [before.quiet.sessionId, "Quiet"],
          [before.busy.sessionId, undefined]
        ]
      )
      assert.deepStrictEqual(all.cursor, since.cursor)
    })
)

// Ctrl-C, a service manager, and a terminal that is closed.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  e2e(`${signal} during a turn ends all that runs, and the next start settles the turn`, (place) =>
    Effect.gen(function* () {
      const server = yield* place.start
      const client = yield* connect(server)
      const { sessionId, checkout } = yield* newSession(client, place)
      yield* leaveCommandBehind(client, sessionId, place)
      const cut = yield* startCommand(client, sessionId, inFront)
      const all = ["agent", "command", "command left behind"]
      yield* until(() => runningIn(checkout.path).length >= all.length)
      assert.deepStrictEqual(runningIn(checkout.path), all)

      server.signal(signal)
      const exited = yield* server.exited
      assert.deepStrictEqual(runningIn(checkout.path), [])
      // By itself, after it had cleaned up: the signal alone did not end it.
      assert.deepStrictEqual(exited, { code: 130, signal: null })

      // It wrote nothing of the turn's end. The next start does.
      const next = yield* connect(yield* place.start)
      const ended = last(yield* follow(next, sessionId, cut, isEnd))
      assert.strictEqual(brief(ended.update), "idle: error")
      assert.strictEqual((yield* next.GetSession({ sessionId })).state, "idle")
    })
  )

// How the desktop app stops an Agent Manager that it may not have started.
e2e(
  "Shutdown during a turn stops it as SIGTERM does, and the next start settles the turn",
  (place) =>
    Effect.gen(function* () {
      const server = yield* place.start
      const client = yield* connect(server)
      const { sessionId, checkout } = yield* newSession(client, place)
      yield* leaveCommandBehind(client, sessionId, place)
      const cut = yield* startCommand(client, sessionId, inFront)
      const all = ["agent", "command", "command left behind"]
      yield* until(() => runningIn(checkout.path).length >= all.length)
      assert.deepStrictEqual(runningIn(checkout.path), all)

      // The answer can be lost as the server closes the connection.
      yield* Effect.result(client.Shutdown())
      const exited = yield* server.exited
      assert.deepStrictEqual(runningIn(checkout.path), [])
      assert.deepStrictEqual(exited, { code: 0, signal: null })
      assert.include(place.log(), "A client asked the Agent Manager to stop.")

      const next = yield* connect(yield* place.start)
      const ended = last(yield* follow(next, sessionId, cut, isEnd))
      assert.strictEqual(brief(ended.update), "idle: error")
      assert.strictEqual((yield* next.GetSession({ sessionId })).state, "idle")
    })
)
