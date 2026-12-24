import { assert, describe, expect, it } from "vitest"
import {
  droppedPromptsNotice,
  unreadablePromptNotice,
  EntryId,
  MessageId,
  WorkstreamId,
  type AgentEvent,
  PlanId,
  ToolCallId,
  type SessionUpdate,
  type ToolCallContent,
  type WorkflowStepOrigin
} from "@kunkodo/protocol"
import { Transcript, type TranscriptEntry, compareEntries, pendingPrompt } from "./Transcript.ts"
import {
  event,
  idle,
  messageId,
  output,
  permission,
  piece,
  question,
  text,
  toolCallId,
  userId
} from "./test/Updates.ts"

function fold(...updates: SessionUpdate[]) {
  const log = new Transcript()
  for (const update of updates) log.apply(event(log.cursor + 1, update))
  return log
}
const think = (s: string): SessionUpdate => ({
  sessionUpdate: "agent_thought_chunk",
  messageId,
  content: text(s)
})
const start: SessionUpdate = {
  sessionUpdate: "tool_call_update",
  toolCallId,
  status: "in_progress",
  name: "Edit",
  rawInput: { path: "x" }
}
const done: SessionUpdate = {
  sessionUpdate: "tool_call_update",
  toolCallId,
  status: "completed",
  rawOutput: "done"
}
const diff: ToolCallContent = {
  type: "diff",
  changes: [{ path: "/x", operation: "modify" }],
  patch: { format: "git_patch", text: "+x" }
}
const notice: SessionUpdate = { sessionUpdate: "notice", severity: "info", title: "Notice" }
const user: SessionUpdate = {
  sessionUpdate: "user_message",
  messageId: userId,
  content: [text("prompt")]
}
const future: SessionUpdate = { sessionUpdate: "unknown", raw: { sessionUpdate: "future" } }
const planId = PlanId.make("todos")
const chunk = (id: ToolCallId) => ({ ...output("x"), toolCallId: id }) as SessionUpdate
const cuts = (log: Transcript) => log.entries().map(({ id, cut }) => [id, cut])

