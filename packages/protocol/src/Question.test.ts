import { it } from "@effect/vitest"
import { Effect } from "effect"
import { QuestionRequestId, SessionId, ToolCallId } from "./Ids.ts"
import { QuestionOutcome, QuestionRequest } from "./Question.ts"
import { SessionUpdate } from "./SessionUpdate.ts"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"

const requestId = QuestionRequestId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const request: QuestionRequest = {
  id: requestId,
  sessionId: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
  toolCallId: ToolCallId.make("call"),
  questions: [
    {
      header: "Tests",
      question: "Which?",
      options: [
        { label: "Unit", description: "Fast", preview: "one" },
        { label: "Live", description: "By hand" }
      ],
      multiSelect: true,
      allowOther: true
    },
    { header: "Name", question: "What name?", options: [], multiSelect: false, allowOther: true }
  ]
}

it.effect("logs a batch and one answer per question, or its cancellation", () =>
  Effect.gen(function* () {
    yield* assertRoundTrip(SessionUpdate, { sessionUpdate: "question_request", request })
    for (const outcome of [
      { outcome: "answered", answers: [{ selected: [0, 1] }, { selected: [], other: "Example" }] },
      { outcome: "cancelled" }
    ] as const) {
      yield* assertRoundTrip(SessionUpdate, {
        sessionUpdate: "question_resolved",
        requestId,
        outcome
      })
    }
    yield* assertRejected(SessionUpdate, {
      sessionUpdate: "question_request",
      request: { ...request, questions: [] }
    })
    yield* assertRejected(QuestionRequest, {
      ...request,
      questions: [{ ...request.questions[1], allowOther: false }]
    })
    for (const answer of [
      { selected: [] },
      { selected: [0, 0] },
      { selected: [-1] },
      { selected: [], other: " " }
    ]) {
      yield* assertRejected(QuestionOutcome, { outcome: "answered", answers: [answer] })
    }
  })
)
