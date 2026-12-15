import { Schema, SchemaGetter } from "effect"
import { MessageId, PlanId, ToolCallId, UserMessageId } from "./Ids.ts"
import { SessionState, Timestamp } from "./Session.ts"

// ACP schema-v2.0.0-beta.7, limited to the capabilities in decision 0007.
export const ContentBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("resource_link"),
    name: Schema.NonEmptyString,
    uri: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$/)),
    mimeType: Schema.optionalKey(Schema.NonEmptyString)
  })
])
export type ContentBlock = typeof ContentBlock.Type

export const ToolCallContent = Schema.Struct({
  type: Schema.Literal("content"),
  content: ContentBlock
})
export type ToolCallContent = typeof ToolCallContent.Type

export const ToolKind = Schema.Literals([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other"
])
export type ToolKind = typeof ToolKind.Type

export const ToolCallStatus = Schema.Literals([
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled"
])
export type ToolCallStatus = typeof ToolCallStatus.Type

// An omitted key leaves the field alone, null clears it, a value replaces it.
// Json already includes null.
export const ToolCallUpdate = Schema.Struct({
  toolCallId: ToolCallId,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(Schema.NullOr(ToolKind)),
  status: Schema.optionalKey(Schema.NullOr(ToolCallStatus)),
  content: Schema.optionalKey(Schema.NullOr(Schema.Array(ToolCallContent))),
  locations: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          path: Schema.NonEmptyString,
          line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
        })
      )
    )
  ),
  rawInput: Schema.optionalKey(Schema.Json),
  rawOutput: Schema.optionalKey(Schema.Json)
})
export type ToolCallUpdate = typeof ToolCallUpdate.Type

export const Plan = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("items"),
    planId: PlanId,
    entries: Schema.Array(
      Schema.Struct({
        content: Schema.String,
        priority: Schema.Literals(["high", "medium", "low"]),
        status: Schema.Literals(["pending", "in_progress", "completed", "cancelled"])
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
export type Plan = typeof Plan.Type

export const StopReason = Schema.Literals([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error"
])
export type StopReason = typeof StopReason.Type

const KnownUpdate = Schema.Union([
  Schema.Struct({
    sessionUpdate: Schema.Literal("state_update"),
    state: SessionState.pick(["running", "requires_action"]),
    stopReason: Schema.optionalKey(Schema.Never),
    error: Schema.optionalKey(Schema.Never)
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("state_update"),
    state: Schema.Literal("idle"),
    stopReason: StopReason,
    error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String }))
  }).check(
    Schema.makeFilter(
      ({ stopReason, error }) =>
        error === undefined ||
        stopReason === "error" ||
        "Only an error stop can carry error details"
    )
  ),
  Schema.Struct({
    sessionUpdate: Schema.Literal("user_message"),
    messageId: UserMessageId,
    content: Schema.optionalKey(Schema.NullOr(Schema.Array(ContentBlock)))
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
    severity: Schema.Literals(["info", "warning", "error"]),
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.String)
  })
])

// Preserve future variants for replay, with a tag consumers can skip. Never
// let a malformed known update fall through to this branch.
const knownTags = new Set<string>(KnownUpdate.members.map((s) => s.fields.sessionUpdate.literal))
const FutureUpdate = Schema.StructWithRest(
  Schema.Struct({
    sessionUpdate: Schema.NonEmptyString.check(Schema.makeFilter((tag) => !knownTags.has(tag)))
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