describe("Transcript", () => {
  it("joins Claude's interleaved thought and text under the same id and the diff after completion", () => {
    const log = fold(
      user,
      { sessionUpdate: "state_update", state: "running" },
      think("why"),
      piece("an"),
      think("?"),
      piece("swer")
    )
    assert.deepEqual(
      log.inFlight.map((x) => x.type),
      ["agent_thought", "agent_message"]
    )
    const old = log.inFlight
    assert.deepEqual(log.apply(event(7, start)).finished, old)
    assert.deepInclude(old[0], { content: [text("why?")], cursor: 3, through: 5 })
    assert.deepInclude(old[1], { content: [text("answer")], cursor: 4, through: 6 })
    log.apply(event(8, done))
    log.apply(event(9, output("done")))
    log.apply(event(10, { sessionUpdate: "tool_call_content_chunk", toolCallId, content: diff }))
    const { finished } = log.apply(event(11, idle))
    assert.deepInclude(finished[0], {
      type: "tool_call",
      status: "completed",
      rawInput: { path: "x" },
      rawOutput: "done",
      content: [{ type: "content", content: text("done") }, diff]
    })
    assert.deepEqual(log.inFlight, [])
    assert.deepEqual(
      log.entries().map((e) => e.type),
      ["user_message", "agent_thought", "agent_message", "tool_call", "turn_end"]
    )
  })

  it("replaces Codex command deltas with the complete output, then patches late chunks", () => {
    const log = fold(start, output("wor"), output("ld"))
    assert.deepInclude(log.inFlight[0], { content: [{ type: "content", content: text("world") }] })
    log.apply(
      event(4, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "content", content: text("hello world") }]
      })
    )
    log.apply(event(5, notice))
    const { finished } = log.apply(event(6, output("!")))
    assert.deepInclude(finished[0], {
      cursor: 1,
      through: 6,
      content: [{ type: "content", content: text("hello world!") }]
    })
    assert.lengthOf(log.entries(), 2)
    assert.deepEqual(log.inFlight, [])
  })

  it("keeps omitted fields, clears nulls, and joins content that arrived before the call", () => {
    const log = fold(output("a"), start, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      locations: [{ path: "/x" }],
      title: "title",
      kind: "edit",
      rawOutput: false
    })
    const before = log.inFlight
    log.apply(
      event(4, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        locations: null,
        kind: null,
        rawInput: null,
        rawOutput: null,
        content: null,
        name: null,
        status: null
      })
    )
    assert.deepEqual(log.inFlight, [
      {
        id: "tool:edit",
        cursor: 1,
        through: 4,
        timestamp: 10,
        updatedAt: 40,
        type: "tool_call",
        toolCallId,
        title: "title",
        content: []
      }
    ])
    assert.deepInclude(before[0], {
      status: "in_progress",
      name: "Edit",
      rawOutput: false,
      content: [{ type: "content", content: text("a") }]
    })
  })

  it("keeps an open call while waiting and joins resolutions onto their original cards", () => {
    const log = fold(
      start,
      piece("please"),
      { sessionUpdate: "permission_request", request: permission },
      { sessionUpdate: "state_update", state: "requires_action" },
      { sessionUpdate: "question_request", request: question },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: question.toolCallId,
        name: "AskUserQuestion"
      }
    )
    assert.strictEqual(log.status.state, "requires_action")
    assert.deepEqual(
      log.inFlight.map((e) => e.type),
      ["tool_call", "tool_call"]
    )
    assert.deepInclude(log.inFlight[1], { questionId: question.id })
    const outcome = { outcome: "answered", answers: [{ selected: [0], other: "also B" }] } as const
    log.apply(event(7, { sessionUpdate: "question_resolved", requestId: question.id, outcome }))
    log.apply(
      event(8, {
        sessionUpdate: "permission_resolved",
        requestId: permission.id,
        outcome: { outcome: "selected", optionId: "approve" }
      })
    )
    assert.deepInclude(log.entries()[2], {
      request: permission,
      resolution: {
        cursor: 8,
        timestamp: 80,
        outcome: { outcome: "selected", optionId: "approve" }
      }
    })
    assert.deepInclude(log.entries()[3], {
      request: question,
      resolution: { cursor: 7, timestamp: 70, outcome }
    })
    log.apply(event(9, { sessionUpdate: "session_info_update", closedAt: 99 }))
    assert.lengthOf(log.inFlight, 0)
    assert.strictEqual(log.status.closedAt, 99)
  })

  it("links an earlier tool to a question and keeps a Codex question without a call", () => {
    const log = fold(
      { sessionUpdate: "tool_call_update", toolCallId: question.toolCallId, status: "failed" },
      notice,
      { sessionUpdate: "question_request", request: question }
    )
    assert.deepInclude(log.entries()[0], { questionId: question.id })
    const codex = fold(
      { sessionUpdate: "question_request", request: question },
      {
        sessionUpdate: "question_resolved",
        requestId: question.id,
        outcome: { outcome: "cancelled" }
      }
    )
    assert.lengthOf(codex.entries(), 1)
    assert.deepInclude(codex.entries()[0], {
      resolution: { cursor: 2, timestamp: 20, outcome: { outcome: "cancelled" } }
    })
  })

  it("folds one stored text row at a time and never joins across a resource", () => {
    const log = new Transcript()
    for (let i = 1; i <= 4096; i++) {
      const change = log.apply(event(i, piece("x")))
      assert.isEmpty(change.finished)
    }
    const link = { type: "resource_link", name: "file", uri: "file:///x" } as const
    log.apply(event(4097, { sessionUpdate: "agent_message_chunk", messageId, content: link }))
    log.apply(event(4098, future))
    log.apply(event(4099, piece("y")))
    log.apply(
      event(4100, {
        sessionUpdate: "agent_message_chunk",
        messageId: MessageId.make("second"),
        content: text("next")
      })
    )
    log.apply(event(4101, piece("!")))
    log.apply(event(4101, piece("duplicate")))
    assert.deepInclude(log.entries()[0], { content: [text("x".repeat(4096)), link, text("y!")] })
    assert.strictEqual(log.cursor, 4101)
    assert.lengthOf(log.entries(), 2)
  })

  it("keeps history, current plans, config, info, stop errors and partial usage", () => {
    const plan = { type: "markdown", planId, content: "first" } as const
    const revised = {
      type: "items",
      planId,
      entries: [{ content: "fix", priority: "high", status: "completed" }]
    } as const
    const log = fold(
      { sessionUpdate: "config_option_update", config: { mode: "plan", model: "m" } },
      { sessionUpdate: "config_option_update", config: { mode: "default" } },
      { sessionUpdate: "session_info_update", title: "new" },
      { sessionUpdate: "session_info_update", checkout: { type: "shared", path: "/src" } },
      { sessionUpdate: "plan_update", plan },
      { sessionUpdate: "plan_update", plan: revised },
      { sessionUpdate: "usage_update", used: 5, size: 10, cost: { amount: 0.3, currency: "USD" } },
      { sessionUpdate: "usage_update", size: null, used: 8 },
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: 2, message: "gone" }
      },
      future
    )
    assert.deepEqual(log.status, {
      config: { mode: "default" },
      title: "new",
      checkout: { type: "shared", path: "/src" },
      state: "idle",
      usage: { used: 8, cost: { amount: 0.3, currency: "USD" } },
      plans: { todos: { cursor: 6, timestamp: 60, plan: revised } }
    })
    assert.deepInclude(log.entries()[1], { previous: { mode: "plan", model: "m" } })
    assert.deepInclude(log.entries()[4], { plan })
    assert.deepInclude(log.entries().at(-1), { error: { code: 2, message: "gone" } })
    assert.strictEqual(log.cursor, 10)
  })

  it("replays from every partial checkpoint without duplicating finished entries or losing output", () => {
    const updates: SessionUpdate[] = [
      user,
      start,
      output("a"),
      piece("1"),
      notice,
      output("b"),
      piece("2"),
      { sessionUpdate: "usage_update", size: 2 },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make("parallel"),
        status: "cancelled"
      },
      future,
      done,
      output("c"),
      idle
    ]
    const whole = fold(...updates)
    const log = new Transcript()
    const kept = new Map<string, TranscriptEntry>()
    for (const [i, update] of updates.entries()) {
      for (const entry of log.apply(event(i + 1, update)).finished) kept.set(entry.id, entry)
      const checkpoint = log.checkpoint()
      const copy = Transcript.from(checkpoint, kept.values())
      for (let j = checkpoint.cursor; j < updates.length; j++)
        copy.apply(event(j + 1, updates[j] ?? future))
      assert.deepEqual(copy.entries(), whole.entries())
      assert.deepEqual(copy.status, whole.status)
      assert.deepEqual(copy.checkpoint(), whole.checkpoint())
    }
  })

  it("counts what was cut on the entry each update belongs to, live and from a checkpoint", () => {
    const other = ToolCallId.make("other")
    // Two calls whose updates cross: the cut one is the outer call's.
    const updates: ReadonlyArray<readonly [SessionUpdate, number?]> = [
      [start],
      [{ ...start, toolCallId: other }],
      [chunk(toolCallId), 7],
      [chunk(other)],
      [chunk(toolCallId), 5],
      [idle]
    ]
    const envelopes = updates.map(([update, cut], index) => ({
      ...event(index + 1, update),
      cut: cut ?? null
    }))
    const expected = [
      [`tool:${toolCallId}`, 12],
      [`tool:${other}`, undefined]
    ]
    const whole = new Transcript()
    for (const envelope of envelopes) whole.apply(envelope)
    assert.deepStrictEqual(cuts(whole).slice(0, 2), expected)
    // Stopped after the first cut, the open calls are folded again from the log.
    const before = new Transcript()
    for (const envelope of envelopes.slice(0, 3)) before.apply(envelope)
    const { cursor } = before.checkpoint()
    const resumed = Transcript.from(before.checkpoint(), [])
    for (const envelope of envelopes.slice(cursor)) resumed.apply(envelope)
    assert.deepStrictEqual(cuts(resumed).slice(0, 2), expected)
  })

  it("orders pending prompts last and never restores optimistic guesses", () => {
    const log = fold(user, { sessionUpdate: "permission_request", request: permission })
    const prompt = pendingPrompt("retry", [text("again")], 0)
    const entries = [prompt, ...log.entries()].toSorted(compareEntries)
    assert.strictEqual(entries.at(-1), prompt)
    const restored = Transcript.from(
      log.checkpoint(),
      entries.map((e) =>
        e.type === "permission"
          ? { ...e, resolution: { timestamp: 1, outcome: { outcome: "cancelled" } } }
          : e
      )
    )
    assert.deepEqual(restored.entries(), log.entries())
  })
})

