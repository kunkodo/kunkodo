import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import {
  isDroppedPromptsNotice,
  isUnreadablePromptNotice,
  MessageId,
  PlanId,
  SessionUpdate,
  type SessionUpdateEnvelope,
  ToolCallId
} from "@kunkodo/protocol"
import { Array as Arr, Cause, Effect, Exit, Logger, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { PermissionStore } from "./PermissionStore.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionStore } from "./SessionStore.ts"
import {
  errorFields,
  interleaved,
  meanwhile,
  refuse,
  seedProject,
  seedPrompt,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./test/TestStores.ts"
import { type AcceptedPrompt, type LoggedUpdate, maxPageLength, UpdateLog } from "./UpdateLog.ts"

const start = 1_800_000_000_000

const text = (value: string) => ({ type: "text", text: value }) as const

const chunk = (value: string): LoggedUpdate => ({
  sessionUpdate: "agent_message_chunk",
  messageId: MessageId.make("msg_1"),
  content: text(value)
})

const isLogged = (update: SessionUpdate): update is LoggedUpdate => {
  switch (update.sessionUpdate) {
    case "user_message":
    case "config_option_update":
    case "session_info_update":
    case "permission_request":
    case "permission_resolved":
      return false
    default:
      return true
  }
}

// What `read` returns for a row it cannot decode.
const unreadable = (cursor: number): SessionUpdateEnvelope => ({
  cursor,
  timestamp: 0,
  update: {
    sessionUpdate: "notice",
    severity: "error",
    title: "This entry could not be read",
    description:
      "The Agent Manager's record of it is damaged. The rest of the transcript is intact."
  }
})

const cursors = (envelopes: ReadonlyArray<SessionUpdateEnvelope>) =>
  envelopes.map((envelope) => envelope.cursor)

// What is in the `update_json` column, parsed but not decoded.
const storedUpdates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ update: Schema.fromJsonString(Schema.Json) }),
    execute: () =>
      sql`SELECT update_json AS "update" FROM session_updates ORDER BY session_id, cursor`
  })
  return (yield* rows(undefined)).map((row) => row.update)
})

