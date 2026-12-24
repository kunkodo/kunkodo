import type { PlanId } from "@kunkodo/protocol"
import { pendingPrompt } from "@kunkodo/client"
import { describe, expect, it } from "vitest"
import { permission, question, stamp, tool } from "../test/chatFixtures.ts"
import { transcriptItems, answerEntry, permissionLabel, questionAnswer } from "./transcript.ts"

describe("chat transcript", () => {
  it("merges by stable id and lets finished rows win", () => {
    const live = tool({ status: "in_progress" })
    const done = tool()
    const prompt = pendingPrompt("key", [{ type: "text", text: "Keep going" }], 2)
    expect(transcriptItems([question, done], [live, permission], [prompt])).toEqual([
      done,
      permission,
      question,
      prompt
    ])
  })

  it("hides a tool only if its question is present", () => {
    const asking = tool({ questionId: question.request.id, name: "AskUserQuestion" })
    expect(transcriptItems([question], [asking], [])).toEqual([question])
    expect(transcriptItems([], [asking], [])).toEqual([asking])
  })

  it("marks what was cut from a hidden call on the request shown in its place", () => {
    const asking = tool({ questionId: question.request.id, name: "AskUserQuestion", cut: 8000 })
    expect(transcriptItems([asking, question], [], [])).toEqual([{ ...question, cut: 8000 }])
    // Its own cut and the call's.
    expect(transcriptItems([asking, { ...question, cut: 5 }], [], [])).toEqual([
      { ...question, cut: 8005 }
    ])
    const content = "# Plan"
    const plan = {
      ...stamp("plan:1", 1),
      type: "plan" as const,
      plan: { type: "markdown" as const, planId: "p" as PlanId, content },
      cut: 30
    }
    const call = tool({ name: "ExitPlanMode", cut: 400 })
    const approval = {
      ...permission,
      request: {
        ...permission.request,
        subject: {
          type: "tool_call" as const,
          toolCall: {
            toolCallId: call.toolCallId,
            name: "ExitPlanMode",
            content: [
              { type: "content" as const, content: { type: "text" as const, text: content } }
            ]
          }
        }
      }
    }
    expect(transcriptItems([plan, call, approval], [], [])).toEqual([{ ...approval, cut: 430 }])
  })

  it("gives a logged withdrawal precedence over a local answer", () => {
    const action = {
      type: "permission",
      input: {
        requestId: permission.request.id,
        outcome: { outcome: "selected", optionId: "once" }
      },
      timestamp: 2
    } as const
    expect(answerEntry(permission, [action]).status).toBe("Sending answer…")
    expect(answerEntry(permission, [], { status: "sent-but-unconfirmed", action }).status).toBe(
      "Sent, awaiting confirmation"
    )
    const withdrawn = {
      ...permission,
      resolution: { outcome: { outcome: "cancelled" }, timestamp: 3, cursor: 9 }
    } as const
    expect(answerEntry(withdrawn, [action])).toEqual({
      entry: withdrawn,
      status: "Closed without an answer"
    })
  })

  it("states the duration of a standing permission once", () => {
    const option = {
      optionId: "always",
      kind: "allow_always",
      name: "Allow tests for this session"
    }
    expect(permissionLabel(option, false)).toBe(option.name)
    expect(permissionLabel({ ...option, name: "Allow tests" }, false)).toBe(
      "Allow tests (for this session)"
    )
    expect(permissionLabel({ ...option, name: "Approve, and accept edits" }, true)).toBe(
      "Approve, and accept edits"
    )
  })

  it("requires one single-select choice or free text and accepts both for multi-select", () => {
    const single = question.request.questions[0]
    expect(questionAnswer(single, [], " ")).toBeUndefined()
    expect(questionAnswer(single, [0], "Custom")).toBeUndefined()
    expect(questionAnswer(single, [], "  Custom ")).toEqual({ selected: [], other: "Custom" })
    expect(questionAnswer({ ...single, multiSelect: true }, [1, 0], "Custom")).toEqual({
      selected: [1, 0],
      other: "Custom"
    })
    expect(questionAnswer({ ...single, allowOther: false }, [0], "Custom")).toEqual({
      selected: [0]
    })
  })
})

it("keeps a single copy of Claude's proposed plan while the approval waits", () => {
  const markdown = "Update configuration"
  const earlier = {
    ...stamp("earlier", 1),
    type: "plan",
    plan: { type: "markdown", planId: "plan" as PlanId, content: markdown }
  } as const
  const current = { ...earlier, ...stamp("current", 3) }
  const call = tool({ ...stamp("exit", 4), name: "ExitPlanMode" })
  const approval = {
    ...permission,
    ...stamp("approval", 5),
    request: {
      ...permission.request,
      subject: {
        type: "tool_call",
        toolCall: {
          toolCallId: call.toolCallId,
          name: "ExitPlanMode",
          content: [{ type: "content", content: { type: "text", text: markdown } }]
        }
      }
    }
  } as const
  expect(transcriptItems([earlier, current, call, approval], [], [])).toEqual([earlier, approval])
  const resolved = {
    ...approval,
    resolution: { cursor: 6, timestamp: 6, outcome: { outcome: "selected", optionId: "once" } }
  } as const
  expect(transcriptItems([earlier, current, call, resolved], [], [])).toEqual([
    earlier,
    current,
    resolved
  ])
})
