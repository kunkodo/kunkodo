import { Schema } from "effect"

const UUIDv7 = Schema.String.check(Schema.isUUID(7))

export const ProjectId = UUIDv7.pipe(Schema.brand("ProjectId"))
export type ProjectId = typeof ProjectId.Type

export const SessionId = UUIDv7.pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const PermissionRequestId = UUIDv7.pipe(Schema.brand("PermissionRequestId"))
export type PermissionRequestId = typeof PermissionRequestId.Type

// Agents assign opaque message ids. Kunkodo assigns the user subset.
export const MessageId = Schema.NonEmptyString.pipe(Schema.brand("MessageId"))
export type MessageId = typeof MessageId.Type

export const UserMessageId = MessageId.check(Schema.isUUID(7)).pipe(Schema.brand("UserMessageId"))
export type UserMessageId = typeof UserMessageId.Type

export const ToolCallId = Schema.NonEmptyString.pipe(Schema.brand("ToolCallId"))
export type ToolCallId = typeof ToolCallId.Type

export const PlanId = Schema.NonEmptyString.pipe(Schema.brand("PlanId"))
export type PlanId = typeof PlanId.Type
