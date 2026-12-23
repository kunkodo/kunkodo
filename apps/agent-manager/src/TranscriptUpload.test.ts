import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  ChangeLogId,
  maxTranscriptUpdateBytes,
  type SessionUpdate,
  ToolCallId,
  type UploadTranscriptInput
} from "@kunkodo/protocol"
import { Effect, Layer, Queue, Schema } from "effect"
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

it.effect("replays a lost acknowledgement after restart and resumes a restored transcript", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const stores = storesAt(dataDir)
    const { attached: attachedId, privateId: unattachedId } = yield* Effect.gen(function* () {
      const project = yield* seedProject()
      const attached = (yield* seedSession(project.id)).id
      const privateId = (yield* seedSession(project.id)).id
      yield* seedPrompt(attached, "Before attaching")
      yield* seedPrompt(privateId, "Private")
      return { attached, privateId }
    }).pipe(Effect.provide(stores))
    const uploads = yield* Queue.unbounded<UploadTranscriptInput>()
    const discovered = yield* Queue.unbounded<void>()
    const changeLogId = ChangeLogId.make("01960000-1111-7111-8111-111111111112")
    let headCursor = 0
    let loseReply = true
    const manager = fakeCoordinator(undefined, {
      Health: () => Effect.succeed({ status: "ok", version: "fake", changeLogId }),
      ListTranscriptSessions: () =>
        Effect.gen(function* () {
          yield* Queue.offer(discovered, undefined)
          return { sessions: [{ sessionId: attachedId, headCursor }], changeLogId }
        }),
      UploadTranscript: (input) =>
        Effect.gen(function* () {
          const last = input.updates.at(-1)!.cursor
          headCursor = Math.max(headCursor, last)
          yield* Queue.offer(uploads, input)
          if (loseReply) {
            loseReply = false
            return yield* Effect.never
          }
          return { cursor: last }
        })
    })
    const worker = () =>
      TranscriptUploadLive.pipe(Layer.provide(manager), Layer.provideMerge(storesAt(dataDir)))
    const first = yield* Queue.take(uploads).pipe(Effect.provide(worker()))
    assert.strictEqual(first.sessionId, attachedId)
    assert.deepStrictEqual(
      first.updates.map(({ cursor }) => cursor),
      [1]
    )
    assert.notStrictEqual(first.sessionId, unattachedId)
    yield* Queue.takeAll(discovered)

    yield* Effect.gen(function* () {
      const retry = yield* Queue.take(uploads)
      assert.deepStrictEqual(retry, first)
      // The next scan follows the successful acknowledgement's local write.
      yield* Queue.take(discovered)
      yield* Queue.take(discovered)
      yield* seedPrompt(attachedId, "After acknowledging")
      yield* TestClock.adjust("2 seconds")
      assert.deepStrictEqual(
        (yield* Queue.take(uploads)).updates.map(({ cursor }) => cursor),
        [2]
      )
      yield* Queue.takeAll(discovered)

      headCursor = 0
      yield* TestClock.adjust("2 seconds")
      assert.deepStrictEqual(
        (yield* Queue.take(uploads)).updates.map(({ cursor }) => cursor),
        [1, 2]
      )
    }).pipe(Effect.provide(worker()))
  }).pipe(Effect.provide(NodeServices.layer))
)
