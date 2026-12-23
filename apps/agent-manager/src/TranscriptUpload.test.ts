import { NodeServices } from "@effect/platform-node"
import { Transcript } from "@kunkodo/client"
import { assert, it } from "@effect/vitest"
import {
  ChangeLogId,
  PermissionRequestId,
  StoreError,
  type TranscriptAttachment,
  UserMessageId,
  maxTranscriptUpdateBytes,
  SessionId,
  type SessionUpdate,
  ToolCallId,
  type UploadTranscriptInput
} from "@kunkodo/protocol"
import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { TestClock } from "effect/testing"
import { StoredUpdate } from "./SessionLog.ts"
import { prepareTranscriptUpdate, TranscriptUploadLive } from "./TranscriptUpload.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { seedProject, seedPrompt, seedSession, storesAt, tempDataDir } from "./test/TestStores.ts"

const utf8 = new TextEncoder()
const length = (text: string) => utf8.encode(text).byteLength
const toolCallId = ToolCallId.make("tool")
const output = '🧪 "a"\\\n'.repeat(maxTranscriptUpdateBytes / 2)

for (const [agent, update] of [
  [
    "Claude",
    { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: output }
  ],
  [
    "Codex",
    {
      sessionUpdate: "tool_call_content_chunk",
      toolCallId,
      content: { type: "content", content: { type: "text", text: output } }
    }
  ]
] as const satisfies ReadonlyArray<readonly [string, SessionUpdate]>) {
  it.effect(`cuts ${agent}'s oversized output in place and keeps its cursor and shape`, () =>
    Effect.gen(function* () {
      const clipped = yield* prepareTranscriptUpdate({ cursor: 3, timestamp: 42, update })
      const decoded = yield* Schema.decodeEffect(StoredUpdate)(clipped.updateJson)
      assert.strictEqual(clipped.cursor, 3)
      assert.strictEqual(clipped.timestamp, 42)
      assert.isAtMost(length(clipped.updateJson), maxTranscriptUpdateBytes)
      assert.strictEqual(decoded.sessionUpdate, update.sessionUpdate)
      assert.propertyVal(decoded, "toolCallId", toolCallId)
      const retained =
        decoded.sessionUpdate === "tool_call_update" && typeof decoded.rawOutput === "string"
          ? decoded.rawOutput
          : decoded.sessionUpdate === "tool_call_content_chunk" &&
              decoded.content.type === "content" &&
              decoded.content.content.type === "text"
            ? decoded.content.content.text
            : ""
      const marker = `\n[Transcript update cut: ${clipped.cut} JSON bytes omitted]`
      assert.isTrue(retained.endsWith(marker))
      const prefix = retained.slice(0, -marker.length)
      assert.isTrue(output.startsWith(prefix))
      assert.notMatch(prefix, /[\uD800-\uDBFF]$/)
      assert.strictEqual(
        clipped.cut,
        length(JSON.stringify(output)) - length(JSON.stringify(prefix))
      )
    })
  )
}

it.effect("keeps normal updates whole and previews an oversized unfamiliar shape", () =>
  Effect.gen(function* () {
    const stamp = { cursor: 1, timestamp: 2 }
    const small = { sessionUpdate: "state_update", state: "idle" } as const
    assert.deepStrictEqual(yield* prepareTranscriptUpdate({ ...stamp, update: small }), {
      ...stamp,
      updateJson: JSON.stringify(small),
      cut: null
    })
    const update = { sessionUpdate: "unknown", raw: { sessionUpdate: "future", output } } as const
    const clipped = yield* prepareTranscriptUpdate({ ...stamp, update })
    const preview = yield* Schema.decodeEffect(StoredUpdate)(clipped.updateJson)
    assert.strictEqual(preview.sessionUpdate, "notice")
    assert.isAtMost(length(clipped.updateJson), maxTranscriptUpdateBytes)
    if (preview.sessionUpdate !== "notice") return yield* Effect.die("No preview")
    const marker = `\n[Transcript update cut: ${clipped.cut} JSON bytes omitted]`
    assert.isTrue(preview.description?.endsWith(marker))
    const prefix = preview.description!.slice(0, -marker.length)
    const original = yield* Schema.encodeEffect(StoredUpdate)(update)
    assert.isTrue(original.startsWith(prefix))
    assert.strictEqual(clipped.cut, length(original) - length(prefix))
  })
)