layer(TestStores, { buildPerTest: true })("UpdateLog", (it) => {
  it.effect("gives each update the session's next cursor, from one, and the clock's time", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      assert.strictEqual(yield* log.latestCursor(session.id), 0)
      yield* TestClock.setTime(start)

      const first = yield* log.append(session.id, chunk("a"))
      yield* TestClock.adjust("1 second")
      const second = yield* log.append(session.id, chunk("b"))
      const third = yield* log.append(session.id, chunk("c"))

      assert.deepStrictEqual(first, { cursor: 1, timestamp: start, update: chunk("a") })
      assert.deepStrictEqual(second, { cursor: 2, timestamp: start + 1000, update: chunk("b") })
      assert.deepStrictEqual(third, { cursor: 3, timestamp: start + 1000, update: chunk("c") })
      assert.strictEqual(yield* log.latestCursor(session.id), 3)
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [first, second, third])
    })
  )

  it.effect("counts each session's cursors separately", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const one = yield* seedSession(project.id)
      const two = yield* seedSession(project.id)

      yield* log.append(one.id, chunk("one a"))
      yield* log.append(two.id, chunk("two a"))
      yield* log.append(one.id, chunk("one b"))

      assert.deepStrictEqual(
        (yield* log.read(one.id, { limit: 10 })).map(({ cursor, update }) => [cursor, update]),
        [
          [1, chunk("one a")],
          [2, chunk("one b")]
        ]
      )
      assert.deepStrictEqual(
        (yield* log.read(two.id, { limit: 10 })).map(({ cursor, update }) => [cursor, update]),
        [[1, chunk("two a")]]
      )
      assert.strictEqual(yield* log.latestCursor(two.id), 1)
      const sessions = yield* SessionStore
      assert.deepStrictEqual(yield* sessions.list({ projectId: project.id }), [
        { ...one, headCursor: 2 },
        { ...two, headCursor: 1 }
      ])
    })
  )

  it.effect("keeps cursors gapless and in order when many appends run at once", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const one = yield* seedSession(project.id)
      const two = yield* seedSession(project.id)
      const count = 150

      // Three hundred appends, interleaved across two sessions, all at once.
      const appended = yield* interleaved(
        Arr.range(1, count * 2).map((n) => {
          const session = n % 2 === 0 ? one : two
          return log
            .append(session.id, chunk(String(n)))
            .pipe(Effect.map((envelope) => ({ sessionId: session.id, n, envelope })))
        })
      )

      for (const session of [one, two]) {
        const returned = appended.filter((entry) => entry.sessionId === session.id)
        // Every append got its own cursor, and together they are 1 to count.
        assert.deepStrictEqual(
          returned.map((entry) => entry.envelope.cursor).toSorted((a, b) => a - b),
          Arr.range(1, count)
        )

        const stored = yield* log.read(session.id, { limit: count * 2 })
        assert.deepStrictEqual(cursors(stored), Arr.range(1, count))
        assert.strictEqual(yield* log.latestCursor(session.id), count)
        // The log holds, at each cursor, the update whose append returned it.
        const byCursor = new Map(returned.map((entry) => [entry.envelope.cursor, entry.n]))
        for (const envelope of stored) {
          assert.deepStrictEqual(envelope.update, chunk(String(byCursor.get(envelope.cursor))))
        }
      }
    })
  )

  it.effect("reads a range after a cursor, in order, up to a limit", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      for (const n of Arr.range(1, 7)) yield* log.append(session.id, chunk(String(n)))

      assert.deepStrictEqual(cursors(yield* log.read(session.id, { limit: 3 })), [1, 2, 3])
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 0, limit: 3 })),
        [1, 2, 3]
      )
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 3, limit: 3 })),
        [4, 5, 6]
      )
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 6, limit: 3 })),
        [7]
      )
      assert.deepStrictEqual(cursors(yield* log.read(session.id, { afterCursor: 7, limit: 3 })), [])
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 99, limit: 3 })),
        []
      )
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 2, limit: 100 })),
        [3, 4, 5, 6, 7]
      )

      // Paging by the last cursor read walks the whole log, once.
      const pages: Array<number> = []
      let after = 0
      while (true) {
        const page = yield* log.read(session.id, { afterCursor: after, limit: 2 })
        const last = page.at(-1)
        if (last === undefined) break
        pages.push(...cursors(page))
        after = last.cursor
      }
      assert.deepStrictEqual(pages, [1, 2, 3, 4, 5, 6, 7])
    })
  )

  it.effect("reports the log head even for a limited or empty catch-up page", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const missing = yield* ids.sessionId
      const error = yield* Effect.flip(log.readPage(missing, { limit: 1 }))
      assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId: missing })
      assert.deepStrictEqual(yield* log.readPage(id, { limit: 1 }), { updates: [], headCursor: 0 })
      yield* log.append(id, chunk("a"))
      const second = yield* log.append(id, chunk("b"))
      yield* log.append(id, chunk("c"))
      assert.deepStrictEqual(yield* log.readPage(id, { afterCursor: 1, limit: 1 }), {
        updates: [second],
        headCursor: 3
      })
      assert.deepStrictEqual(yield* log.readPage(id, { afterCursor: 3, limit: 1 }), {
        updates: [],
        headCursor: 3
      })
    })
  )

  it.effect("reads nothing for a session with no updates, or no such session", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const missing = yield* ids.sessionId

      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [])
      assert.deepStrictEqual(yield* log.read(missing, { limit: 10 }), [])
      assert.strictEqual(yield* log.latestCursor(missing), 0)
    })
  )

  it.effect("refuses a limit or a cursor that is not a whole number in range", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      for (const options of [{ limit: 0 }, { limit: 1.5 }, { afterCursor: -1, limit: 10 }]) {
        const error = yield* Effect.flip(log.read(session.id, options))
        assert.strictEqual(error._tag, "StoreError")
        assert.strictEqual(error.message, "UpdateLog.read: a value did not match its schema")
      }
    })
  )

  it.effect(
    "fails with SessionNotFound, and writes nothing, for a session that does not exist",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const sessionId = yield* ids.sessionId

        const error = yield* Effect.flip(log.append(sessionId, chunk("a")))

        assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId })
        assert.deepStrictEqual(yield* storedUpdates, [])
      })
  )

  it.effect("stores and returns every kind of update it takes unchanged", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const toolCallId = ToolCallId.make("tool_1")
      const planId = PlanId.make("plan_1")
      const updates: ReadonlyArray<LoggedUpdate> = [
        { sessionUpdate: "state_update", state: "running" },
        { sessionUpdate: "state_update", state: "requires_action" },
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId,
          content: { type: "diff", changes: [{ operation: "add", path: "/a file" }] }
        },
        chunk("answer"),
        {
          sessionUpdate: "agent_thought_chunk",
          messageId: MessageId.make("msg_2"),
          content: text("thinking")
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId,
          title: "pnpm test",
          kind: "execute",
          status: "in_progress",
          locations: [{ path: "/repo/package.json", line: 3 }],
          rawInput: { command: ["pnpm", "test"], env: null }
        },
        // Null clears a field, which is not the same as leaving it out.
        { sessionUpdate: "tool_call_update", toolCallId, title: null, content: null },
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId,
          content: { type: "content", content: text("ok") }
        },
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId,
            entries: [{ content: "Test", priority: "high", status: "in_progress" }]
          }
        },
        { sessionUpdate: "plan_update", plan: { type: "markdown", planId, content: "# Plan" } },
        {
          sessionUpdate: "usage_update",
          used: 10,
          size: 1000,
          cost: { amount: 0.01, currency: "USD" }
        },
        { sessionUpdate: "usage_update", cost: null },
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Restarted",
          description: "The Agent Manager restarted, so this session may have lost work."
        },
        {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          error: { code: -32603, message: "Agent exited" }
        }
      ]

      const appended = yield* Effect.forEach(updates, (update) => log.append(session.id, update))

      assert.deepStrictEqual(
        appended.map((envelope) => envelope.update),
        [...updates]
      )
      const read = yield* log.read(session.id, { limit: 100 })
      assert.deepStrictEqual(read, appended)
      assert.deepStrictEqual(cursors(read), Arr.range(1, updates.length))
      assert.deepStrictEqual(yield* storedUpdates, [...updates])
    })
  )

  it.effect("keeps an update variant it does not know exactly as it arrived", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      // A variant from a newer protocol, as it would arrive on the wire.
      const wire: Schema.Json = {
        sessionUpdate: "terminal_output",
        terminalId: "term_1",
        data: { text: "$ ls", truncated: false, lines: [1, 2, null] }
      }
      const update = yield* Schema.decodeUnknownEffect(SessionUpdate)(wire)
      assert.strictEqual(update.sessionUpdate, "unknown")
      if (update.sessionUpdate !== "unknown") return

      const appended = yield* log.append(session.id, update)

      assert.deepStrictEqual(appended.update, update)
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [appended])
      // Stored, and sent on again, in its own shape, not wrapped as "unknown".
      assert.deepStrictEqual(yield* storedUpdates, [wire])
      assert.deepStrictEqual(yield* Schema.encodeEffect(SessionUpdate)(appended.update), wire)
    })
  )

  it.effect("rejects invalid updates before they can take a cursor or change state", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const invalid: ReadonlyArray<LoggedUpdate> = [
        { sessionUpdate: "state_update", state: "running", stopReason: "cancelled" },
        { sessionUpdate: "unknown", raw: { sessionUpdate: "notice" } },
        { sessionUpdate: "notice", severity: "info", title: "" },
        { sessionUpdate: "usage_update", used: -1 }
      ]
      for (const update of invalid) {
        const error = yield* Effect.flip(log.append(session.id, update))
        assert.strictEqual(error._tag, "StoreError")
      }
      assert.deepStrictEqual(yield* storedUpdates, [])
      assert.deepStrictEqual(yield* sessions.get(session.id), session)
      assert.strictEqual((yield* log.append(session.id, chunk("ok"))).cursor, 1)
    })
  )

  it.effect("sets the session's state from a state_update, and from nothing else", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)

      yield* TestClock.adjust("1 second")
      yield* log.append(session.id, chunk("a"))
      assert.deepStrictEqual(yield* sessions.get(session.id), { ...session, headCursor: 1 })

      yield* log.append(session.id, { sessionUpdate: "state_update", state: "running" })
      assert.deepStrictEqual(yield* sessions.get(session.id), {
        ...session,
        headCursor: 2,
        state: "running",
        updatedAt: start + 1000
      })

      yield* TestClock.adjust("1 second")
      yield* log.append(session.id, { sessionUpdate: "state_update", state: "requires_action" })
      assert.strictEqual((yield* sessions.get(session.id)).state, "requires_action")

      yield* log.append(session.id, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled"
      })
      assert.deepStrictEqual(yield* sessions.get(session.id), {
        ...session,
        headCursor: 4,
        state: "idle",
        updatedAt: start + 2000
      })
    })
  )

  it.effect("rejects empty prompts and invalid keys without consuming a key or cursor", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id: sessionId } = yield* seedSession(project.id)
      const messageId = yield* ids.userMessageId
      for (const idempotencyKey of ["", "x".repeat(256), "half a pair \uD83D"]) {
        const error = yield* Effect.flip(
          log.appendUserMessage({
            sessionId,
            messageId,
            content: [text("prompt")],
            idempotencyKey
          })
        )
        assert.strictEqual(error._tag, "StoreError")
      }
      const idempotencyKey = "😀".repeat(255)
      const error = yield* Effect.flip(
        log.appendUserMessage({
          sessionId,
          messageId,
          content: [text(""), text("")],
          idempotencyKey
        })
      )
      assert.strictEqual(error._tag, "StoreError")
      assert.deepStrictEqual(yield* storedUpdates, [])
      const result = yield* log.appendUserMessage({
        sessionId,
        messageId,
        content: [text("prompt")],
        idempotencyKey
      })
      assert.isFalse(result.duplicate)
      assert.strictEqual(yield* log.latestCursor(sessionId), 1)
    })
  )

  it.effect("refuses new prompts after closure while keeping accepted keys replayable", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id: sessionId } = yield* seedSession(project.id)
      const messageId = yield* ids.userMessageId
      yield* log.appendUserMessage({
        sessionId,
        messageId,
        content: [text("first")],
        idempotencyKey: "k"
      })
      const { session: closed } = yield* sessions.close(sessionId)
      const retry = yield* log.appendUserMessage({
        sessionId,
        messageId: yield* ids.userMessageId,
        content: [text("retry")],
        idempotencyKey: "k"
      })
      assert.deepStrictEqual(retry, { duplicate: true, messageId, cursor: 1 })
      const error = yield* Effect.flip(
        log.appendUserMessage({
          sessionId,
          messageId: yield* ids.userMessageId,
          content: [text("new")]
        })
      )
      assert.deepStrictEqual(errorFields(error), { _tag: "SessionClosed", sessionId })
      assert.deepStrictEqual(yield* sessions.get(sessionId), closed)
    })
  )

  it.effect("appends a prompt as a user message", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      yield* TestClock.setTime(start)
      const messageId = yield* ids.userMessageId

      const result = yield* log.appendUserMessage({
        sessionId: session.id,
        messageId,
        content: [text("hello")]
      })

      const envelope: SessionUpdateEnvelope = {
        cursor: 1,
        timestamp: start,
        update: { sessionUpdate: "user_message", messageId, content: [text("hello")] }
      }
      assert.deepStrictEqual(result, { duplicate: false, messageId, cursor: 1, envelope })
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [envelope])
    })
  )

  it.effect(
    "appends a prompt once per idempotency key, and answers a retry with the first id",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        const firstId = yield* ids.userMessageId

        const first = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: firstId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
        assert.isFalse(first.duplicate)
        assert.strictEqual(first.messageId, firstId)

        // The retry mints a new id and may even carry other content.
        const retry = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("hello again")],
          idempotencyKey: "key-1"
        })
        assert.deepStrictEqual(retry, { duplicate: true, messageId: firstId, cursor: 1 })
        assert.strictEqual(yield* log.latestCursor(session.id), 1)

        // Another key, and no key at all, each insert.
        const otherId = yield* ids.userMessageId
        const other = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: otherId,
          content: [text("next")],
          idempotencyKey: "key-2"
        })
        const unkeyed = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("no key")]
        })
        assert.isFalse(other.duplicate)
        assert.isFalse(unkeyed.duplicate)
        assert.deepStrictEqual([other.cursor, unkeyed.cursor], [2, 3])
        assert.deepStrictEqual(cursors(yield* log.read(session.id, { limit: 10 })), [1, 2, 3])

        // A retry names the cursor of its own message, not the log's head.
        const later = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("next")],
          idempotencyKey: "key-2"
        })
        assert.deepStrictEqual(later, { duplicate: true, messageId: otherId, cursor: 2 })
      })
  )

  it.effect("scopes an idempotency key to its session", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const one = yield* seedSession(project.id)
      const two = yield* seedSession(project.id)
      const oneId = yield* ids.userMessageId
      const twoId = yield* ids.userMessageId

      const inOne = yield* log.appendUserMessage({
        sessionId: one.id,
        messageId: oneId,
        content: [text("hello")],
        idempotencyKey: "key-1"
      })
      const inTwo = yield* log.appendUserMessage({
        sessionId: two.id,
        messageId: twoId,
        content: [text("hello")],
        idempotencyKey: "key-1"
      })

      assert.deepStrictEqual([inOne.duplicate, inOne.messageId], [false, oneId])
      assert.deepStrictEqual([inTwo.duplicate, inTwo.messageId], [false, twoId])
      assert.strictEqual(yield* log.latestCursor(one.id), 1)
      assert.strictEqual(yield* log.latestCursor(two.id), 1)
    })
  )

  it.effect("inserts once when the same keyed prompt arrives many times at once", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      const results = yield* interleaved(
        Arr.range(1, 20).map(() =>
          Effect.gen(function* () {
            return yield* log.appendUserMessage({
              sessionId: session.id,
              messageId: yield* ids.userMessageId,
              content: [text("hello")],
              idempotencyKey: "key-1"
            })
          })
        )
      )

      assert.strictEqual(results.filter((result) => !result.duplicate).length, 1)
      assert.strictEqual(new Set(results.map((result) => result.messageId)).size, 1)
      assert.strictEqual(yield* log.latestCursor(session.id), 1)
    })
  )

  it.effect("records no key when the prompt's session does not exist", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const sql = yield* SqlClient.SqlClient
      const sessionId = yield* ids.sessionId

      const error = yield* Effect.flip(
        log.appendUserMessage({
          sessionId,
          messageId: yield* ids.userMessageId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
      )

      assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId })
      const keys = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ idempotency_key: Schema.String }),
        execute: () => sql`SELECT idempotency_key FROM prompts`
      })
      assert.deepStrictEqual(yield* keys(undefined), [])
    })
  )

  it.effect("hands out accepted prompts one turn at a time, in order", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const { id: otherId } = yield* seedSession(project.id)
      assert.deepStrictEqual(yield* log.dispatchNext(id), Option.none())
      const first = yield* seedPrompt(id, "first")
      const second = yield* seedPrompt(id, "second")
      const elsewhere = yield* seedPrompt(otherId, "elsewhere")
      yield* TestClock.setTime(start)
      assert.deepStrictEqual(yield* log.listUndispatched(id), [
        { messageId: first, prompt: [text("first")] },
        { messageId: second, prompt: [text("second")] }
      ])

      const running = { sessionUpdate: "state_update", state: "running" } as const
      assert.deepStrictEqual(
        yield* log.dispatchNext(id),
        Option.some({
          messageId: first,
          prompt: [text("first")],
          envelope: { cursor: 3, timestamp: start, update: running }
        })
      )
      assert.strictEqual((yield* sessions.get(id)).state, "running")

      // The turn is running, or waiting on a permission request.
      assert.deepStrictEqual(yield* log.dispatchNext(id), Option.none())
      yield* log.append(id, { sessionUpdate: "state_update", state: "requires_action" })
      assert.deepStrictEqual(yield* log.dispatchNext(id), Option.none())
      assert.deepStrictEqual(yield* log.listUndispatched(id), [
        { messageId: second, prompt: [text("second")] }
      ])

      yield* log.append(id, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn"
      })
      const next = yield* log.dispatchNext(id)
      assert.strictEqual(Option.getOrThrow(next).messageId, second)
      yield* log.append(id, { sessionUpdate: "state_update", state: "idle" })
      assert.deepStrictEqual(yield* log.dispatchNext(id), Option.none())
      assert.deepStrictEqual(yield* log.listUndispatched(otherId), [
        { messageId: elsewhere, prompt: [text("elsewhere")] }
      ])
    })
  )

  it.effect("dispatches nothing for a closed session, even if a prompt still waits", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* seedPrompt(id, "hello")
      // Closing drops the queue, so only a damaged database looks like this.
      yield* sql`UPDATE sessions SET closed_at = 1 WHERE id = ${id}`

      assert.deepStrictEqual(yield* log.dispatchNext(id), Option.none())
    })
  )

  it.effect("starts one turn when dispatched many times at once", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const first = yield* seedPrompt(id, "first")
      yield* seedPrompt(id, "second")

      const dispatched = yield* interleaved(Arr.range(1, 10).map(() => log.dispatchNext(id)))

      assert.deepStrictEqual(
        dispatched.filter(Option.isSome).map((prompt) => prompt.value.messageId),
        [first]
      )
    })
  )

  it.effect("drops the prompts still waiting, says how many, and leaves the running one", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      assert.deepStrictEqual(yield* log.dropUndispatched(id), {
        droppedPrompts: [],
        envelopes: []
      })
      yield* seedPrompt(id, "running")
      const second = yield* seedPrompt(id, "second")
      const third = yield* seedPrompt(id, "third")
      yield* log.dispatchNext(id)

      const dropped = yield* log.dropUndispatched(id)

      assert.deepStrictEqual(dropped.droppedPrompts, [second, third])
      const loggedDrop = dropped.envelopes[0]?.update
      assert.isTrue(loggedDrop?.sessionUpdate === "notice" && isDroppedPromptsNotice(loggedDrop))
      assert.deepStrictEqual(dropped.envelopes, [
        {
          cursor: 5,
          timestamp: 0,
          update: {
            sessionUpdate: "notice",
            severity: "info",
            title: "2 waiting prompts were dropped",
            droppedMessageIds: [second, third]
          }
        }
      ])
      assert.deepStrictEqual(yield* log.read(id, { afterCursor: 4, limit: 10 }), dropped.envelopes)
      assert.deepStrictEqual(yield* log.listUndispatched(id), [])
      yield* log.append(id, { sessionUpdate: "state_update", state: "idle" })
      assert.deepStrictEqual(yield* log.dispatchNext(id), Option.none())

      // One accepted after the drop is not part of it.
      const fourth = yield* seedPrompt(id, "fourth")
      const [notice] = (yield* log.dropUndispatched(id)).envelopes
      assert.deepStrictEqual(notice?.update, {
        sessionUpdate: "notice",
        severity: "info",
        title: "1 waiting prompt was dropped",
        droppedMessageIds: [fourth]
      })
    })
  )

  it.effect("writes all of a change or none of it", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const waiting: AcceptedPrompt = {
        messageId: yield* seedPrompt(id, "waiting"),
        prompt: [text("waiting")]
      }
      const session = yield* sessions.get(id)
      const prompt = {
        sessionId: id,
        messageId: yield* ids.userMessageId,
        content: [text("hello")] as const,
        idempotencyKey: "key-1"
      }

      // Each refuses the last statement of the write, so what came before it
      // is there to be rolled back.
      for (const [event, attempt] of [
        [
          "UPDATE OF state ON sessions",
          Effect.flip(log.append(id, { sessionUpdate: "state_update", state: "running" }))
        ],
        ["INSERT ON prompts", Effect.flip(log.appendUserMessage(prompt))],
        ["UPDATE OF state ON sessions", Effect.flip(log.dispatchNext(id))],
        ["INSERT ON session_updates", Effect.flip(log.dropUndispatched(id))]
      ] as const) {
        yield* refuse(event)
        const error = yield* attempt
        yield* sql`DROP TRIGGER refused`
        assert.strictEqual(error._tag, "StoreError")
        assert.deepStrictEqual(yield* sessions.get(id), session, event)
        assert.deepStrictEqual(yield* log.listUndispatched(id), [waiting], event)
      }

      // The refused prompt did not use up its key.
      const retry = yield* log.appendUserMessage(prompt)
      assert.isFalse(retry.duplicate)
    })
  )

  it.effect("dies, and writes nothing, when a write is called inside a transaction", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const projects = yield* ProjectStore
      const permissions = yield* PermissionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* seedPrompt(id, "waiting")
      const before = yield* sessions.list()
      const requestId = yield* ids.permissionRequestId

      const dies = <A, E, R>(write: Effect.Effect<A, E, R>) =>
        sql.withTransaction(write).pipe(
          Effect.exit,
          Effect.map((exit) => Exit.isFailure(exit) && Cause.hasDies(exit.cause))
        )
      const died = {
        append: yield* dies(log.append(id, chunk("a"))),
        appendUserMessage: yield* dies(seedPrompt(id, "more")),
        dispatchNext: yield* dies(log.dispatchNext(id)),
        dropUndispatched: yield* dies(log.dropUndispatched(id)),
        setConfig: yield* dies(sessions.setConfig(id, { mode: "plan" })),
        setTitle: yield* dies(sessions.setTitle(id, "title")),
        close: yield* dies(sessions.close(id)),
        markWorktreeRemoved: yield* dies(sessions.markWorktreeRemoved(id)),
        create: yield* dies(seedSession(project.id)),
        insert: yield* dies(seedProject("/repos/other")),
        remove: yield* dies(projects.remove(project.id)),
        record: yield* dies(
          permissions.record({
            id: requestId,
            sessionId: id,
            title: "Run?",
            subject: { type: "tool_call", toolCall: { toolCallId: ToolCallId.make("t") } },
            options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }]
          })
        ),
        resolve: yield* dies(permissions.resolve(requestId, { outcome: "cancelled" })),
        cancelPending: yield* dies(permissions.cancelPending(id)),
        recover: yield* dies(sessions.recover(id)),
        loseMemory: yield* dies(sessions.loseMemory(id))
      }
      for (const [name, result] of Object.entries(died)) assert.isTrue(result, name)

      assert.deepStrictEqual(yield* sessions.list(), before)
      assert.deepStrictEqual(yield* projects.list(), [project])
      assert.strictEqual((yield* log.listUndispatched(id)).length, 1)
    })
  )

  it.effect("drops a waiting prompt that cannot be read, says so, and takes the next", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* seedPrompt(id, "damaged")
      yield* sql`UPDATE session_updates SET update_json = '{' WHERE session_id = ${id}`
      const second = yield* seedPrompt(id, "second")
      assert.deepStrictEqual(
        (yield* log.listUndispatched(id)).map(({ messageId }) => messageId),
        [second]
      )

      const next = Option.getOrThrow(yield* log.dispatchNext(id))

      assert.strictEqual(next.messageId, second)
      const updates = (yield* log.read(id, { afterCursor: 2, limit: 10 })).map(
        ({ update }) => update
      )
      const promptNotice = updates[0]
      assert.isTrue(
        promptNotice?.sessionUpdate === "notice" && isUnreadablePromptNotice(promptNotice)
      )
      assert.deepStrictEqual(updates, [
        {
          sessionUpdate: "notice",
          severity: "error",
          title: "A waiting prompt could not be read, and was not sent"
        },
        { sessionUpdate: "state_update", state: "running" }
      ])
      assert.isFalse(yield* log.hasUndispatched(id))
    })
  )

  it.effect("refuses a new prompt while the session closes, and still answers a retry", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id: sessionId } = yield* seedSession(project.id)
      const first = {
        sessionId,
        messageId: yield* ids.userMessageId,
        content: [text("a")]
      } as const
      yield* log.appendUserMessage({ ...first, idempotencyKey: "key-1" })

      const messageId = yield* ids.userMessageId
      const retry = yield* log.appendUserMessage(
        { ...first, messageId, idempotencyKey: "key-1" },
        { closing: true }
      )
      assert.deepStrictEqual(retry, { duplicate: true, messageId: first.messageId, cursor: 1 })
      const refused = yield* Effect.flip(
        log.appendUserMessage({ ...first, messageId }, { closing: true })
      )
      assert.strictEqual(refused._tag, "SessionClosed")
      assert.strictEqual(yield* log.latestCursor(sessionId), 1)
    })
  )

  it.effect("sets the state that was stored, not one the caller changed it to since", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const update = { sessionUpdate: "state_update" as const, state: "running" }

      const [envelope] = yield* meanwhile(log.append(id, update), {
        before: "INSERT INTO session_updates",
        other: Effect.sync(() => Object.assign(update, { state: "requires_action" }))
      })

      assert.deepStrictEqual(envelope.update, { sessionUpdate: "state_update", state: "running" })
      assert.strictEqual((yield* sessions.get(id)).state, "running")
    })
  )

  it.effect("ends a page early when its updates are large, but never before the first", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const half = chunk("x".repeat(maxPageLength / 2))
      const huge = chunk("x".repeat(maxPageLength))
      for (const update of [chunk("a"), half, half, huge, chunk("b")]) yield* log.append(id, update)

      const pages: Array<ReadonlyArray<number>> = []
      let afterCursor = 0
      while (afterCursor < 5) {
        const { updates } = yield* log.readPage(id, { afterCursor, limit: 10 })
        pages.push(updates.map(({ cursor }) => cursor))
        afterCursor = updates.at(-1)?.cursor ?? 5
      }

      assert.deepStrictEqual(pages, [[1, 2], [3], [4], [5]])
    })
  )

  it.effect("pages turn tool updates by cursor and excludes other update kinds", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const toolCallId = ToolCallId.make("tool")
      yield* log.append(id, chunk("before"))
      for (let index = 0; index < 1001; index++) {
        yield* log.append(id, { sessionUpdate: "tool_call_update", toolCallId, name: "shell" })
      }
      yield* log.append(id, chunk("interleaved"))
      const last = yield* log.append(id, {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId,
        content: { type: "content", content: { type: "text", text: "output" } }
      })
      yield* log.append(id, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" })
      const first = yield* log.readToolUpdates(id, 1, last.cursor)
      assert.lengthOf(first, 1000)
      assert.strictEqual(first[0]?.cursor, 2)
      const rest = yield* log.readToolUpdates(id, first.at(-1)?.cursor ?? 0, last.cursor)
      assert.deepStrictEqual(cursors(rest), [1002, last.cursor])
    })
  )

  it.effect("keeps tool pages within the byte budget except for a single large row", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const toolCallId = ToolCallId.make("tool")
      for (const size of [maxPageLength / 2, maxPageLength / 2, maxPageLength, 1]) {
        yield* log.append(id, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          rawOutput: "x".repeat(size)
        })
      }
      for (const after of [0, 1, 2, 3])
        assert.deepStrictEqual(cursors(yield* log.readToolUpdates(id, after, 4)), [after + 1])
    })
  )

  it.effect("reads a page and its head cursor as of one moment", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const first = yield* log.append(id, chunk("a"))

      const [page] = yield* meanwhile(log.readPage(id, { limit: 10 }), {
        before: "ORDER BY cursor",
        other: log.append(id, chunk("b"))
      })

      assert.deepStrictEqual(page, { updates: [first], headCursor: 1 })
    })
  )

  it.effect("replays past an entry it cannot read, with an error notice in its place", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const first = yield* log.append(id, chunk("a"))
      const [malformed, invalid] = ['{"SECRET', '{"sessionUpdate":"notice","title":["SECRET"]}']
      for (const stored of [malformed, invalid]) {
        const { cursor } = yield* log.append(id, chunk("b"))
        yield* sql`
          UPDATE session_updates SET update_json = ${stored}
          WHERE session_id = ${id} AND cursor = ${cursor}
        `
      }
      const last = yield* log.append(id, chunk("c"))
      const logged: Array<string> = []
      const logger = Logger.make((entry) => {
        logged.push(`${String(entry.message)} ${Cause.pretty(entry.cause)}`)
      })

      const [read, page] = yield* Effect.all([
        log.read(id, { limit: 10 }),
        log.readPage(id, { afterCursor: 1, limit: 2 })
      ]).pipe(Effect.provide(Logger.layer([logger])))

      assert.deepStrictEqual(read, [first, unreadable(2), unreadable(3), last])
      assert.deepStrictEqual(page, { updates: [unreadable(2), unreadable(3)], headCursor: 4 })
      // The log says where, and never what.
      assert.strictEqual(logged.length, 4)
      for (const [i, line] of logged.entries()) {
        assert.include(line, `cursor ${(i % 2) + 2} of session ${id}`)
        assert.notInclude(line, "SECRET")
      }
      // The rows are left as they are.
      const rows = yield* SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ update: Schema.String }),
        execute: () =>
          sql`SELECT update_json AS "update" FROM session_updates WHERE cursor IN (2, 3) ORDER BY cursor`
      })(undefined)
      assert.deepStrictEqual(
        rows.map((row) => row.update),
        [malformed, invalid]
      )
    })
  )

  it.effect("never dispatches a prompt it cannot read, and can drop it", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      // Well formed, but another message's.
      const other = yield* Schema.encodeEffect(Schema.fromJsonString(SessionUpdate))({
        sessionUpdate: "user_message",
        messageId: yield* ids.userMessageId,
        content: [text("rm -rf")]
      })
      for (const stored of ["{}", other]) {
        const damage = sql`
          UPDATE session_updates SET update_json = ${stored}
          WHERE session_id = ${id} AND cursor = ${(yield* log.latestCursor(id)) + 1}
        `
        yield* seedPrompt(id, "hello")
        yield* damage
        assert.isTrue(Option.isNone(yield* log.dispatchNext(id)))
        assert.strictEqual((yield* sessions.get(id)).state, "idle")
        assert.isFalse(yield* log.hasUndispatched(id))
      }

      const cursor = (yield* log.latestCursor(id)) + 1
      const messageId = yield* seedPrompt(id, "hello")
      yield* sql`UPDATE session_updates SET update_json = '{}' WHERE session_id = ${id} AND cursor = ${cursor}`
      assert.isTrue(yield* log.hasUndispatched(id))
      assert.deepStrictEqual((yield* log.dropUndispatched(id)).droppedPrompts, [messageId])
    })
  )
})

