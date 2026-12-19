import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  AgentEntryInput,
  ChangeEnvelope,
  CoordinatorIdempotencyKey,
  Entry,
  EntryId,
  PersonEntryInput,
  SessionId,
  Workstream,
  WorkstreamId
} from "./index.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const entryId = EntryId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const otherId = EntryId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const sessionId = SessionId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0b")

const workstream: Workstream = {
  id: workstreamId,
  title: "Workstream Coordinator core",
  brief: "Build the *core*.",
  stage: "active",
  links: [{ target: "docs/ideas/kunkodo.md", label: "design" }, { target: "https://x.test" }],
  createdAt: 1,
  updatedAt: 2
}

const decision = {
  type: "decision",
  choice: "Use SQLite.",
  optionsRejected: "- PGlite: pre-1.0.",
  rationale: "It is everywhere.",
  authority: "own-call",
  needsReview: true,
  supersedes: [otherId],
  links: []
} as const

const entry: Entry = {
  id: entryId,
  workstreamId,
  author: { type: "agent", name: "claude" },
  session: { id: sessionId, turn: 3 },
  createdAt: 5,
  body: decision
}

describe("Workstream schemas", () => {
  it.effect("round-trip workstreams, every kind of entry, and changes", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(Workstream, workstream)
      yield* assertRoundTrip(Entry, entry)
      for (const body of [
        { type: "note", text: "Remember this." },
        { type: "report", text: "Done." },
        {
          type: "review",
          verdict: "approve",
          targets: [otherId],
          text: ""
        },
        { ...decision, authority: "externally-informed", sourceTrust: "vendor docs" }
      ] as const) {
        yield* assertRoundTrip(Entry, {
          ...entry,
          author: { type: "person", name: "James" },
          recordedBy: { type: "agent", name: "codex" },
          body
        })
      }
      const changes: ReadonlyArray<ChangeEnvelope> = [
        { cursor: 1, timestamp: 1, change: { type: "workstream", workstream } },
        { cursor: 2, timestamp: 1, change: { type: "entry", entry } },
        {
          cursor: 3,
          timestamp: 1,
          change: {
            type: "session_attached",
            attachment: { sessionId, workstreamId, attachedAt: 1 },
            movedFrom: workstreamId
          }
        },
        { cursor: 4, timestamp: 1, change: { type: "session_detached", sessionId, workstreamId } }
      ]
      for (const change of changes) yield* assertRoundTrip(ChangeEnvelope, change)
    })
  )

  // agent-manager-core 0011: a newer Coordinator never breaks an older client.
  it.effect("keeps kinds, stages, authorities and verdicts from a later version", () =>
    Effect.gen(function* () {
      const later = { type: "finding", detail: { line: 3 } }
      const read = yield* Schema.decodeUnknownEffect(Entry)({ ...entry, body: later })
      assert.deepStrictEqual(read.body, { type: "unknown", raw: later })
      yield* assertRoundTrip(Entry, read)

      const change = yield* Schema.decodeUnknownEffect(ChangeEnvelope)({
        cursor: 9,
        timestamp: 1,
        change: { type: "subscription", id: "x" }
      })
      assert.strictEqual(change.change.type, "unknown")

      yield* assertRoundTrip(Workstream, { ...workstream, stage: "archived" })
      yield* assertRoundTrip(Entry, { ...entry, author: { type: "checker", name: "check" } })
      yield* assertRoundTrip(Entry, {
        ...entry,
        body: { ...decision, authority: "delegated", sourceTrust: "team" }
      })
      yield* assertRoundTrip(Entry, {
        ...entry,
        body: { type: "review", verdict: "abstain", targets: [otherId], text: "" }
      })
    })
  )

  it.effect("still rejects a malformed entry of a known kind", () =>
    Effect.gen(function* () {
      for (const body of [
        { type: "note", text: "" },
        { type: "note" },
        { ...decision, choice: "" },
        { ...decision, sourceTrust: "only when externally informed" },
        { ...decision, supersedes: [otherId, otherId] },
        { type: "review", verdict: "approve", targets: [], text: "" },
        { type: "unknown", raw: { type: "x" } },
        { type: "note", text: "half \uD83D a pair" },
        { type: "note", text: "a \u0000 that Postgres cannot store" },
        { ...decision, authority: "externally-informed", sourceTrust: "x".repeat(201) },
        { ...decision, links: Array.from({ length: 101 }, () => ({ target: "x" })) }
      ]) {
        yield* assertRejected(Entry, { ...entry, body })
      }
      yield* assertRejected(Entry, { ...entry, session: { id: sessionId, turn: 0 } })
      yield* assertRejected(Workstream, { ...workstream, title: "" })
      yield* assertRejected(Workstream, { ...workstream, title: "x".repeat(201) })
      yield* assertRejected(Workstream, { ...workstream, title: "nul\u0000" })
      yield* assertRejected(CoordinatorIdempotencyKey, "key\u0000")
      yield* assertRoundTrip(CoordinatorIdempotencyKey, "key-1")
    })
  )

  it.effect("lets nobody write a value it does not know, and no agent write a review", () =>
    Effect.gen(function* () {
      const review = {
        type: "review",
        verdict: "approve",
        targets: [otherId],
        text: "Yes."
      } as const
      yield* assertRoundTrip(PersonEntryInput, review)
      yield* assertRejected(AgentEntryInput, review)
      yield* assertRoundTrip(AgentEntryInput, { type: "report", text: "Done." })
      yield* assertRejected(PersonEntryInput, { type: "report", text: "Done." })
      for (const input of [PersonEntryInput, AgentEntryInput]) {
        yield* assertRoundTrip(input, decision)
        yield* assertRejected(input, { ...decision, authority: "delegated" })
        yield* assertRejected(input, { type: "finding", detail: {} })
      }
      yield* assertRejected(PersonEntryInput, { ...review, verdict: "abstain" })
    })
  )
})
