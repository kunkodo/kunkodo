import { assert, layer } from "@effect/vitest"
import type { ChangeEnvelope } from "@kunkodo/protocol"
import { Effect, Fiber, References, Stream } from "effect"
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog, maxPageLength } from "./ChangeLog.ts"
import { dialects } from "./test/Dialects.ts"
import { storesOn } from "./test/TestStores.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

let keys = 0
const create = (count: number) =>
  Effect.gen(function* () {
    const store = yield* WorkstreamStore
    for (let i = 0; i < count; i++) {
      yield* store.createWorkstream(
        { scope: { client: true }, key: `feed-${++keys}` },
        {
          title: `W${i}`
        }
      )
    }
  })

const cursors = (envelopes: Iterable<ChangeEnvelope>) => [...envelopes].map(({ cursor }) => cursor)
const from = (after: number, to: number) =>
  Array.from({ length: to - after }, (_, i) => after + 1 + i)

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true, timeout: 30_000 })(name, (it) => {
    it.effect(
      "replays and goes on live, with no gap and no duplicate, for every subscriber",
      () =>
        Effect.gen(function* () {
          const feed = yield* ChangeFeed
          yield* create(120)
          // They join one after another while the log is being written to, at
          // cursors before, at and after its end as it is then.
          const total = 240
          const starts = [0, 99, 119, 120, 121, 239]
          const read = yield* Effect.all(
            [
              Effect.as(create(total - 120), []),
              ...starts.map((after, i) =>
                Effect.forEach(Array.from({ length: i * 40 }), () => Effect.yieldNow).pipe(
                  Effect.andThen(
                    feed.subscribe(after).pipe(Stream.take(total - after), Stream.runCollect)
                  ),
                  Effect.map(cursors)
                )
              )
            ],
            { concurrency: "unbounded" }
          ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1))
          assert.deepStrictEqual(
            read.slice(1),
            starts.map((after) => from(after, total))
          )
        }),
      60_000
    )

    it.effect("waits at the end of the log until it grows, and resumes from a cursor", () =>
      Effect.gen(function* () {
        const feed = yield* ChangeFeed
        yield* create(2)
        const fiber = yield* feed
          .subscribe(1)
          .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild)
        yield* create(2)
        assert.deepStrictEqual(cursors(yield* Fiber.join(fiber)), [2, 3, 4])
        const resumed = yield* feed.subscribe(3).pipe(Stream.take(1), Stream.runCollect)
        assert.deepStrictEqual(cursors(resumed), [4])
      })
    )

    it.effect(
      "reads a page with its head, and ends a page before it grows too long",
      () =>
        Effect.gen(function* () {
          const log = yield* ChangeLog
          const store = yield* WorkstreamStore
          const empty = yield* log.readPage({ limit: 10 })
          assert.deepStrictEqual(empty, { changes: [], headCursor: 0 })
          const big = "x".repeat(90_000)
          for (let i = 0; i < 100; i++) {
            yield* store.createWorkstream(
              { scope: { client: true }, key: `big-${++keys}` },
              {
                title: "Big",
                brief: big
              }
            )
          }
          const page = yield* log.readPage({ afterCursor: 1, limit: 100 })
          assert.strictEqual(page.headCursor, 100)
          const length = Math.floor(maxPageLength / (big.length + 200))
          assert.isAbove(page.changes.length, length - 2)
          assert.isBelow(page.changes.length, 99)
          assert.deepStrictEqual(cursors(page.changes), from(1, 1 + page.changes.length))
        }),
      60_000
    )
  })
}
