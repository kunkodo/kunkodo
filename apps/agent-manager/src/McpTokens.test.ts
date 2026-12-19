import { NodeServices } from "@effect/platform-node"
import { assert, it as test, layer } from "@effect/vitest"
import { Effect, Option, Redacted, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { IdempotencyKey, type SessionWorkstreamStart } from "@kunkodo/protocol"
import { IdGenerator } from "./IdGenerator.ts"
import { McpTokens } from "./McpTokens.ts"
import { SessionStore } from "./SessionStore.ts"
import { UpdateLog } from "./UpdateLog.ts"
import {
  seedProject,
  seedPrompt,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./test/TestStores.ts"

const storedHashes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ token_hash: Schema.String }),
    execute: () => sql`SELECT token_hash FROM mcp_tokens`
  })(undefined)
  return rows.map(({ token_hash }) => token_hash)
})

layer(TestStores, { buildPerTest: true })("McpTokens", (it) => {
  it.effect("knows the open session of a token, and keeps only its hash", () =>
    Effect.gen(function* () {
      const tokens = yield* McpTokens
      const project = yield* seedProject()
      const session = yield* seedSession(project.id, { agent: "codex" })
      const token = Redacted.value(yield* tokens.issue(session.id))
      assert.match(token, /^[A-Za-z0-9_-]{43}$/)

      assert.deepStrictEqual(
        yield* tokens.callerOf(token),
        Option.some({ sessionId: session.id, agent: "codex" as const, checker: false })
      )
      assert.isTrue(Option.isNone(yield* tokens.callerOf("not a token")))
      assert.isTrue(Option.isNone(yield* tokens.callerOf("")))
      const hashes = yield* storedHashes
      assert.strictEqual(hashes.length, 1)
      assert.notInclude(hashes[0], token)
    })
  )

  it.effect("gives each process a token of its own, which ends the last one's", () =>
    Effect.gen(function* () {
      const tokens = yield* McpTokens
      const project = yield* seedProject()
      const [one, two] = [yield* seedSession(project.id), yield* seedSession(project.id)]
      const first = Redacted.value(yield* tokens.issue(one.id))
      const other = Redacted.value(yield* tokens.issue(two.id))
      const next = Redacted.value(yield* tokens.issue(one.id))
      assert.notStrictEqual(first, next)
      assert.isTrue(Option.isNone(yield* tokens.callerOf(first)))
      assert.strictEqual(Option.getOrThrow(yield* tokens.callerOf(next)).sessionId, one.id)
      assert.strictEqual(Option.getOrThrow(yield* tokens.callerOf(other)).sessionId, two.id)
    })
  )

  it.effect("opens nothing once its session is closed", () =>
    Effect.gen(function* () {
      const tokens = yield* McpTokens
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const token = Redacted.value(yield* tokens.issue(session.id))
      yield* (yield* SessionStore).close(session.id)
      assert.isTrue(Option.isNone(yield* tokens.callerOf(token)))
    })
  )

  it.effect("knows how a session's start went with the Coordinator, if it was kept", () =>
    Effect.gen(function* () {
      const tokens = yield* McpTokens
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const plain = yield* seedSession(project.id)
      // Created without a first prompt: nothing was kept.
      assert.isTrue(Option.isNone(yield* tokens.startOf(plain.id)))
      const started = Effect.fnUntraced(function* (
        key: string,
        workstream: SessionWorkstreamStart | null
      ) {
        const ids = yield* IdGenerator
        const id = yield* ids.sessionId
        yield* sessions.create(
          {
            id,
            projectId: project.id,
            agent: "codex",
            checkout: { type: "shared", path: "/repo" },
            config: { mode: "workspace" }
          },
          {
            idempotencyKey: IdempotencyKey.make(`start-${key}`),
            messageId: yield* ids.userMessageId,
            prompt: [{ type: "text", text: "go" }],
            workstream
          }
        )
        return id
      })
      const none = yield* started("a", null)
      assert.deepStrictEqual(yield* tokens.startOf(none), Option.some(null))
      const failed = { type: "failed", reason: "listener" } as const
      const tried = yield* started("b", failed)
      assert.deepStrictEqual(yield* tokens.startOf(tried), Option.some(failed))
    })
  )

  it.effect("counts a session's turns as the prompts handed to its agent", () =>
    Effect.gen(function* () {
      const tokens = yield* McpTokens
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      assert.strictEqual(yield* tokens.turnOf(session.id), 0)
      yield* seedPrompt(session.id, "one")
      yield* seedPrompt(session.id, "two")
      // Waiting, not yet handed over.
      assert.strictEqual(yield* tokens.turnOf(session.id), 0)
      yield* log.dispatchNext(session.id)
      assert.strictEqual(yield* tokens.turnOf(session.id), 1)
      yield* log.append(session.id, { sessionUpdate: "state_update", state: "idle" })
      yield* log.dispatchNext(session.id)
      assert.strictEqual(yield* tokens.turnOf(session.id), 2)
    })
  )
})

test.effect("keeps a token over a restart of the Agent Manager", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const { session, token } = yield* Effect.gen(function* () {
      const project = yield* seedProject()
      const seeded = yield* seedSession(project.id)
      return { session: seeded, token: Redacted.value(yield* (yield* McpTokens).issue(seeded.id)) }
    }).pipe(Effect.provide(storesAt(dataDir)))
    const caller = yield* Effect.gen(function* () {
      return yield* (yield* McpTokens).callerOf(token)
    }).pipe(Effect.provide(storesAt(dataDir)))
    assert.strictEqual(Option.getOrThrow(caller).sessionId, session.id)
  }).pipe(Effect.provide(NodeServices.layer))
)
