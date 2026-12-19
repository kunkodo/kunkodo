import { Schema } from "effect"
import { QuestionRequestId, SessionId, ToolCallId } from "./Ids.ts"

export const QuestionOption = Schema.Struct({
  label: Schema.NonEmptyString,
  description: Schema.String,
  preview: Schema.optionalKey(Schema.String)
})
export type QuestionOption = typeof QuestionOption.Type

export const Question = Schema.Struct({
  header: Schema.String,
  question: Schema.NonEmptyString,
  options: Schema.Array(QuestionOption),
  multiSelect: Schema.Boolean,
  allowOther: Schema.Boolean
}).check(
  Schema.makeFilter(
    ({ options, allowOther }) =>
      options.length > 0 || allowOther || "A question needs a way to answer it"
  )
)
export type Question = typeof Question.Type

/** One tool call asks one or more questions together. */
export const QuestionRequest = Schema.Struct({
  id: QuestionRequestId,
  sessionId: SessionId,
  toolCallId: ToolCallId,
  questions: Schema.NonEmptyArray(Question)
})
export type QuestionRequest = typeof QuestionRequest.Type

/** Zero-based option indices in selection order, plus any free text. */
export const QuestionAnswer = Schema.Struct({
  selected: Schema.Array(Schema.Natural),
  other: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.makeFilter((text) => text.trim().length > 0))
  )
}).check(
  Schema.makeFilter(
    ({ selected, other }) =>
      ((selected.length > 0 || other !== undefined) &&
        new Set(selected).size === selected.length) ||
      "Give at least one answer and select each option at most once"
  )
)
export type QuestionAnswer = typeof QuestionAnswer.Type

/** Answers in question order. The manager checks them against the stored request. */
export const QuestionOutcome = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("answered"),
    answers: Schema.NonEmptyArray(QuestionAnswer)
  }),
  Schema.Struct({ outcome: Schema.Literal("cancelled") })
])
export type QuestionOutcome = typeof QuestionOutcome.Type
