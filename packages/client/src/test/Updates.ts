import {
  MessageId,
  PermissionRequestId,
  QuestionRequestId,
  SessionId,
  ToolCallId,
  UserMessageId,
  type SessionUpdate,
  type SessionUpdateEnvelope,
  type PermissionRequest,
  type QuestionRequest
} from "@kunkodo/protocol"

export const sessionId = SessionId.make("01960000-1111-7111-8111-111111111111")
export const userId = UserMessageId.make("01960000-1111-7111-8111-111111111113")
export const toolCallId = ToolCallId.make("edit")
export const messageId = MessageId.make("answer")
export const text = (value: string) => ({ type: "text", text: value }) as const
export const piece = (value: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  messageId,
  content: text(value)
})
export const output = (value: string): SessionUpdate => ({
  sessionUpdate: "tool_call_content_chunk",
  toolCallId,
  content: { type: "content", content: text(value) }
})
export const idle: SessionUpdate = {
  sessionUpdate: "state_update",
  state: "idle",
  stopReason: "end_turn"
}
export const permission: PermissionRequest = {
  id: PermissionRequestId.make("01960000-1111-7111-8111-111111111114"),
  sessionId,
  title: "Review plan",
  subject: { type: "tool_call", toolCall: { toolCallId, title: "ExitPlanMode" } },
  options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }]
}
export const question: QuestionRequest = {
  id: QuestionRequestId.make("01960000-1111-7111-8111-111111111115"),
  sessionId,
  toolCallId: ToolCallId.make("ask"),
  questions: [
    {
      header: "Files",
      question: "Which?",
      options: [{ label: "A", description: "First", preview: "a" }],
      allowOther: true,
      multiSelect: true
    }
  ]
}
export const event = (cursor: number, update: SessionUpdate): SessionUpdateEnvelope => ({
  cursor,
  timestamp: cursor * 10,
  update
})
