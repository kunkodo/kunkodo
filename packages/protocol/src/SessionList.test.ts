import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { ProjectId, SessionId } from "./Ids.ts"
import { Session } from "./Session.ts"
import { SessionListCursor, SessionListUpdate, SessionSummary } from "./SessionList.ts"

const summary: SessionSummary = {
  id: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
  projectId: ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671"),
  agent: "codex",
  title: "Review",
  checkout: { type: "worktree", path: "/trees/1", branch: "kunkodo/1", removed: false },
  state: "requires_action",
  headCursor: 12,
  config: { model: "gpt", mode: "workspace" },
  createdAt: 123,
  updatedAt: 456,
  pendingPermissions: 2,
  pendingQuestions: 1
}
const cursor: SessionListCursor = { storeId: "5f0c", revision: 9 }

describe("The list of sessions", () => {
  it.effect("round-trips a session's summary and the end of the catch-up", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(SessionListUpdate, { type: "session", revision: 9, session: summary })
      yield* assertRoundTrip(SessionListUpdate, {
        type: "session",
        revision: 1,
        session: {
          ...summary,
          state: "idle",
          closedAt: 789,
          pendingPermissions: 0,
          pendingQuestions: 0
        }
      })
      yield* assertRoundTrip(SessionListUpdate, { type: "caught_up", cursor, snapshot: false })
      // An Agent Manager without a session yet.
      yield* assertRoundTrip(SessionListUpdate, {
        type: "caught_up",
        cursor: { ...cursor, revision: 0 },
        snapshot: true
      })
    })
  )

  it("is a session with the number of requests that wait, its start's outcome, and nothing private", () => {
    assert.deepStrictEqual(
      Object.keys(SessionSummary.fields).toSorted(),
      [
        ...Object.keys(Session.fields),
        "pendingPermissions",
        "pendingQuestions",
        "workstreamStart"
      ].toSorted()
    )
  })

  it.effect("carries how its start in a workstream went, which an older client ignores", () =>
    Effect.gen(function* () {
      const started = {
        ...summary,
        workstreamStart: { type: "failed", reason: "unconfirmed" }
      } as const
      yield* assertRoundTrip(SessionSummary, started)
      // A reason from a later version is kept.
      yield* assertRoundTrip(SessionSummary, {
        ...summary,
        workstreamStart: { type: "failed", reason: "later_reason" }
      })
      const older = Schema.Struct({
        ...Session.fields,
        pendingPermissions: Schema.Natural,
        pendingQuestions: Schema.Natural
      })
      assert.deepStrictEqual(yield* Schema.decodeEffect(older)(started), summary)
    })
  )

  it.effect("a client from before questions can still read the summary", () =>
    Effect.gen(function* () {
      const older = Schema.Struct({ ...Session.fields, pendingPermissions: Schema.Natural })
      const { pendingQuestions: _, ...expected } = summary
      assert.deepStrictEqual(yield* Schema.decodeEffect(older)(summary), expected)
      yield* assertRejected(SessionSummary, { ...summary, pendingQuestions: -1 })
    })
  )

  it.effect("keeps a kind of update from a newer version, for clients to skip", () =>
    Effect.gen(function* () {
      const future = { type: "project", project: { id: "p1", name: "New" } }
      const decoded = yield* Schema.decodeEffect(SessionListUpdate)(future)
      assert.deepStrictEqual(decoded, { type: "unknown", raw: future })
      assert.deepStrictEqual<unknown>(
        yield* Schema.encodeEffect(SessionListUpdate)(decoded),
        future
      )
      // And a session of an agent, or in a state, that this build does not know.
      yield* assertRoundTrip(SessionListUpdate, {
        type: "session",
        revision: 2,
        session: { ...summary, agent: "gemini", state: "paused" }
      })
    })
  )

  it.effect("rejects a malformed update of a kind it knows", () =>
    Effect.gen(function* () {
      const update = { type: "session", revision: 9, session: summary }
      yield* assertRejected(SessionListUpdate, { ...update, revision: 0 })
      yield* assertRejected(SessionListUpdate, { type: "session", session: summary })
      yield* assertRejected(SessionListUpdate, {
        ...update,
        session: { ...summary, pendingPermissions: -1 }
      })
      yield* assertRejected(SessionListUpdate, {
        ...update,
        session: { ...summary, pendingPermissions: undefined }
      })
      yield* assertRejected(SessionListUpdate, { type: "caught_up", cursor })
      yield* assertRejected(SessionListUpdate, {
        type: "caught_up",
        cursor: { ...cursor, storeId: "" },
        snapshot: true
      })
      yield* assertRejected(SessionListUpdate, { type: "unknown", raw: update })
      yield* assertRejected(SessionListUpdate, { revision: 1 })
    })
  )
})
