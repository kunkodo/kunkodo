import { assert, layer } from "@effect/vitest"
import {
  ChangeEnvelope,
  type Entry,
  EntryId,
  maxEvidenceCommits,
  maxEvidenceDiffLength,
  maxEvidenceFileHunks,
  maxEvidenceFiles,
  maxEvidenceHunks,
  maxEvidencePathLength,
  maxEvidenceSubjectLength,
  maxEvidenceTests,
  maxListLength,
  maxTestCommandLength,
  maxTextLength,
  maxToolCallIdLength,
  maxWorkflowDefinitionLength,
  ProjectId,
  SessionId,
  ToolCallId,
  WorkflowId,
  type Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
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

const session = {
  id: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
  turn: Number.MAX_SAFE_INTEGER
}
const managerEntry = (body: Entry["body"]): Entry => ({
  id: ids[0]!,
  workstreamId,
  author: { type: "agent", name: worst(200) },
  session,
  createdAt: Number.MAX_SAFE_INTEGER,
  body
})
const most = Number.MAX_SAFE_INTEGER
const hunk = { oldStart: most, oldLines: most, newStart: most, newLines: most }
const withHunks = maxEvidenceHunks / maxEvidenceFileHunks

// The largest evidence: every list full, every text the longest it may be.
const largestEvidence = managerEntry({
  type: "evidence",
  turn: session,
  decisions: ids,
  lateDecisions: ids.map((id) => EntryId.make(id.replace(/^01a27717/, "01a27718"))),
  project: ProjectId.make("01a27717-87aa-7c2e-9d1a-2b3c4d5e6f70"),
  commits: Array.from({ length: maxEvidenceCommits }, () => ({
    sha: "f".repeat(64),
    subject: worst(maxEvidenceSubjectLength)
  })),
  files: Array.from({ length: maxEvidenceFiles }, (_, n) => ({
    path: worst(maxEvidencePathLength),
    previousPath: worst(maxEvidencePathLength),
    status: "type_changed",
    added: most,
    removed: most,
    binary: true,
    hunks: n < withHunks ? Array.from({ length: maxEvidenceFileHunks }, () => hunk) : []
  })),
  diff: worst(maxEvidenceDiffLength),
  cut: true,
  tests: Array.from({ length: maxEvidenceTests }, () => ({
    command: worst(maxTestCommandLength),
    result: "unknown",
    toolCallId: ToolCallId.make(worst(maxToolCallIdLength))
  })),
  span: { fromCursor: most, toCursor: most }
})

const largestPointer = managerEntry({
  type: "pointer",
  turn: session,
  action: "pull_request_opened",
  link: { kind: worst(100), target: worst(2048), label: worst(200) },
  toolCallId: ToolCallId.make(worst(maxToolCallIdLength))
})

const verdict = (decisionId: EntryId) => ({ decisionId, reason: worst(500) })
const largestCheck = managerEntry({
  type: "check",
  checkedTurn: session,
  results: ids.map((id) => ({ ...verdict(id), result: "unsupported" })),
  stale: ids.map((id) => ({ ...verdict(id), verdict: "upended" })),
  undeclared: worst(maxTextLength)
})

// A definition is bounded by its length as JSON, where each character takes
// at most three bytes.
const workflowId = WorkflowId.make("01a27717-87aa-7000-8000-000000000001")
const largestWorkflow = {
  type: "workflow_version",
  workflow: {
    id: workflowId,
    name: worst(100),
    latestVersion: most,
    createdAt: most,
    updatedAt: most
  },
  version: {
    workflowId,
    version: most,
    author: { type: "agent", name: worst(200) },
    session: { ...session, unvouchedEvent: true },
    createdAt: most,
    body: {
      type: "data",
      definition: {
        name: "中".repeat(maxWorkflowDefinitionLength),
        trigger: { type: "manual" },
        steps: []
      }
    }
  }
} as const

let keys = 0
const key = () => ({ scope: { client: true }, machine: null, key: `log-${++keys}` }) as const

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true })(name, (it) => {
    it.effect("gives writes made at once a cursor each, with no gap, and a key one write", () =>
      Effect.gen(function* () {
        const log = yield* ChangeLog
        const store = yield* WorkstreamStore
        // Each key twice.
        const written = yield* Effect.forEach(
          Array.from({ length: 40 }, (_, i) => `at-once-${i % 20}`),
          (once) =>
            store.createWorkstream(
              { scope: { client: true }, machine: null, key: once },
              { title: once }
            ),
          { concurrency: "unbounded" }
        )
        const { changes, headCursor } = yield* log.readPage({ limit: 100 })
        const cursors = Array.from({ length: 20 }, (_, i) => i + 1)
        assert.strictEqual(headCursor, 20)
        assert.deepStrictEqual(
          changes.map(({ cursor }) => cursor),
          cursors
        )
        assert.sameMembers([...new Set(written.map(({ cursor }) => cursor))], cursors)
        assert.deepStrictEqual(written.slice(20), written.slice(0, 20))
      })
    )

    it.effect("goes on past a cursor of 32 bits", () =>
      Effect.gen(function* () {
        const log = yield* ChangeLog
        const store = yield* WorkstreamStore
        const sql = yield* SqlClient.SqlClient
        const last = 2 ** 31 - 1
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${last}, 1, '{"type":"later"}')`
        const { cursor } = yield* store.createWorkstream(key(), { title: "Next" })
        assert.strictEqual(cursor, last + 1)
        const page = yield* log.readPage({ afterCursor: last, limit: 10 })
        assert.strictEqual(page.headCursor, last + 1)
        assert.deepStrictEqual(
          page.changes.map((change) => change.cursor),
          [last + 1]
        )
      })
    )

    it.effect(
      "ends a page before its UTF-8 bytes pass the limit, and reads it with its head",
      () =>
        Effect.gen(function* () {
          const log = yield* ChangeLog
          const store = yield* WorkstreamStore
          assert.deepStrictEqual(yield* log.readPage({ limit: 10 }), {
            changeLogId: log.id,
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

    it.effect("keeps the largest entries and workstream the protocol allows under the limit", () =>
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
          },
          { type: "entry", entry: largestEvidence },
          { type: "entry", entry: largestPointer },
          { type: "entry", entry: largestCheck },
          largestWorkflow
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
