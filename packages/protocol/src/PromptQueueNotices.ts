import type { UserMessageId } from "./Ids.ts"
import type { SessionUpdate } from "./SessionUpdate.ts"

type Notice = Extract<SessionUpdate, { sessionUpdate: "notice" }>

/** These notices also describe queue transitions when a client replays the log. */
export const unreadablePromptNotice = {
  sessionUpdate: "notice",
  severity: "error",
  title: "A waiting prompt could not be read, and was not sent"
} as const satisfies Notice

const droppedTitle = (count: number) =>
  count === 1 ? "1 waiting prompt was dropped" : `${count} waiting prompts were dropped`

/** Names the prompts it dropped: events waiting beside them stay waiting. */
export const droppedPromptsNotice = (messageIds: ReadonlyArray<UserMessageId>): Notice => ({
  sessionUpdate: "notice",
  severity: "info",
  title: droppedTitle(messageIds.length),
  droppedMessageIds: messageIds
})

export const isUnreadablePromptNotice = ({ severity, title }: Notice): boolean =>
  severity === unreadablePromptNotice.severity && title === unreadablePromptNotice.title

export const isDroppedPromptsNotice = ({ severity, title }: Notice): boolean => {
  if (severity !== "info") return false
  const count = Number(/^\d+/.exec(title)?.[0])
  return Number.isSafeInteger(count) && count > 0 && title === droppedTitle(count)
}