it.effect("reconciles after an outage mid-upload, a new log, and a restore of that log", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const { attached, privateId } = yield* Effect.gen(function* () {
      const project = yield* seedProject()
      const own = (yield* seedSession(project.id)).id
      const alone = (yield* seedSession(project.id)).id
      yield* seedPrompt(own, "Before attaching")
      yield* seedPrompt(alone, "Private")
      return { attached: own, privateId: alone }
    }).pipe(Effect.provide(storesAt(dataDir)))
    const uploads = yield* Queue.unbounded<UploadTranscriptInput>()
    const discovered = yield* Queue.unbounded<void>()
    const one = ChangeLogId.make("01960000-1111-7111-8111-111111111112")
    const two = ChangeLogId.make("01960000-1111-7111-8111-111111111113")
    let changeLogId = one
    let headCursor = 0
    let loseReply = true
    let feed = yield* Queue.unbounded<TranscriptAttachment, StoreError>()
    const manager = fakeCoordinator(undefined, {
      Health: () =>
        Effect.sync(() => ({ status: "ok", version: "fake", changeLogId, headCursor: 0 })),
      ListTranscriptSessions: () =>
        Effect.gen(function* () {
          yield* Queue.offer(discovered, undefined)
          return { sessions: [{ sessionId: attached, headCursor }], changeLogId }
        }),
      TranscriptAttachments: () => Stream.fromQueue(feed),
      UploadTranscript: (input) =>
        Effect.gen(function* () {
          const cursor = input.updates.at(-1)!.cursor
          headCursor = Math.max(headCursor, cursor)
          yield* Queue.offer(uploads, input)
          if (loseReply) {
            loseReply = false
            return yield* Effect.never
          }
          return { cursor }
        })
    })
    const worker = TranscriptUploadLive.pipe(
      Layer.provide(manager),
      Layer.provideMerge(storesAt(dataDir))
    )
    const failConnection = Effect.gen(function* () {
      const broken = feed
      feed = yield* Queue.unbounded<TranscriptAttachment, StoreError>()
      yield* Queue.fail(broken, new StoreError({ message: "Coordinator stopped" }))
    })
    const inWorker = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const checkpoints = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ logId: ChangeLogId, cursor: Schema.Natural }),
        execute: () =>
          sql`SELECT log_id AS logId, cursor FROM coordinator_transcripts ORDER BY log_id`
      })
      const acknowledged = Effect.fnUntraced(function* (logId: ChangeLogId, cursor: number) {
        while (
          !(yield* checkpoints(undefined)).some(
            (row) => row.logId === logId && row.cursor === cursor
          )
        )
          yield* Effect.yieldNow
      })
      const first = yield* Queue.take(uploads)
      assert.strictEqual(first.sessionId, attached)
      assert.notStrictEqual(first.sessionId, privateId)
      assert.deepStrictEqual(
        first.updates.map(({ cursor }) => cursor),
        [1]
      )
      yield* Queue.take(discovered)

      // The first upload landed but lost its reply. The Coordinator's head is
      // enough to continue when the same connection's feed fails mid-pass.
      yield* failConnection
      yield* TestClock.adjust("1 second")
      yield* Queue.take(discovered)
      yield* seedPrompt(attached, "After reconnecting")
      assert.deepStrictEqual(
        (yield* Queue.take(uploads)).updates.map(({ cursor }) => cursor),
        [2]
      )

      yield* acknowledged(one, 2)

      // On a new log, resume from the imported row even with no local receipt.
      changeLogId = two
      headCursor = 1
      yield* failConnection
      yield* TestClock.adjust("2 seconds")
      yield* Queue.take(discovered)
      assert.deepStrictEqual(
        (yield* Queue.take(uploads)).updates.map(({ cursor }) => cursor),
        [2]
      )

      yield* acknowledged(two, 2)

      // A restore retains the identity but can lose both transcript rows.
      headCursor = 0
      yield* failConnection
      yield* TestClock.adjust("4 seconds")
      yield* Queue.take(discovered)
      assert.deepStrictEqual(
        (yield* Queue.take(uploads)).updates.map(({ cursor }) => cursor),
        [1, 2]
      )
      yield* acknowledged(two, 2)
      assert.deepStrictEqual(yield* checkpoints(undefined), [
        { logId: one, cursor: 2 },
        { logId: two, cursor: 2 }
      ])
    })
    yield* inWorker.pipe(Effect.provide(worker))
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("keeps the identities of a pasted prompt and an oversized permission request", () =>
  Effect.gen(function* () {
    const sessionId = SessionId.make("01960000-1111-7111-8111-111111111112")
    const messageId = UserMessageId.make("01960000-1111-7111-8111-111111111113")
    const id = PermissionRequestId.make("01960000-1111-7111-8111-111111111114")
    const shapes: readonly SessionUpdate[] = [
      { sessionUpdate: "user_message", messageId, content: [{ type: "text", text: output }] },
      {
        sessionUpdate: "permission_request",
        request: {
          sessionId,
          id,
          title: "Write to file",
          subject: {
            type: "tool_call",
            toolCall: { toolCallId, kind: "edit", rawInput: { file: output } }
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }]
        }
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        name: "Write",
        status: "completed",
        rawInput: Object.fromEntries(
          Array.from({ length: 10_000 }, (_, index) => [`name-${index}`, index])
        ),
        rawOutput: { ok: true }
      }
    ]
    for (const update of shapes) {
      const cut = yield* prepareTranscriptUpdate({ cursor: 1, timestamp: 1, update })
      assert.isAtMost(length(cut.updateJson), maxTranscriptUpdateBytes)
      const retained = yield* Schema.decodeEffect(StoredUpdate)(cut.updateJson)
      assert.strictEqual(retained.sessionUpdate, update.sessionUpdate)
      if (retained.sessionUpdate === "user_message")
        assert.strictEqual(retained.messageId, messageId)
      if (retained.sessionUpdate === "permission_request") {
        assert.strictEqual(retained.request.id, id)
        assert.deepInclude(retained.request.subject, { type: "tool_call" })
      }
      if (retained.sessionUpdate === "tool_call_update") {
        assert.strictEqual(retained.toolCallId, toolCallId)
        assert.strictEqual(retained.status, "completed")
      }
    }
  })
)

