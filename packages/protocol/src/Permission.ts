import { Schema } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { PermissionRequestId, SessionId } from "./Ids.ts"
import { ToolCallUpdate } from "./Content.ts"

export const PermissionOption = Schema.Struct({
  optionId: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  // A client shows a kind it does not know by its name. The manager and the
  // drivers never treat one as approval.
  kind: openEnum(["allow_once", "allow_always", "reject_once", "reject_always"])
})
export type PermissionOption = typeof PermissionOption.Type

/** What a tool call asks permission for. The only subject so far. */
export const ToolCallSubject = Schema.Struct({
  type: Schema.Literal("tool_call"),
  toolCall: ToolCallUpdate
})
export type ToolCallSubject = typeof ToolCallSubject.Type

export const PermissionRequest = Schema.Struct({
  id: PermissionRequestId,
  sessionId: SessionId,
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  // A client shows a request about a subject it does not know by its title.
  subject: Schema.Union([ToolCallSubject, unknownType(["tool_call"])]),
  options: Schema.NonEmptyArray(PermissionOption).check(
    Schema.makeFilter(
      (options) =>
        new Set(options.map((option) => option.optionId)).size === options.length ||
        "Permission option ids must be unique"
    )
  )
})
export type PermissionRequest = typeof PermissionRequest.Type

/** A selection must match an option offered by the pending request. */
export const PermissionOutcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("selected"), optionId: Schema.NonEmptyString }),
  Schema.Struct({ outcome: Schema.Literal("cancelled") })
])
export type PermissionOutcome = typeof PermissionOutcome.Type