layer(NodeServices.layer)("UpdateLog on disk", (it) => {
  it.effect("reopens future updates, nested variants and enum values without rewriting them", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const wire: ReadonlyArray<Schema.Json> = [
        { sessionUpdate: "future_update", body: [null, true, 3] },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool",
          kind: "future",
          status: "queued",
          content: [
            { type: "terminal", id: 1 },
            { type: "content", content: { type: "audio", bytes: [1, 2] } }
          ]
        },
        { sessionUpdate: "plan_update", plan: { type: "graph", nodes: [] } },
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "plan",
            entries: [{ content: "", priority: "urgent", status: "blocked" }]
          }
        },
        { sessionUpdate: "notice", severity: "trace", title: "Done" },
        { sessionUpdate: "state_update", state: "idle", stopReason: "timeout" },
        { sessionUpdate: "state_update", state: "paused" }
      ]
      const updates = (yield* Schema.decodeUnknownEffect(Schema.Array(SessionUpdate))(wire)).filter(
        isLogged
      )
      assert.strictEqual(updates.length, wire.length)
      const sessionId = yield* Effect.gen(function* () {
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        for (const update of updates) yield* log.append(session.id, update)
        return session.id
      }).pipe(Effect.provide(storesAt(dataDir)))

      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore
        const log = yield* UpdateLog
        const session = yield* sessions.get(sessionId)
        assert.strictEqual(session.state, "paused")
        assert.strictEqual(session.headCursor, wire.length)
        assert.deepStrictEqual(yield* storedUpdates, wire)
        const page = yield* log.read(sessionId, { limit: wire.length })
        assert.deepStrictEqual(
          page.map(({ update }) => update),
          updates
        )
        const encoded = yield* Schema.encodeEffect(Schema.Array(SessionUpdate))(
          page.map(({ update }) => update)
        )
        assert.deepStrictEqual(encoded, wire)
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )

  it.effect("keeps the transcript and its keys, and carries on counting, after reopening", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir

      const before = yield* Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        const prompt = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
        yield* log.append(session.id, { sessionUpdate: "state_update", state: "running" })
        yield* log.append(session.id, chunk("answer"))
        return {
          session,
          messageId: prompt.messageId,
          transcript: yield* log.read(session.id, { limit: 10 })
        }
      }).pipe(Effect.provide(storesAt(dataDir)))
      assert.deepStrictEqual(cursors(before.transcript), [1, 2, 3])

      yield* Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const sessionId = before.session.id
        assert.deepStrictEqual(yield* log.read(sessionId, { limit: 10 }), before.transcript)
        assert.strictEqual(yield* log.latestCursor(sessionId), 3)

        // The retry of a prompt the last process accepted is still a retry.
        const retry = yield* log.appendUserMessage({
          sessionId,
          messageId: yield* ids.userMessageId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
        assert.deepStrictEqual(retry, { duplicate: true, messageId: before.messageId, cursor: 1 })

        const next = yield* log.append(sessionId, chunk("more"))
        assert.strictEqual(next.cursor, 4)
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )

  it.effect("still runs the prompts a restart caught waiting, and finds the turn it cut off", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir

      const before = yield* Effect.gen(function* () {
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const { id: waiting } = yield* seedSession(project.id)
        const { id: cutOff } = yield* seedSession(project.id)
        const prompts = [
          yield* seedPrompt(waiting, "one"),
          yield* seedPrompt(waiting, "two"),
          yield* seedPrompt(cutOff, "lost"),
          yield* seedPrompt(cutOff, "three")
        ] as const
        // The process dies here: dispatched, and perhaps not yet with the agent.
        yield* log.dispatchNext(cutOff)
        return { waiting, cutOff, prompts }
      }).pipe(Effect.provide(storesAt(dataDir)))
      const { waiting, cutOff, prompts } = before

      yield* Effect.gen(function* () {
        const log = yield* UpdateLog
        const sessions = yield* SessionStore
        assert.deepStrictEqual(yield* sessions.listUnfinished, [cutOff])
        assert.deepStrictEqual(yield* sessions.listWithUndispatched, [waiting, cutOff])

        yield* sessions.recover(cutOff)
        assert.deepStrictEqual(yield* sessions.listUnfinished, [])

        // The lost turn is not run again. Everything else is, in order.
        const dispatched = []
        for (const id of [waiting, waiting, cutOff]) {
          dispatched.push(Option.getOrThrow(yield* log.dispatchNext(id)).messageId)
          yield* log.append(id, { sessionUpdate: "state_update", state: "idle" })
        }
        assert.deepStrictEqual(dispatched, [prompts[0], prompts[1], prompts[3]])
        assert.deepStrictEqual(yield* sessions.listWithUndispatched, [])
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )
})
