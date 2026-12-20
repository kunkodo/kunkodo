import { Schema } from "effect"
import { Prompt } from "./Content.ts"
import { openEnum, unknownType } from "./Extensible.ts"
import { IdempotencyKey, WorkstreamId } from "./Ids.ts"
import { Session } from "./Session.ts"
import { ChangeCursor } from "./Change.ts"
import { LinkInputs, Markdown, WorkstreamTitle } from "./Workstream.ts"

export const FirstPrompt = Schema.Struct({
  prompt: Prompt,
  idempotencyKey: IdempotencyKey,
  workstream: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("none") }),
      Schema.Struct({ type: Schema.Literal("existing"), workstreamId: WorkstreamId }),
      Schema.Struct({
        type: Schema.Literal("new"),
        title: Schema.optionalKey(WorkstreamTitle),
        brief: Schema.optionalKey(Markdown),
        links: Schema.optionalKey(LinkInputs)
      })
    ])
  )
})
export type FirstPrompt = typeof FirstPrompt.Type

/** The outcome of the creation-time write. The Coordinator's feed owns current membership. */
export const SessionWorkstreamStart = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("attached"),
    workstreamId: WorkstreamId,
    cursor: ChangeCursor
  }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    reason: openEnum([
      "token",
      "challenge",
      "listener",
      "workstream_not_found",
      "session_already_attached",
      "coordinator_rejected",
      "unconfirmed"
    ])
  }),
  unknownType(["attached", "failed"])
])
export type SessionWorkstreamStart = typeof SessionWorkstreamStart.Type

export const CreatedSession = Schema.Struct({
  ...Session.fields,
  workstream: Schema.optionalKey(SessionWorkstreamStart)
})
export type CreatedSession = typeof CreatedSession.Type
