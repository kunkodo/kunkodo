import type { PermissionEntry, QuestionEntry, ToolCallEntry } from "@kunkodo/client"
import type { PermissionRequestId, QuestionRequestId, ToolCallId } from "@kunkodo/protocol"
import { now, sessionId } from "./fixtures.ts"

export const stamp = (id: string, cursor = 1) => ({
  id,
  cursor,
  through: cursor,
  timestamp: now,
  updatedAt: now
})

export const callId = "tool-call" as ToolCallId
export const patch =
  "diff --git /project/src/config.ts /project/src/config.ts\n--- /project/src/config.ts\n+++ /project/src/config.ts\n@@ -1 +1 @@\n-export const color = 'red'\n+export const color = 'blue'\n"

export const tool = (fields: Partial<ToolCallEntry> = {}): ToolCallEntry => ({
  ...stamp("tool"),
  type: "tool_call",
  toolCallId: callId,
  name: "shell",
  kind: "execute",
  title: "Run the tests",
  status: "completed",
  rawInput: { command: "pnpm test", cwd: "/projects/kunkodo" },
  content: [{ type: "content", content: { type: "text", text: "12 tests passed" } }],
  ...fields
})

export const permission: PermissionEntry = {
  ...stamp("permission", 2),
  type: "permission",
  request: {
    id: "approval" as PermissionRequestId,
    sessionId: sessionId(1),
    title: "Run tests?",
    subject: {
      type: "tool_call",
      toolCall: { toolCallId: callId, name: "Bash", rawInput: { command: "pnpm test" } }
    },
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "always", kind: "allow_always", name: "Always allow tests" },
      { optionId: "no", kind: "reject_once", name: "Deny once" },
      { optionId: "never", kind: "reject_always", name: "Always deny tests" },
      { optionId: "future", kind: "custom", name: "Ask another reviewer" }
    ]
  }
}

export const question: QuestionEntry = {
  ...stamp("question", 3),
  type: "question",
  request: {
    id: "color" as QuestionRequestId,
    sessionId: sessionId(1),
    toolCallId: callId,
    questions: [
      {
        header: "Color",
        question: "Which color?",
        options: [
          { label: "Red", description: "Warm" },
          { label: "Blue", description: "Cool" }
        ],
        multiSelect: false,
        allowOther: true
      }
    ]
  }
}
