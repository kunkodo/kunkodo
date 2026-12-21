import { Schema, SchemaGetter } from "effect"
import { PromptOrigin } from "./AgentEvent.ts"
import { ContentBlock, ToolCallContent, ToolCallUpdate } from "./Content.ts"
import { futureTag, openEnum, unknownType } from "./Extensible.ts"
import {
  MessageId,
  PermissionRequestId,
  QuestionRequestId,
  PlanId,
  ToolCallId,
  UserMessageId
} from "./Ids.ts"
import { PermissionOutcome, PermissionRequest } from "./Permission.ts"
import { QuestionOutcome, QuestionRequest } from "./Question.ts"
import { Checkout, DisplayName, SessionConfig, SessionState, Timestamp } from "./Session.ts"

const KnownPlan = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("items"),
    planId: PlanId,
    entries: Schema.Array(
      Schema.Struct({
        content: Schema.String,
        priority: openEnum(["high", "medium", "low"]),
        status: openEnum(["pending", "in_progress", "completed", "cancelled"])
      })
    )
  }),
  Schema.Struct({
    type: Schema.Literal("markdown"),
    planId: PlanId,
    content: Schema.String,
    path: Schema.optionalKey(Schema.NonEmptyString)
  })
])
export const Plan = Schema.Union([
  KnownPlan,
  unknownType(KnownPlan.members.map((plan) => plan.fields.type.literal))
])
export type Plan = typeof Plan.Type

export const StopReason = openEnum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error"
])
export type StopReason = typeof StopReason.Type

const knownStates = new Set<string>(SessionState.members[1].literals)
const knownStops = new Set<string>(StopReason.members[1].literals)

const KnownUpdate = Schema.Union([
  Schema.Struct({
    sessionUpdate: Schema.Literal("state_update"),
    state: SessionState,
    // Only a turn that just ended has a stop reason. Idle snapshots and
    // resumed sessions omit it.
    stopReason: Schema.optionalKey(StopReason),
    error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String }))
  }).check(
    Schema.makeFilter(({ state, stopReason, error }) => {
      // These rules hold between the values this build knows. A state or a stop
      // reason from a newer version may carry whatever that version allows.
      if (!knownStates.has(state)) return true
      if (stopReason !== undefined && !knownStops.has(stopReason)) return true
      if (state !== "idle" && stopReason !== undefined) return "Only idle can carry a stop reason"
      return (
        error === undefined ||
        stopReason === "error" ||
        "Only an error stop can carry error details"
      )
    })
  ),
  Schema.Struct({
    sessionUpdate: Schema.Literal("permission_request"),
    request: PermissionRequest
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("permission_resolved"),
    requestId: PermissionRequestId,
    outcome: PermissionOutcome
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("question_request"), request: QuestionRequest }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("question_resolved"),
    requestId: QuestionRequestId,
    outcome: QuestionOutcome
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("config_option_update"), config: SessionConfig }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("session_info_update"),
    title: Schema.optionalKey(DisplayName),
    closedAt: Schema.optionalKey(Timestamp),
    checkout: Schema.optionalKey(Checkout)
  }).check(
    Schema.makeFilter(
      ({ title, closedAt, checkout }) =>
        title !== undefined ||
        closedAt !== undefined ||
        checkout !== undefined ||
        "Expected a session change"
    )
  ),
  Schema.Struct({
    sessionUpdate: Schema.Literal("user_message"),
    messageId: UserMessageId,
    content: Schema.optionalKey(Schema.NullOr(Schema.Array(ContentBlock))),
    // Absent for the engineer's own words. An older client shows the content
    // as theirs (decision-review 0014).
    origin: Schema.optionalKey(PromptOrigin)
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("agent_message_chunk"),
    messageId: MessageId,
    content: ContentBlock
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("agent_thought_chunk"),
    messageId: MessageId,
    content: ContentBlock
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("tool_call_update"), ...ToolCallUpdate.fields }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("tool_call_content_chunk"),
    toolCallId: ToolCallId,
    content: ToolCallContent
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("plan_update"), plan: Plan }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("usage_update"),
    used: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
    size: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
    cost: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          amount: Schema.Finite,
          currency: Schema.NonEmptyString
        })
      )
    )
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("notice"),
    severity: openEnum(["info", "warning", "error"]),
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.String),
    // On a notice that waiting prompts were dropped: which, in the order they
    // were sent. Events can stay waiting behind them. A notice from before
    // events were queued has none: it dropped every waiting prompt.
    droppedMessageIds: Schema.optionalKey(Schema.Array(UserMessageId))
  })
])

// Preserve future variants for replay, with a tag consumers can skip. Never
// let a malformed known update fall through to this branch.
const knownTags = KnownUpdate.members.map((s) => s.fields.sessionUpdate.literal)
const FutureUpdate = Schema.StructWithRest(
  Schema.Struct({
    sessionUpdate: futureTag(knownTags)
  }),
  [Schema.JsonObject]
)
const Unknown = Schema.Struct({ sessionUpdate: Schema.Literal("unknown"), raw: FutureUpdate })
const UnknownUpdate = FutureUpdate.pipe(
  Schema.decodeTo(Unknown, {
    decode: SchemaGetter.transform((raw): typeof Unknown.Type => ({
      sessionUpdate: "unknown",
      raw
    })),
    encode: SchemaGetter.transform(({ raw }) => raw)
  })
)

export const SessionUpdate = Schema.Union([KnownUpdate, UnknownUpdate])
export type SessionUpdate = typeof SessionUpdate.Type

/** Cursors start at one and increase within a single session. */
export const SessionUpdateEnvelope = Schema.Struct({
  cursor: Schema.Int.check(Schema.isGreaterThan(0)),
  timestamp: Timestamp,
  update: SessionUpdate
})
export type SessionUpdateEnvelope = typeof SessionUpdateEnvelope.Type

export const SessionUpdateRange = Schema.Struct({
  afterCursor: Schema.optionalKey(Schema.Natural),
  limit: Schema.Int.check(Schema.isGreaterThan(0))
})
export type SessionUpdateRange = typeof SessionUpdateRange.Type

export const SessionUpdatePage = Schema.Struct({
  updates: Schema.Array(SessionUpdateEnvelope),
  headCursor: Schema.Natural
})
export type SessionUpdatePage = typeof SessionUpdatePage.Type
