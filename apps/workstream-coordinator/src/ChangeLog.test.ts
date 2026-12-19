import { assert, layer } from "@effect/vitest"
import {
  ChangeEnvelope,
  EntryId,
  maxListLength,
  maxTextLength,
  SessionId,
  type Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { ChangeLog, envelopeBytes, maxChangeBytes, maxPageBytes } from "./ChangeLog.ts"
import { dialects } from "./test/Dialects.ts"
import { storesOn } from "./test/TestStores.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

const utf8 = new TextEncoder()
const bytesOf = (value: unknown) => utf8.encode(JSON.stringify(value)).length

// What JSON writes as six bytes, for each character.
const worst = (length: number) => "\u0001".repeat(length)
// A kind this version does not know is kept as written, so it may be as long
// as the protocol allows; a forge item's repository is only ever ASCII.
const links = Array.from({ length: maxListLength }, () => ({
  kind: worst(100),
  target: worst(2048),
  label: worst(200)
}))
const ids = Array.from({ length: maxListLength }, (_, i) =>
  EntryId.make(`01a27717-87aa-7000-8000-${String(i).padStart(12, "0")}`)
)
const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const largestWorkstream: Workstream = {
  id: workstreamId,
  title: worst(200),
  brief: worst(maxTextLength),
  stage: "active",
  links,
  createdAt: Number.MAX_SAFE_INTEGER,
  updatedAt: Number.MAX_SAFE_INTEGER
}

let keys = 0
const key = () => ({ scope: { client: true }, key: `log-${++keys}` }) as const

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true, timeout: 30_000 })(name, (it) => {
    it.effect(
      "ends a page before its UTF-8 bytes pass the limit, and reads it with its head",
      () =>
        Effect.gen(function* () {
          const log = yield* ChangeLog
          const store = yield* WorkstreamStore
          assert.deepStrictEqual(yield* log.readPage({ limit: 10 }), {
            changes: [],
            headCursor: 0
          })
          // Three bytes a character: a page that counted characters would be
          // three times too long.
          const brief = "中".repeat(30_000)
          for (let i = 0; i < 100; i++) {
            yield* store.createWorkstream(key(), { title: "Big", brief })
          }
          const page = yield* log.readPage({ afterCursor: 1, limit: 100 })
          assert.strictEqual(page.headCursor, 100)
          const encoded = yield* Schema.encodeEffect(Schema.Array(ChangeEnvelope))(page.changes)
          const total = encoded.reduce((sum, envelope) => sum + bytesOf(envelope), 0)
          assert.isAtMost(total + page.changes.length * envelopeBytes, maxPageBytes)
          assert.isAbove(page.changes.length, 80)
          assert.isBelow(page.changes.length, 99)
          assert.deepStrictEqual(
            page.changes.map(({ cursor }) => cursor),
            Array.from({ length: page.changes.length }, (_, i) => i + 2)
          )
        }),
      60_000
    )

    it.effect("keeps the largest entry and workstream the protocol allows under the limit", () =>
      Effect.gen(function* () {
        const store = yield* WorkstreamStore
        const changes = [
          { type: "workstream", workstream: largestWorkstream },
          {
            type: "entry",
            entry: {
              id: ids[0]!,
              workstreamId,
              author: { type: "agent", name: worst(200) },
              session: {
                id: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
                turn: Number.MAX_SAFE_INTEGER
              },
              createdAt: Number.MAX_SAFE_INTEGER,
              body: {
                type: "decision",
                choice: worst(maxTextLength),
                optionsRejected: worst(maxTextLength),
                rationale: worst(maxTextLength),
                authority: "externally-informed",
                sourceTrust: worst(200),
                needsReview: true,
                supersedes: ids,
                links
              }
            }
          }
        ] as const
        for (const change of changes) {
          const encoded = yield* Schema.encodeEffect(ChangeEnvelope)({
            cursor: Number.MAX_SAFE_INTEGER,
            timestamp: Number.MAX_SAFE_INTEGER,
            change
          })
          assert.isBelow(bytesOf(encoded), maxChangeBytes)
        }
        // And the store takes it.
        const written = yield* store.createWorkstream(key(), {
          title: largestWorkstream.title,
          brief: largestWorkstream.brief,
          links
        })
        assert.strictEqual(written.workstream.brief.length, maxTextLength)
        assert.strictEqual((yield* store.listWorkstreams)[0]?.links.length, maxListLength)
      })
    )
  })
}
