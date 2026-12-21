import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { Effect, Layer, Stream } from "effect"
import { RpcTest } from "effect/rpc"
import { TestClock } from "effect/testing"
import packageJson from "../package.json" with { type: "json" }
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import {
  ClientRpcHandlersLive,
  ClientServerRpcs,
  ManagerRpcHandlersLive,
  ManagerServerRpcs
} from "./RpcHandlers.ts"
import { newSessionId, storesOn } from "./test/TestStores.ts"

const expected = { status: "ok", version: packageJson.version }
const defects = HideDefects.layer("Workstream Coordinator")
const config = Layer.succeed(
  CoordinatorConfig,
  CoordinatorConfig.of({ port: 0, allowedOrigins: [], dataDir: "/unused", engineerName: "Ada" })
)
const handlers = Layer.mergeAll(ClientRpcHandlersLive, ManagerRpcHandlersLive).pipe(
  Layer.provideMerge(Shutdown.layer("Workstream Coordinator")),
  Layer.provideMerge(storesOn(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provideMerge(Layer.mergeAll(defects, config))
)

describe("Coordinator RPC handlers", () => {
  it.effect("Health on both groups, and Shutdown requests a stop", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientServerRpcs)
      const manager = yield* RpcTest.makeClient(ManagerServerRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
      assert.deepStrictEqual(yield* manager.Health(), expected)
      const shutdown = yield* Shutdown
      assert.deepStrictEqual(yield* client.Shutdown(), {})
      yield* shutdown.requested
    }).pipe(Effect.provide(handlers))
  )

  it.effect("tells the Agent Manager when a session in none was detached", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientServerRpcs)
      const manager = yield* RpcTest.makeClient(ManagerServerRpcs)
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
      const client = yield* RpcTest.makeClient(ClientServerRpcs)
      const manager = yield* RpcTest.makeClient(ManagerServerRpcs)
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
      assert.deepStrictEqual(approval.entry.author, { type: "person", name: "Ada" })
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

      const page = yield* client.ReadChanges({ afterCursor: 1, limit: 5000 })
      assert.strictEqual(page.headCursor, approval.cursor)
      assert.deepStrictEqual(
        page.changes.map(({ change }) => change.type),
        ["session_attached", "entry", "entry"]
      )
      const live = yield* client.Changes({ afterCursor: 2 }).pipe(Stream.take(2), Stream.runCollect)
      assert.deepStrictEqual(
        [...live].map(({ cursor }) => cursor),
        [3, 4]
      )
    }).pipe(Effect.provide(handlers))
  )

  it.effect("takes checker declarations and writes on the manager group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientServerRpcs)
      const manager = yield* RpcTest.makeClient(ManagerServerRpcs)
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
})
