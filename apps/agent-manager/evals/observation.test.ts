import { assert, it } from "@effect/vitest"
import {
  MessageId,
  PermissionRequestId,
  SessionId,
  type SessionUpdate,
  type SessionUpdateEnvelope,
  ToolCallId
} from "@kunkodo/protocol"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  type Call,
  type Observation,
  takeTurn,
  transcriptOf,
  type TurnClient
} from "./observation.ts"
import { scenarios } from "./scenarios.ts"

// What a trial keeps of its session's updates, and what of it vitest-evals is
// given: on made-up updates, with no agent and no servers.

const sessionId = SessionId.make("01a29200-0000-7000-8000-000000000001")
const toolCallId = ToolCallId.make("call-1")
const requestId = PermissionRequestId.make("01a29200-0000-7000-8000-000000000003")

const empty = (): Observation => ({
  model: null,
  durationMs: 0,
  calls: [],
  turns: [],
  permissions: [],
  workstreams: []
})

const envelopes = (updates: ReadonlyArray<SessionUpdate>): SessionUpdateEnvelope[] =>
  updates.map((update, index) => ({ cursor: index + 1, timestamp: 1, update }))

const writeNote = {
  sessionUpdate: "tool_call_update",
  toolCallId,
  name: "mcp__kunkodo__write_note",
  status: "in_progress",
  rawInput: { text: "A note." }
} satisfies SessionUpdate

/** A client whose feed has these updates, then nothing more for ever. */
const feedOf = (updates: ReadonlyArray<SessionUpdateEnvelope>) => {
  const answered: string[] = []
  const client: TurnClient = {
    SessionUpdates: ({ afterCursor }) =>
      Stream.fromIterable(updates.filter(({ cursor }) => cursor > (afterCursor ?? 0))).pipe(
        Stream.concat(Stream.never)
      ),
    AnswerPermissionRequest: ({ outcome }) =>
      Effect.sync(() => {
        answered.push(outcome.outcome === "selected" ? outcome.optionId : outcome.outcome)
      }),
    ResolveQuestionRequest: () => Effect.void
  }
  return { client, answered }
}

const turnOf = (client: TurnClient, observed: Observation) =>
  takeTurn(
    client,
    sessionId,
    "/project",
    { scenario: "typo", agent: "claude", repetition: 1 },
    observed,
    new Map<Call["id"], Call>(),
    0,
    1
  )

it.effect("keeps the calls of a turn that times out", () =>
  Effect.gen(function* () {
    const { client } = feedOf(envelopes([writeNote]))
    const observed = empty()
    const fiber = yield* turnOf(client, observed).pipe(
      Effect.timeoutOption("4 minutes"),
      Effect.forkChild
    )
    yield* TestClock.adjust("4 minutes")
    yield* Fiber.join(fiber)
    assert.deepStrictEqual(
      observed.calls.map(({ tool, input }) => ({ tool, input })),
      [{ tool: "write_note", input: { text: "A note." } }]
    )
  })
)

it.effect("answers a request and ends with the turn", () =>
  Effect.gen(function* () {
    const { client, answered } = feedOf(
      envelopes([
        writeNote,
        {
          sessionUpdate: "permission_request",
          request: {
            id: requestId,
            sessionId,
            title: "Write a note?",
            subject: { type: "tool_call", toolCall: { toolCallId, name: writeNote.name } },
            options: [
              { optionId: "yes", name: "Allow", kind: "allow_once" },
              { optionId: "no", name: "Reject", kind: "reject_once" }
            ]
          }
        },
        { ...writeNote, status: "completed", rawOutput: "written" },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: MessageId.make("reply"),
          content: { type: "text", text: "Fixed." }
        },
        {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn"
        }
      ])
    )
    const observed = empty()
    assert.strictEqual(yield* turnOf(client, observed), 5)
    assert.deepStrictEqual(answered, ["yes"])
    assert.deepStrictEqual(observed.permissions, [
      { id: toolCallId, tool: "write_note", outcome: "allow_once" }
    ])
    assert.deepStrictEqual(
      observed.calls.map(({ tool, status, finishedAt }) => ({ tool, status, finishedAt })),
      [{ tool: "write_note", status: "completed", finishedAt: 3 }]
    )
    assert.deepStrictEqual(
      observed.turns.map(({ reply, stop }) => ({ reply, stop })),
      [{ reply: "Fixed.", stop: "end_turn" }]
    )
  })
)

it("gives vitest-evals the prompts and tool calls, never what the agent said", () => {
  const secret = "private-words"
  const observed: Observation = {
    ...empty(),
    calls: [
      {
        id: toolCallId,
        tool: "write_note",
        turn: 1,
        cursor: 2,
        input: { text: secret },
        output: secret,
        status: "completed",
        finishedAt: 3
      }
    ],
    turns: [{ reply: secret, stop: "end_turn", model: null }]
  }
  const events = transcriptOf({ scenario: "typo", agent: "claude", repetition: 1 }, observed)
  assert.notInclude(JSON.stringify(events), secret)
  assert.deepStrictEqual(events, [
    { type: "message", role: "user", content: scenarios.typo.prompts[0] },
    { type: "tool_call", id: toolCallId, name: "write_note", arguments: {} },
    { type: "tool_result", toolCallId, name: "write_note", content: "completed" }
  ])
})
