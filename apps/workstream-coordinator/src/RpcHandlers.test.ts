import { NodeServices } from "@effect/platform-node"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import { ConnectionPrincipal, HideDefects, Shutdown } from "@kunkodo/local-server"
import {
  EnablementId,
  makeLink,
  ManagerId,
  ProjectId,
  ToolCallId,
  WorkflowRunId
} from "@kunkodo/protocol"
import { Duration, Effect, FileSystem, Layer, Redacted, type Schema, Stream } from "effect"
import { RpcTest } from "effect/rpc"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import packageJson from "../package.json" with { type: "json" }
import { TeamStore } from "./TeamStore.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens } from "./ForgeTokens.ts"
import { Integrations } from "./Integrations.ts"
import {
  ClientRpcHandlersLive,
  ClientServerRpcs,
  ManagerRpcHandlersLive,
  ManagerServerRpcs
} from "./RpcHandlers.ts"
import { fakeForge } from "./test/FakeForge.ts"
import { enrolledMachine, newSessionId, storesOn, workflowDefinition } from "./test/TestStores.ts"

const expected = { status: "ok", version: packageJson.version } as const
const defects = HideDefects.layer("Workstream Coordinator")
const forge = fakeForge()
forge.tokens.set("the-engineers-token", { login: "ada", id: 1 })
// A data directory of the test's own, for the forge tokens.
const config = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dataDir = yield* fs.makeTempDirectoryScoped()
    return Layer.succeed(
      CoordinatorConfig,
      CoordinatorConfig.of({
        port: 0,
        listenHost: "127.0.0.1",
        publicAddresses: [],
        allowedOrigins: [],
        dataDir,
        databaseUrl: undefined,
        engineerName: "Ada",
        forgePollInterval: Duration.seconds(60),
        forgeLoopbackOrigins: {}
      })
    )
  })
)
const handlers = Shutdown.layer("Workstream Coordinator").pipe(
  Layer.provideMerge(
    Integrations.layer.pipe(
      Layer.provide([ForgeTokens.layer, ForgeProvider.layer.pipe(Layer.provide(forge.layer))])
    )
  ),
  Layer.provideMerge(storesOn(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provideMerge(Layer.mergeAll(defects, config)),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Layer.succeed(ConnectionPrincipal, { type: "local" }))
)

// Each group with its own handlers, as the server has them: both groups have
// calls of the same name, which one context would hold only once.
const clients = Effect.gen(function* () {
  const team = yield* TeamStore
  yield* team.initialize("Ada")
  const clientHandlers = yield* Layer.build(ClientRpcHandlersLive)
  const managerHandlers = yield* Layer.build(ManagerRpcHandlersLive)
  return {
    client: yield* RpcTest.makeClient(ClientServerRpcs).pipe(Effect.provideContext(clientHandlers)),
    manager: yield* RpcTest.makeClient(ManagerServerRpcs).pipe(
      Effect.provideContext(managerHandlers)
    )
  }
})

describe("Coordinator RPC handlers", () => {
  it.effect("Health on both groups, and Shutdown requests a stop", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const { id: memberId } = yield* (yield* TeamStore).actor({ type: "local" })
      const { id: changeLogId } = yield* ChangeLog
      assert.deepStrictEqual(yield* client.Health(), { ...expected, changeLogId })
      yield* TestClock.adjust(10)
      const { headCursor } = yield* client.ReadChanges({ limit: 1 })
      assert.deepStrictEqual(yield* manager.Health(), {
        ...expected,
        changeLogId,
        headCursor,
        memberId,
        time: 10,
        workflowExportPins: true
      })
      assert.strictEqual((yield* client.ReadChanges({ limit: 1 })).changeLogId, changeLogId)
      const shutdown = yield* Shutdown
      assert.deepStrictEqual(yield* client.Shutdown(), {})
      yield* shutdown.requested
    }).pipe(Effect.provide(handlers))
  )

  it.effect("replays transcript attachments only for the connection's machine", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const team = yield* TeamStore
      const machineId = yield* enrolledMachine("Laptop")
      const credential = yield* team.credential(machineId)
      assert(credential !== undefined)
      const laptop = ConnectionPrincipal.of({
        type: "machine",
        machineId,
        memberId: credential.memberId
      })
      const afterCursor = yield* (yield* ChangeLog).readHead
      const otherSession = newSessionId()
      const ownSession = newSessionId()
      yield* manager.CreateSessionWorkstream({
        sessionId: otherSession,
        title: "Other machine",
        idempotencyKey: "other"
      })
      const own = yield* manager
        .CreateSessionWorkstream({
          sessionId: ownSession,
          title: "Own machine",
          idempotencyKey: "own"
        })
        .pipe(Effect.provideService(ConnectionPrincipal, laptop))

      assert.strictEqual(own.attachment.machineId, machineId)
      assert.deepStrictEqual(
        (yield* client.GetWorkstream({ workstreamId: own.workstream.id })).sessions,
        [own.attachment]
      )
      const listing = yield* client
        .ListMembers({})
        .pipe(Effect.provideService(ConnectionPrincipal, laptop))
      assert.deepInclude(listing.self!, { machineId, memberId: credential.memberId, role: "admin" })
      assert.isDefined(listing.localMemberId)
      const feed = yield* client.ReadChanges({ afterCursor: own.cursor - 1, limit: 1 })
      assert.deepStrictEqual(feed.changes[0]?.change, {
        type: "session_attached",
        attachment: own.attachment
      })

      const attachments = yield* manager
        .TranscriptAttachments({ afterCursor })
        .pipe(Stream.take(1), Stream.runCollect, Effect.provideService(ConnectionPrincipal, laptop))
      assert.deepStrictEqual(attachments, [{ sessionId: ownSession, headCursor: 0 }])
    }).pipe(Effect.provide(handlers))
  )

  it.effect("binds the manager group to the machine that the connection proved", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const team = yield* TeamStore
      const enrolled = ManagerId.make("as-enrolled")
      const machineId = yield* enrolledMachine("Laptop", enrolled)
      const credential = yield* team.credential(machineId)
      assert(credential !== undefined)
      const { memberId } = credential
      const laptop = <A, E, R>(call: Effect.Effect<A, E, R>) =>
        Effect.provideService(call, ConnectionPrincipal, {
          type: "machine",
          machineId,
          memberId,
          managerId: enrolled
        })
      const sessionId = newSessionId()
      const { workstream } = yield* laptop(
        manager.CreateSessionWorkstream({ sessionId, title: "T", idempotencyKey: "start" })
      )
      const close = manager.EndSessionSubscriptions({ sessionId, idempotencyKey: "close" })
      assert.strictEqual((yield* Effect.flip(close))._tag, "SessionNotOnMachine")
      // Reads are open: it is in a workstream that every member reads.
      assert.deepStrictEqual(yield* manager.FindSessionWorkstream({ sessionId }), { workstream })

      // The connection's name for the Agent Manager, not the payload's.
      const { workflow, version } = yield* laptop(
        manager.WriteWorkflowVersion({
          session: { id: sessionId, turn: 1 },
          agent: "Codex",
          definition: workflowDefinition("Answer"),
          idempotencyKey: "workflow"
        })
      )
      assert.deepStrictEqual(version.member, { id: memberId, name: "Ada" })
      const claimed = ManagerId.make("0f".repeat(16))
      const { subscription } = yield* laptop(
        manager.SubscribeWorkflow({
          managerId: claimed,
          enablementId: EnablementId.make("01a27717-87aa-7000-8001-000000000099"),
          workflowId: workflow.id,
          version: 1,
          workstreamId: workstream.id,
          expectedRevision: 0,
          idempotencyKey: "enable"
        })
      )
      assert.include(subscription.subscriber, { type: "workflow", managerId: enrolled })

      // The accounts it reports are its member's.
      const account = { provider: "github", host: "github.com", accountId: "7" } as const
      yield* laptop(
        manager.ReportForgeAccounts({
          expectedRevision: 0,
          accounts: [{ ...account, login: "ada" }]
        })
      )
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* sql`SELECT machine_id, member_id FROM forge_accounts`, [
        { machine_id: machineId, member_id: memberId }
      ])

      // Refused in the write's own transaction, whatever its socket does.
      yield* client.RevokeMachine({ machineId, idempotencyKey: "revoke" })
      const revoked = yield* Effect.flip(laptop(close))
      assert.include(revoked, {
        _tag: "StoreError",
        message: "An active Coordinator member is required."
      })
    }).pipe(Effect.provide(handlers))
  )

  it.effect("tells the Agent Manager when a session in none was detached", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const sessionId = newSessionId()
      yield* manager.CreateSessionWorkstream({ sessionId, title: "T", idempotencyKey: "k" })
      yield* TestClock.adjust(5)
      yield* client.DetachSession({ sessionId, idempotencyKey: "out" })
      assert.deepStrictEqual(yield* manager.FindSessionWorkstream({ sessionId }), {
        workstream: null,
        detachedAt: 5
      })
    }).pipe(Effect.provide(handlers))
  )

  it.effect("writes as the engineer on the client group, and as the agent for a session", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const sessionId = newSessionId()
      const started = yield* manager.CreateSessionWorkstream({
        sessionId,
        title: "From a session",
        idempotencyKey: "k"
      })
      const workstreamId = started.workstream.id
      const decision = yield* manager.WriteSessionEntry({
        session: { id: sessionId, turn: 2 },
        agent: "claude",
        workstreamId,
        entry: {
          type: "decision",
          choice: "c",
          optionsRejected: "",
          rationale: "r",
          authority: "own-call",
          needsReview: true,
          supersedes: [],
          links: []
        },
        idempotencyKey: "decide"
      })
      const approval = yield* client.WriteEntry({
        workstreamId,
        entry: { type: "review", verdict: "approve", targets: [decision.entry.id], text: "" },
        idempotencyKey: "k"
      })
      const {
        members: [engineer]
      } = yield* client.ListMembers({})
      assert.isDefined(engineer)
      assert.deepStrictEqual(approval.entry.author, {
        type: "person",
        name: "Ada",
        memberId: engineer?.id
      })
      assert.deepStrictEqual(decision.entry.author, { type: "agent", name: "claude" })
      const { entries } = yield* manager.ListEntries({ sessionId, workstreamId })
      assert.deepStrictEqual(entries, [decision.entry, approval.entry])
      assert.deepStrictEqual(yield* client.FindSessionWorkstream({ sessionId }), {
        workstream: started.workstream
      })
      // In one, the Agent Manager is told no more; in none, whether it was
      // ever detached (0028).
      assert.deepStrictEqual(yield* manager.FindSessionWorkstream({ sessionId }), {
        workstream: started.workstream
      })
      assert.deepStrictEqual(yield* manager.FindSessionWorkstream({ sessionId: newSessionId() }), {
        workstream: null,
        detachedAt: null
      })

      const page = yield* client.ReadChanges({ afterCursor: started.cursor - 1, limit: 5000 })
      assert.strictEqual(page.headCursor, approval.cursor)
      assert.deepStrictEqual(
        page.changes.map(({ change }) => change.type),
        // The agent's decision subscribes its session to it (events-integrations 0002).
        ["session_attached", "entry", "subscription", "entry"]
      )
      const live = yield* client
        .Changes({ afterCursor: started.cursor })
        .pipe(Stream.take(2), Stream.runCollect)
      assert.deepStrictEqual(
        [...live].map(({ cursor }) => cursor),
        [started.cursor + 1, started.cursor + 2]
      )
    }).pipe(Effect.provide(handlers))
  )

  it.effect("takes checker declarations and writes on the manager group", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const reporter = newSessionId()
      const { workstream } = yield* manager.CreateSessionWorkstream({
        sessionId: reporter,
        title: "Workstream",
        idempotencyKey: "start"
      })
      const workstreamId = workstream.id
      const decision = yield* manager.WriteSessionEntry({
        session: { id: reporter, turn: 1 },
        agent: "Claude",
        workstreamId,
        entry: {
          type: "decision",
          choice: "Index the log by cursor.",
          optionsRejected: "",
          rationale: "The feed reads the log in cursor order.",
          authority: "own-call",
          needsReview: false,
          supersedes: [],
          links: []
        },
        idempotencyKey: "decision"
      })
      const input = {
        session: { id: reporter, turn: 2 },
        agent: "Claude",
        workstreamId,
        entry: {
          type: "check",
          checkedTurn: { id: reporter, turn: 1 },
          results: [
            { decisionId: decision.entry.id, result: "corroborated", reason: "Index added." }
          ],
          undeclared: ""
        },
        idempotencyKey: "check"
      } as const
      const error = yield* manager.WriteSessionCheck(input).pipe(Effect.flip)
      assert.deepInclude(error, { _tag: "SessionNotChecker", sessionId: reporter })

      const checker = newSessionId()
      yield* manager.AttachStartedSession({
        sessionId: checker,
        workstreamId,
        role: "checker",
        idempotencyKey: "start"
      })
      const session = { id: checker, turn: 1 }
      const check = yield* manager.WriteSessionCheck({ ...input, session, agent: "Codex" })
      assert.deepInclude(check.entry, {
        session,
        author: { type: "agent", name: "Codex" },
        body: input.entry
      })
      const { entries } = yield* client.ListEntries({ workstreamId })
      assert.deepStrictEqual(entries, [decision.entry, check.entry])
      const page = yield* client.ReadChanges({ afterCursor: check.cursor - 1, limit: 10 })
      assert.deepStrictEqual(
        page.changes.map(({ change }) => change),
        [{ type: "entry", entry: check.entry }]
      )
    }).pipe(Effect.provide(handlers))
  )

  it.effect("writes a session's evidence and pointers on the manager group", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const sessionId = newSessionId()
      const { workstream } = yield* manager.CreateSessionWorkstream({
        sessionId,
        title: "Workstream",
        idempotencyKey: "start"
      })
      const workstreamId = workstream.id
      const session = { id: sessionId, turn: 1 }
      const decision = yield* manager.WriteSessionEntry({
        session,
        agent: "Codex",
        workstreamId,
        entry: {
          type: "decision",
          choice: "Index the log by cursor.",
          optionsRejected: "",
          rationale: "The feed reads the log in cursor order.",
          authority: "own-call",
          needsReview: false,
          supersedes: [],
          links: []
        },
        idempotencyKey: "decision"
      })
      const evidenceInput = {
        type: "evidence",
        turn: session,
        decisions: [decision.entry.id],
        lateDecisions: [],
        project: ProjectId.make("01a27717-87aa-7c2e-9d1a-2b3c4d5e6f70"),
        commits: [],
        files: [],
        diff: "",
        cut: false,
        tests: [{ command: "pnpm test", result: "failed", toolCallId: ToolCallId.make("c1") }],
        span: { fromCursor: 1, toCursor: 4 }
      } as const
      const evidence = yield* manager.WriteSessionEvidence({
        session,
        agent: "Codex",
        workstreamId,
        entry: evidenceInput,
        idempotencyKey: "evidence"
      })
      const pointer = yield* manager.WriteSessionPointer({
        session,
        agent: "Codex",
        workstreamId,
        entry: {
          type: "pointer",
          turn: session,
          action: "pull_request_opened",
          // As the Agent Manager makes it: this test's transport does not
          // encode it, so the Coordinator does not read the item again.
          link: makeLink({ target: "https://github.com/a/b/pull/2" }),
          toolCallId: ToolCallId.make("c2")
        },
        idempotencyKey: "pointer"
      })
      assert.deepInclude(pointer.entry.body, {
        link: {
          kind: "pull-request",
          target: "https://github.com/a/b/pull/2",
          forge: { provider: "github", repo: "a/b", number: 2 }
        }
      })
      const { entries } = yield* client.ListEntries({ workstreamId })
      assert.deepStrictEqual(entries, [decision.entry, evidence.entry, pointer.entry])
      const { subscriptions } = yield* manager.ListSubscriptions({ sessionId })
      assert.deepStrictEqual(
        subscriptions.map(({ target }) => target.type),
        ["decision", "forge_item"]
      )
      const wrongTurn = yield* manager
        .WriteSessionEvidence({
          session,
          agent: "Codex",
          workstreamId,
          entry: { ...evidenceInput, turn: { id: sessionId, turn: 2 } },
          idempotencyKey: "later"
        })
        .pipe(Effect.flip)
      assert.deepInclude(wrongTurn, { _tag: "NotSessionTurn", sessionId })
    }).pipe(Effect.provide(handlers))
  )

  it.effect("follows, tells, reports and dismisses on both groups", () =>
    Effect.gen(function* () {
      const { client, manager } = yield* clients
      const sessionId = newSessionId()
      const { workstream } = yield* manager.CreateSessionWorkstream({
        sessionId,
        title: "Events",
        idempotencyKey: "start"
      })
      const workstreamId = workstream.id
      const decision = yield* manager.WriteSessionEntry({
        session: { id: sessionId, turn: 1, unvouchedEvent: true },
        agent: "Codex",
        workstreamId,
        entry: {
          type: "decision",
          choice: "c",
          optionsRejected: "",
          rationale: "r",
          authority: "own-call",
          needsReview: false,
          supersedes: [],
          links: []
        },
        idempotencyKey: "decide"
      })
      assert.deepStrictEqual(decision.entry.session, {
        id: sessionId,
        turn: 1,
        unvouchedEvent: true
      })
      const [own] = (yield* manager.ListSubscriptions({ sessionId })).subscriptions
      assert.deepInclude(own, { createdBy: { type: "agent", name: "Codex" } })

      const followed = yield* manager.Subscribe({
        sessionId,
        agent: "Codex",
        target: { type: "forge_item", workstreamId, url: "https://gitea.example/a/b/pulls/2" },
        idempotencyKey: "follow"
      })
      assert.deepInclude(followed.subscription, { createdBy: { type: "agent", name: "Codex" } })
      const byEngineer = yield* client.Subscribe({
        sessionId,
        target: { type: "forge_item", workstreamId, url: "https://github.com/a/b/issues/3" },
        idempotencyKey: "follow"
      })
      assert.include(byEngineer.subscription.createdBy, { type: "person", name: "Ada" })
      assert.isDefined(byEngineer.subscription.createdBy.memberId)
      yield* client.Unsubscribe({ subscriptionId: byEngineer.subscription.id, idempotencyKey: "u" })
      const left = yield* manager.Unsubscribe({
        sessionId,
        subscriptionId: followed.subscription.id,
        idempotencyKey: "u"
      })
      assert.deepInclude(left.subscription.ended, { reason: "removed" })

      const dispute = yield* client.WriteEntry({
        workstreamId,
        entry: { type: "review", verdict: "dispute", targets: [decision.entry.id], text: "No" },
        idempotencyKey: "dispute",
        tellAgent: true
      })
      const [pending] = yield* manager.Events({}).pipe(Stream.take(1), Stream.runCollect)
      assert.strictEqual(pending?.cursor, dispute.cursor)
      assert.deepInclude(pending?.record, {
        subscriber: { type: "session", sessionId },
        sourceEntryId: dispute.entry.id,
        delivery: { type: "pending" }
      })
      const eventId = pending!.record.id
      const reported = yield* manager.ReportEventDelivery({
        sessionId,
        eventId,
        outcome: { type: "undelivered", reason: "session_closed" },
        idempotencyKey: "report"
      })
      assert.deepInclude(reported.record.delivery, { type: "undelivered" })
      const dismissed = yield* client.DismissEvent({ eventId, idempotencyKey: "dismiss" })
      assert.deepInclude(dismissed.record.delivery, {
        type: "dismissed",
        by: byEngineer.subscription.createdBy
      })
      const ended = yield* manager.EndSessionSubscriptions({ sessionId, idempotencyKey: "close" })
      assert.deepStrictEqual(
        ended.subscriptions.map(({ id }) => id),
        [own!.id]
      )
      assert.deepStrictEqual(yield* manager.ListSubscriptions({ sessionId }), { subscriptions: [] })
    }).pipe(Effect.provide(handlers))
  )

  it.effect(
    "keeps a workflow an agent wrote, and has it follow for the engineer who enabled it",
    () =>
      Effect.gen(function* () {
        const { client, manager } = yield* clients
        const session = { id: newSessionId(), turn: 1 }
        const write = (definition: Schema.Json, idempotencyKey: string) =>
          manager.WriteWorkflowVersion({ session, agent: "Codex", definition, idempotencyKey })
        // What is no definition at all is refused in words too, not as a defect.
        assert.deepInclude(yield* Effect.flip(write("answer comments", "bad")), {
          _tag: "InvalidWorkflowDefinition",
          problems: ["The definition: Expected object"]
        })
        const definition = workflowDefinition("Answer", {
          type: "event",
          kinds: ["decision_disputed"]
        })
        const { workflow, version } = yield* write(definition, "good")
        for (const reader of [client, manager]) {
          assert.deepStrictEqual(yield* reader.ListWorkflows({}), { workflows: [workflow] })
          assert.deepStrictEqual(yield* reader.GetWorkflow({ workflowId: workflow.id }), {
            workflow,
            version
          })
        }

        const started = yield* manager.CreateSessionWorkstream({
          sessionId: session.id,
          title: "T",
          idempotencyKey: "workstream"
        })
        const workstreamId = started.workstream.id
        assert.deepStrictEqual(yield* manager.ListJiraSites(), { hosts: [] })
        assert.isFalse(
          yield* manager.IsWorkflowItemLinked({
            workstreamId,
            address: "https://github.com/a/b/issues/1"
          })
        )

        const enablement = {
          managerId: ManagerId.make("0f".repeat(16)),
          enablementId: EnablementId.make("01a27717-87aa-7000-8001-000000000001"),
          workflowId: workflow.id
        }
        const followed = yield* manager.SubscribeWorkflow({
          ...enablement,
          expectedRevision: 0,
          version: 1,
          workstreamId,
          idempotencyKey: "follow"
        })
        assert.include(followed.subscription.createdBy, { type: "person", name: "Ada" })
        assert.isDefined(followed.subscription.createdBy.memberId)
        const decision = yield* client.WriteEntry({
          workstreamId,
          entry: {
            type: "decision",
            choice: "c",
            optionsRejected: "",
            rationale: "r",
            authority: "own-call",
            needsReview: false,
            supersedes: [],
            links: [{ kind: "issue", target: "http://www.github.com/A/B/issues/1" }]
          },
          idempotencyKey: "decide"
        })
        assert.isTrue(
          yield* manager.IsWorkflowItemLinked({
            workstreamId,
            address: "https://github.com/a/b/issues/1#comments"
          })
        )
        const dispute = yield* client.WriteEntry({
          workstreamId,
          entry: { type: "review", verdict: "dispute", targets: [decision.entry.id], text: "" },
          idempotencyKey: "dispute"
        })
        const [pending] = yield* manager
          .Events({ managerId: enablement.managerId })
          .pipe(Stream.take(1), Stream.runCollect)
        assert.strictEqual(pending?.cursor, dispute.cursor)
        const reported = yield* manager.ReportWorkflowEventDelivery({
          managerId: enablement.managerId,
          enablementId: enablement.enablementId,
          eventId: pending!.record.id,
          outcome: { type: "delivered" },
          idempotencyKey: "report"
        })
        assert.strictEqual(reported.record.delivery.type, "delivered")

        const pointer = yield* manager.WriteWorkflowPointer({
          enablementId: enablement.enablementId,
          workflowId: workflow.id,
          version: 1,
          workstreamId,
          entry: {
            run: {
              managerId: enablement.managerId,
              runId: WorkflowRunId.make(`event:${pending!.record.id}`),
              stepId: "answer",
              iteration: 0
            },
            action: { type: "closed" },
            link: { kind: "issue", target: "https://github.com/a/b/issues/1" }
          },
          idempotencyKey: "pointer"
        })
        assert.deepStrictEqual(pointer.entry.author, { type: "workflow", name: "Answer" })
        const ended = yield* manager.EndWorkflowSubscription({
          ...enablement,
          expectedRevision: followed.revision,
          reason: "workflow_disabled",
          idempotencyKey: "end"
        })
        assert.strictEqual(ended.subscription?.ended?.reason, "workflow_disabled")
      }).pipe(Effect.provide(handlers))
  )

  it.effect("keeps a forge token, and never answers with it", () =>
    Effect.gen(function* () {
      const { client } = yield* clients
      const key = { provider: "github", host: "github.com" } as const
      const refused = yield* client
        .SetForgeToken({ ...key, token: Redacted.make("wrong") })
        .pipe(Effect.flip)
      assert.deepInclude(refused, { _tag: "ForgeTokenRejected", problem: "refused" })
      const { integration } = yield* client.SetForgeToken({
        ...key,
        token: Redacted.make("the-engineers-token")
      })
      assert.deepInclude(integration, { ...key, login: "ada", status: { type: "ok" } })
      const listed = yield* client.ListIntegrations({})
      assert.deepStrictEqual(
        listed.integrations.map(({ login }) => login),
        ["ada"]
      )
      assert.notInclude(JSON.stringify(listed), "the-engineers-token")
      assert.deepStrictEqual(yield* client.RemoveForgeToken(key), {})
      assert.deepStrictEqual(yield* client.ListIntegrations({}), {
        integrations: [],
        hostsWithoutToken: []
      })
    }).pipe(Effect.provide(handlers))
  )
})