const toolState = (log: Transcript) =>
  log
    .entries()
    .flatMap((entry) =>
      entry.type === "tool_call"
        ? [{ name: entry.name, kind: entry.kind, status: entry.status }]
        : []
    )

for (const [agent, updates] of [
  [
    "Codex",
    [
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        name: "shell",
        kind: "execute",
        status: "in_progress"
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: output } }],
        rawOutput: { exitCode: 0 }
      }
    ]
  ],
  [
    "Claude",
    [
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        name: "Write",
        kind: "edit",
        rawInput: { file_path: "/src/file.ts", content: output }
      },
      { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: "Written" }
    ]
  ]
] as const satisfies ReadonlyArray<readonly [string, readonly SessionUpdate[]]>) {
  it.effect(`keeps ${agent}'s tool identity and terminal state in the folded cut log`, () =>
    Effect.gen(function* () {
      const original = new Transcript()
      const uploaded = new Transcript()
      for (const [index, update] of updates.entries()) {
        const envelope = { cursor: index + 1, timestamp: 1, update }
        original.apply(envelope)
        const { updateJson } = yield* prepareTranscriptUpdate(envelope)
        assert.isAtMost(length(updateJson), maxTranscriptUpdateBytes)
        uploaded.apply({
          ...envelope,
          update: yield* Schema.decodeEffect(StoredUpdate)(updateJson)
        })
      }
      assert.deepStrictEqual(toolState(uploaded), toolState(original))
    })
  )
}

it.effect("does no more remote discovery while an acknowledged transcript is idle", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const sessionId = yield* Effect.gen(function* () {
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* seedPrompt(id, "Already uploaded")
      return id
    }).pipe(Effect.provide(storesAt(dataDir)))
    const changeLogId = ChangeLogId.make("01960000-1111-7111-8111-111111111112")
    const uploaded = yield* Queue.unbounded<void>()
    let discovered = 0
    const manager = fakeCoordinator(undefined, {
      Health: () => Effect.succeed({ status: "ok", version: "fake", changeLogId, headCursor: 0 }),
      ListTranscriptSessions: () =>
        Effect.sync(() => {
          discovered++
          return { changeLogId, sessions: [{ sessionId, headCursor: 1 }] }
        }),
      UploadTranscript: () => Effect.as(Queue.offer(uploaded, undefined), { cursor: 1 })
    })
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("2 seconds")
      const before = discovered
      assert.isAbove(before, 0)
      yield* TestClock.adjust("20 seconds")
      assert.strictEqual(discovered, before)
      assert.strictEqual(yield* Queue.size(uploaded), 0)
    }).pipe(
      Effect.provide(
        TranscriptUploadLive.pipe(Layer.provide(manager), Layer.provideMerge(storesAt(dataDir)))
      )
    )
  }).pipe(Effect.provide(NodeServices.layer))
)
