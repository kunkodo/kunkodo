import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  AgentEvent,
  DecisionEvent,
  ForgeEvent,
  KnownAgentEvent,
  promptEvent,
  PromptOrigin,
  type WorkflowTriggerInput
} from "./AgentEvent.ts"
import { forgeItemRefOf } from "./Forge.ts"
import { EntryId, MemberId, SessionId, UserMessageId, WorkflowRunId, WorkstreamId } from "./Ids.ts"
import { SessionUpdate } from "./SessionUpdate.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const decisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const newDecisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d672")
const author = { type: "person", name: "Engineer" } as const

const disputed: DecisionEvent = {
  type: "decision_disputed",
  workstreamId,
  decisionId,
  author,
  reason: "Not what we agreed."
}
const superseded: DecisionEvent = {
  type: "decision_superseded",
  workstreamId,
  decisionId,
  author,
  newDecisionId,
  choice: "Use Postgres."
}

describe("Events for an agent", () => {
  it.effect("round-trip both kinds, and refuse what a client cannot send", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(DecisionEvent, disputed)
      yield* assertRoundTrip(DecisionEvent, { ...disputed, reason: "" })
      yield* assertRoundTrip(DecisionEvent, superseded)
      yield* assertRejected(DecisionEvent, { ...superseded, choice: "" })
      yield* assertRejected(DecisionEvent, { ...disputed, reason: "x".repeat(100_001) })
      yield* assertRejected(DecisionEvent, { ...disputed, type: "decision_flagged" })
    })
  )

  it.effect("round-trip a stale decision's event, written closed and read open", () =>
    Effect.gen(function* () {
      const stale = {
        type: "decision_stale",
        workstreamId,
        decisionId,
        author: { type: "agent", name: "Claude" },
        checkId: newDecisionId,
        turn: { id: SessionId.make("01a27717-87aa-71ce-9bc3-15f47b72d674"), turn: 4 },
        reason: "The turn moved the store to Postgres."
      } as const
      yield* assertRoundTrip(KnownAgentEvent, stale)
      yield* assertRoundTrip(AgentEvent, stale)
      yield* assertRoundTrip(PromptOrigin, { type: "event", event: stale })
      yield* assertRejected(KnownAgentEvent, { ...stale, reason: "" })
      yield* assertRejected(KnownAgentEvent, { ...stale, turn: { ...stale.turn, turn: 0 } })
      // Not one a person's review records.
      yield* assertRejected(DecisionEvent, stale)
    })
  )

  it.effect("keep an event of a later version, and an origin of one", () =>
    Effect.gen(function* () {
      const later = { type: "decision_flagged", workstreamId, decisionId, author }
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(AgentEvent)(later), {
        type: "unknown",
        raw: later
      })
      yield* assertRoundTrip(PromptOrigin, { type: "event", event: superseded })
      const other = { type: "subscription", id: "s" }
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(PromptOrigin)(other), {
        type: "unknown",
        raw: other
      })
    })
  )

  it.effect("start a workflow's run, which its step's origin says", () =>
    Effect.gen(function* () {
      const step = { runId: WorkflowRunId.make("run"), stepId: "answer", iteration: 0 }
      const started = (trigger: WorkflowTriggerInput): PromptOrigin => ({
        type: "workflow",
        step,
        trigger
      })
      const byEvent = started({ type: "event", event: disputed })
      yield* assertRoundTrip(PromptOrigin, byEvent)
      assert.deepStrictEqual(promptEvent(byEvent), disputed)
      assert.deepStrictEqual(promptEvent({ type: "event", event: disputed }), disputed)
      for (const origin of [
        undefined,
        { type: "workflow", step },
        started({ type: "manual", key: "start" })
      ])
        assert.isUndefined(promptEvent(origin as PromptOrigin | undefined))
      const later = { type: "workflow", step, trigger: { type: "schedule", at: 1 } }
      assert.deepStrictEqual<unknown>(yield* Schema.decodeUnknownEffect(PromptOrigin)(later), {
        ...later,
        trigger: { type: "unknown", raw: later.trigger }
      })
    })
  )

  it.effect("go with the prompt's user message, which an older client reads as one", () =>
    Effect.gen(function* () {
      const message: SessionUpdate = {
        sessionUpdate: "user_message",
        messageId: UserMessageId.make("01a27717-87aa-71ce-9bc3-15f47b72d673"),
        content: [{ type: "text", text: "<kunkodo-event>" }],
        origin: { type: "event", event: disputed }
      }
      yield* assertRoundTrip(SessionUpdate, message)
      const older = Schema.Struct({
        sessionUpdate: Schema.Literal("user_message"),
        messageId: UserMessageId,
        content: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown)))
      })
      const read = yield* Schema.decodeUnknownEffect(older)(message)
      assert.isFalse("origin" in read)
      assert.strictEqual(read.sessionUpdate, "user_message")
    })
  )

  it.effect("carry a forge item's changes with their author's trust", () =>
    Effect.gen(function* () {
      const item = forgeItemRefOf("https://github.com/kunkodo/kunkodo/pull/8")!
      const someone = { provider: "github", login: "someone", trust: "unvouched" } as const
      const nobody = { provider: "gitea", login: null, trust: "unvouched" } as const
      const app = { provider: "github", login: "ci-app", trust: "unvouched" } as const
      const member = { id: MemberId.make("01a27717-87aa-71ce-9bc3-15f47b72d675"), name: "Grace" }
      const teammate = { provider: "github", login: "grace", trust: "engineer", member } as const
      const events: ReadonlyArray<ForgeEvent> = [
        { type: "forge_state_changed", workstreamId, item, state: "merged", author: someone },
        { type: "forge_state_changed", workstreamId, item, state: "closed", author: nobody },
        {
          type: "forge_comment_added",
          workstreamId,
          item,
          author: someone,
          commentId: "IC_1",
          commentUrl: "https://github.com/kunkodo/kunkodo/pull/8#issuecomment-1",
          body: "Looks good."
        },
        { type: "forge_commits_pushed", workstreamId, item, headSha: "abc1234", author: teammate },
        {
          type: "forge_checks_changed",
          workstreamId,
          item,
          headSha: "abc1234",
          checks: "failure",
          author: app
        }
      ]
      for (const event of events) {
        yield* assertRoundTrip(KnownAgentEvent, event)
        yield* assertRoundTrip(AgentEvent, event)
      }
      // Recorded closed: a trust, state or checks this version does not know.
      const comment = events[2]!
      yield* assertRejected(KnownAgentEvent, {
        ...comment,
        author: { ...someone, trust: "bot" }
      })
      yield* assertRejected(KnownAgentEvent, { ...events[0]!, state: "draft" })
      // A member is trusted as the engineer, and never less.
      yield* assertRejected(KnownAgentEvent, {
        ...comment,
        author: { ...teammate, trust: "vouched" }
      })
      // Every outside event has an author (0005); one the forge does not name
      // is unvouched.
      for (const event of events) {
        const { author: _author, ...without } = event
        yield* assertRejected(KnownAgentEvent, without)
      }
      yield* assertRejected(KnownAgentEvent, {
        ...events[1]!,
        author: { ...nobody, trust: "vouched" }
      })
      yield* assertRejected(KnownAgentEvent, { ...comment, author: { ...someone, login: "" } })
      // Read open: a later level is kept, for the reader to weigh as unvouched.
      const read = Schema.decodeUnknownEffect(AgentEvent)
      const bot = { ...comment, author: { ...someone, trust: "bot" } }
      assert.deepStrictEqual(yield* read(bot), bot)
      const neutral = { ...events[4]!, checks: "neutral" }
      assert.deepStrictEqual(yield* read(neutral), neutral)
      // The decision event schema accepts only decision events.
      yield* assertRejected(DecisionEvent, comment)
    })
  )
})