describe("waiting prompts", () => {
  it("keeps the event origin as a structured transcript row live and from a checkpoint", () => {
    const dispute: AgentEvent = {
      type: "decision_disputed",
      decisionId: EntryId.make("01a28002-0000-7000-8000-000000000001"),
      workstreamId: WorkstreamId.make("01a28002-0000-7000-8000-000000000002"),
      author: { type: "person", name: "Engineer" },
      reason: "Reconsider"
    }
    const update = { ...user, origin: { type: "event", event: dispute } } as const
    const log = fold(update)
    expect(log.entries()[0]).toMatchObject({ type: "event", event: dispute, messageId: userId })
    expect(log.entries()[0]).not.toHaveProperty("content")
    expect(log.status.waitingPrompts).toEqual([userId])
    const restored = Transcript.from(log.checkpoint(), log.entries())
    restored.apply(event(2, user))
    expect(restored.entries()[0]).toMatchObject({
      type: "event",
      event: dispute,
      cursor: 1,
      through: 2
    })
    restored.apply(event(3, { sessionUpdate: "state_update", state: "running" }))
    expect(restored.status.waitingPrompts).toEqual([])
  })

  it("keeps a workflow step's prompt apart from what started its run", () => {
    const step = { runId: "run", stepId: "answer", iteration: 0 } as WorkflowStepOrigin
    const trigger = { type: "manual", key: "start" } as const
    const [told, asked] = [text("<kunkodo-event>"), text("Answer it.")]
    const log = fold({
      ...user,
      content: [told, asked],
      origin: { type: "workflow", step, trigger }
    })
    const entry = { type: "user_message", content: [asked], workflow: { step, trigger } }
    expect(log.entries()[0]).toMatchObject(entry)
    // A later step of the same session is told nothing again.
    const next = fold({ ...user, content: [asked], origin: { type: "workflow", step } })
    expect(next.entries()[0]).toMatchObject({ content: [asked], workflow: { step } })
    const restored = Transcript.from(log.checkpoint(), log.entries())
    const { content: _, ...again } = user
    restored.apply(event(2, again))
    expect(restored.entries()[0]).toMatchObject(entry)
  })

  it("rebuilds the queue across a checkpoint and does not dequeue when a turn resumes", () => {
    const running = { sessionUpdate: "state_update", state: "running" } as const
    const waiting = { sessionUpdate: "state_update", state: "requires_action" } as const
    const other = { ...user, messageId: "second" as typeof userId }
    const log = fold(user, running, piece("working"), other)
    assert.deepEqual(log.status.waitingPrompts, [other.messageId])
    const saved = log.checkpoint()
    const restored = Transcript.from(
      saved,
      log.entries().filter((entry) => !log.inFlight.includes(entry))
    )
    // Replay from the cursor before the oldest unfinished entry through the
    // checkpoint head. The checkpoint already included the queue change.
    assert.equal(saved.cursor, 2)
    assert.equal(saved.head, 4)
    for (const { cursor, update } of [event(3, piece("working")), event(4, other)]) {
      restored.apply(event(cursor, update))
    }
    assert.deepEqual(restored.status.waitingPrompts, [other.messageId])
    const finish = { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } as const
    for (const transcript of [log, restored]) {
      transcript.apply(event(5, waiting))
      transcript.apply(event(6, running))
      assert.deepEqual(transcript.status.waitingPrompts, [other.messageId])
      transcript.apply(event(7, finish))
      transcript.apply(event(8, running))
      assert.deepEqual(transcript.status.waitingPrompts, [])
    }
  })

  it("removes only the prompts a cancel dropped, keeping the events waiting", () => {
    const dispute: AgentEvent = {
      type: "decision_disputed",
      decisionId: EntryId.make("01a28002-0000-7000-8000-000000000001"),
      workstreamId: WorkstreamId.make("01a28002-0000-7000-8000-000000000002"),
      author: { type: "person", name: "Engineer" },
      reason: "Reconsider"
    }
    const firstId = "event-1" as typeof userId
    const secondId = "event-2" as typeof userId
    const queued = (id: typeof userId): SessionUpdate => ({
      ...user,
      messageId: id,
      origin: { type: "event", event: dispute }
    })
    const first = queued(firstId)
    const second = queued(secondId)
    const dropped = droppedPromptsNotice([userId])
    const live = fold(first, second, user, dropped)
    assert.deepEqual(live.status.waitingPrompts, [firstId, secondId])
    // From a checkpoint taken before the cancel, the log replayed after it.
    const before = fold(first, second, user)
    const restored = Transcript.from(before.checkpoint(), before.entries())
    restored.apply(event(4, dropped))
    assert.deepEqual(restored.status.waitingPrompts, [firstId, secondId])
  })

  it("clears waiting entries when a cancel drops the queue", () => {
    const log = fold(user, droppedPromptsNotice([userId]))
    assert.deepEqual(log.status.waitingPrompts, [])
    assert.deepEqual(
      log.entries().map((entry) => entry.type),
      ["user_message", "notice"]
    )
  })

  it("removes one unreadable prompt and clears the remaining queue on close", () => {
    const other = { ...user, messageId: "second" as typeof userId }
    const log = fold(user, other, unreadablePromptNotice)
    assert.deepEqual(log.status.waitingPrompts, [other.messageId])
    log.apply(event(4, { sessionUpdate: "session_info_update", closedAt: 4 }))
    assert.deepEqual(log.status.waitingPrompts, [])
  })
})
