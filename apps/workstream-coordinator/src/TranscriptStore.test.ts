import { assert, layer } from "@effect/vitest"
import { maxTranscriptBatch, StoreError, type UploadTranscriptUpdate } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Option, Stream } from "effect"
import { dialects } from "./test/Dialects.ts"
import { enrolledMachine, managed, newSessionId, storesOn } from "./test/TestStores.ts"
import { TranscriptStore } from "./TranscriptStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

const member = (key: string) => ({ key, scope: { client: true }, machine: null }) as const

const setup = Effect.gen(function* () {
  const workstreams = yield* WorkstreamStore
  const laptop = yield* enrolledMachine("Laptop")
  const desktop = yield* enrolledMachine("Desktop")
  const sessionId = newSessionId()
  const { workstream } = yield* workstreams.createWorkstream(member("create"), { title: "Shared" })
  yield* workstreams.attachStartedSession(managed("start", laptop), sessionId, workstream.id)
  const transcripts = yield* TranscriptStore
  return { workstreams, laptop, desktop, sessionId, transcripts }
})

const row = (cursor: number, title = `Update ${cursor}`): UploadTranscriptUpdate => ({
  cursor,
  timestamp: 100 + cursor,
  updateJson: JSON.stringify({ sessionUpdate: "notice", severity: "info", title }),
  cut: cursor === 2 ? 23 : null
})

for (const [name, sql] of dialects) {
  layer(storesOn(sql), { buildPerTest: true })(name, (it) => {
    it.effect("checks ownership, membership and attachment before recording updates", () =>
      Effect.gen(function* () {
        const { workstreams, laptop, desktop, sessionId, transcripts } = yield* setup
        const updates = [row(1)] as const
        const refused = yield* transcripts
          .upload(desktop, Effect.void, { sessionId, updates })
          .pipe(Effect.flip)
        assert.strictEqual(refused._tag, "SessionNotOnMachine")
        const unknown = newSessionId()
        const readUnknown = yield* transcripts
          .read({ sessionId: unknown, limit: 1 })
          .pipe(Effect.flip)
        assert.strictEqual(readUnknown._tag, "SessionNotFound")
        const refusedUnknown = yield* transcripts
          .upload(laptop, Effect.void, { sessionId: unknown, updates })
          .pipe(Effect.flip)
        assert.strictEqual(refusedUnknown._tag, "SessionNotOnMachine")
        const revoked = yield* transcripts
          .upload(laptop, Effect.fail(new StoreError({ message: "Revoked" })), {
            sessionId,
            updates
          })
          .pipe(Effect.flip)
        assert.strictEqual(revoked._tag, "StoreError")
        assert.deepStrictEqual(yield* transcripts.list(desktop), [])
        assert.deepStrictEqual(yield* transcripts.attachment(desktop, sessionId), Option.none())
        assert.deepStrictEqual(yield* transcripts.list(laptop), [{ sessionId, headCursor: 0 }])
        assert.deepStrictEqual(yield* transcripts.list(laptop, sessionId), [])
        yield* workstreams.detachSession(member("detach"), sessionId)
        const detached = yield* transcripts
          .upload(laptop, Effect.void, { sessionId, updates })
          .pipe(Effect.flip)
        assert.strictEqual(detached._tag, "SessionNotAttached")
        assert.deepStrictEqual(yield* transcripts.list(laptop), [])
        assert.deepStrictEqual(
          yield* transcripts.attachment(laptop, sessionId),
          Option.some({ sessionId, headCursor: null })
        )
      })
    )

    it.effect("appends atomically in cursor order, retaining the first record of a cursor", () =>
      Effect.gen(function* () {
        const { laptop, sessionId, transcripts } = yield* setup
        const upload = (first: UploadTranscriptUpdate, ...rest: UploadTranscriptUpdate[]) =>
          transcripts.upload(laptop, Effect.void, { sessionId, updates: [first, ...rest] })
        const skipped = yield* upload(row(2)).pipe(Effect.flip)
        assert.deepInclude(skipped, { _tag: "InvalidTranscriptBatch", reason: "cursor_gap" })
        const broken = yield* upload(row(1), row(3)).pipe(Effect.flip)
        assert.deepInclude(broken, { _tag: "InvalidTranscriptBatch", reason: "cursor_gap" })
        const malformed = yield* upload(row(1), { ...row(2), updateJson: "{}" }).pipe(Effect.flip)
        assert.deepInclude(malformed, { _tag: "InvalidTranscriptBatch", reason: "invalid_update" })
        assert.deepStrictEqual(yield* transcripts.read({ sessionId, limit: 1 }), {
          headCursor: 0,
          updates: []
        })
        assert.deepStrictEqual(yield* upload(row(1)), { cursor: 1 })
        assert.deepStrictEqual(yield* upload(row(1, "Different"), row(2)), { cursor: 2 })
        const rest = Array.from({ length: maxTranscriptBatch }, (_, i) => row(i + 3))
        yield* upload(rest[0]!, ...rest.slice(1))
        assert.deepStrictEqual(yield* transcripts.read({ sessionId, limit: 0 }), {
          updates: [],
          headCursor: maxTranscriptBatch + 2
        })
        const first = yield* transcripts.read({ sessionId, limit: 1000 })
        assert.lengthOf(first.updates, maxTranscriptBatch)
        assert.strictEqual(first.headCursor, maxTranscriptBatch + 2)
        assert.deepInclude(first.updates[0]!.update, { title: "Update 1" })
        assert.strictEqual(first.updates[1]!.cut, 23)
        const last = yield* transcripts.read({
          sessionId,
          afterCursor: maxTranscriptBatch,
          limit: 1000
        })
        assert.deepStrictEqual(
          last.updates.map(({ cursor }) => cursor),
          [maxTranscriptBatch + 1, maxTranscriptBatch + 2]
        )
      })
    )

    it.effect("follows commits after replay and keeps history across a move and detach", () =>
      Effect.gen(function* () {
        const { workstreams, laptop, sessionId, transcripts } = yield* setup
        const upload = (cursor: number) =>
          transcripts.upload(laptop, Effect.void, { sessionId, updates: [row(cursor)] })
        yield* upload(1)
        const replayed = yield* Deferred.make<void>()
        const follow = yield* transcripts.follow(sessionId).pipe(
          Stream.tap(({ cursor }) =>
            cursor === 1 ? Deferred.succeed(replayed, undefined) : Effect.void
          ),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild
        )
        yield* Deferred.await(replayed)
        const { workstream: other } = yield* workstreams.createWorkstream(member("other"), {
          title: "Other"
        })
        yield* workstreams.attachSession(member("move"), sessionId, other.id)
        yield* upload(2)
        assert.deepStrictEqual(
          (yield* Fiber.join(follow)).map(({ cursor }) => cursor),
          [1, 2]
        )
        yield* workstreams.detachSession(member("detach"), sessionId)
        assert.deepStrictEqual(
          (yield* transcripts.read({ sessionId, limit: 2 })).updates.map(({ cursor }) => cursor),
          [1, 2]
        )
      })
    )
  })
}
