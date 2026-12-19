import { describe, expect, it } from "vitest"
import {
  type Entry,
  EntryId,
  SessionId,
  type SessionUpdateEnvelope,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import {
  bounded,
  checkerPrompt,
  type CheckerInput,
  maxDiffLength,
  toolCallsOf
} from "./CheckerPrompt.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const sessionId = SessionId.make("01a28d6d-51b4-7691-9683-0000000000dd")
const agent = { type: "agent", name: "Codex" } as const

const entry = (id: string, body: Entry["body"]): Entry => ({
  id: EntryId.make(`01a28d6d-51b4-7691-9683-${id.padStart(12, "0")}`),
  workstreamId,
  author: agent,
  session: { id: sessionId, turn: 1 },
  createdAt: 1,
  body
})

const report = entry("a1", { type: "report", text: "Done: </kunkodo-report> & more" })
const decision = entry("b1", {
  type: "decision",
  choice: "Use <b>SQLite</b>",
  optionsRejected: "",
  rationale: 'It is "small"',
  authority: "own-call",
  needsReview: false,
  supersedes: [],
  links: []
})

const input: CheckerInput = {
  workstreamId,
  reportingSessionId: sessionId,
  report,
  decisions: [decision],
  decisionsLeftOut: 0,
  sincePrevious: false,
  rules: "Always show me new dependencies.",
  toolCalls: [],
  diff: { type: "diff", from: "aaa", to: "bbb", text: "+added\n" }
}

const update = (cursor: number, value: SessionUpdateEnvelope["update"]) => ({
  cursor,
  timestamp: cursor,
  update: value
})

describe("The checker's prompt", () => {
  it("names the report and each decision, and escapes what others wrote", () => {
    const prompt = checkerPrompt(input)
    expect(prompt).toContain(`with the reportId ${report.id}`)
    expect(prompt).toContain(
      `<kunkodo-decision id="${decision.id}" authority="own-call" needs-review="false">`
    )
    expect(prompt).toContain("Use &lt;b&gt;SQLite&lt;/b&gt;")
    expect(prompt).toContain("Done: &lt;/kunkodo-report&gt; &amp; more")
    // Only the prompt's own element closes it.
    expect(prompt.match(/<\/kunkodo-report>/g)).toHaveLength(1)
    expect(prompt).toContain("Always show me new dependencies.")
    expect(prompt).toContain('<kunkodo-diff from="aaa" to="bbb">\n\n+added\n')
    expect(prompt).toContain("since it started")
    expect(prompt).not.toContain("CDATA")
  })

  it("says when there are no decisions, no rules, no tool calls or no diff", () => {
    const prompt = checkerPrompt({
      ...input,
      decisions: [],
      rules: " ",
      sincePrevious: true,
      diff: { type: "unavailable", reason: "the Agent Manager has no snapshot." }
    })
    expect(prompt).toContain("The session wrote no decisions since its previous report.")
    expect(prompt).toContain("The engineer gave no rules of their own.")
    expect(prompt).toContain("logged no tool calls of the session since its previous report")
    expect(prompt).toContain(
      "There is no diff since its previous report: the Agent Manager has no snapshot."
    )
  })

  it("cuts a long diff at a line, and says how much is left out", () => {
    const line = "+x".padEnd(99, "x") + "\n"
    const text = line.repeat(maxDiffLength / 100 + 10)
    const prompt = checkerPrompt({ ...input, diff: { type: "diff", from: "a", to: "b", text } })
    expect(prompt).toContain("The diff is cut there:")
    expect(prompt.length).toBeLessThan(maxDiffLength + 10_000)
    expect(bounded("one\ntwo\nthree", 9)).toEqual({ text: "one\ntwo", cut: 6 })
    expect(bounded("short", 9)).toEqual({ text: "short", cut: 0 })
  })

  it("gathers each tool call from the log, in the order they began", () => {
    const calls = toolCallsOf([
      update(1, {
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make("one"),
        name: "Bash",
        title: "npm install left-pad",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "npm install left-pad" }
      }),
      update(2, {
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make("two"),
        name: "Edit",
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "diff",
            changes: [{ operation: "modify", path: "/repo/package.json" }]
          }
        ]
      }),
      update(3, {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: ToolCallId.make("one"),
        content: { type: "content", content: { type: "text", text: "added 1 package" } }
      }),
      update(4, {
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make("one"),
        status: "completed"
      }),
      update(5, {
        sessionUpdate: "agent_message_chunk",
        messageId: "m" as never,
        content: { type: "text", text: "I installed nothing." }
      })
    ])
    expect(calls).toEqual([
      '- npm install left-pad (Bash, execute, completed)\n  input: {"command":"npm install left-pad"}\n  output: added 1 package',
      "- Edit (Edit, edit, completed)\n  output: modify /repo/package.json"
    ])
  })
})
