import { describe, expect, it } from "vitest"
import { UserMessageId } from "./Ids.ts"
import {
  droppedPromptsNotice,
  isDroppedPromptsNotice,
  isUnreadablePromptNotice,
  unreadablePromptNotice
} from "./PromptQueueNotices.ts"

const ids = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    UserMessageId.make(`01a28002-0000-7000-8000-00000000000${i}`)
  )

describe("prompt queue notices", () => {
  it("recognizes the current and historical logged drop notices", () => {
    expect(droppedPromptsNotice(ids(1)).title).toBe("1 waiting prompt was dropped")
    expect(droppedPromptsNotice(ids(2)).title).toBe("2 waiting prompts were dropped")
    expect(isDroppedPromptsNotice(droppedPromptsNotice(ids(1)))).toBe(true)
    expect(isDroppedPromptsNotice(droppedPromptsNotice(ids(2)))).toBe(true)
    expect(isDroppedPromptsNotice({ ...droppedPromptsNotice(ids(2)), severity: "warning" })).toBe(
      false
    )
    expect(
      isDroppedPromptsNotice({
        ...droppedPromptsNotice(ids(2)),
        title: "2 waiting prompts could not be dropped"
      })
    ).toBe(false)
    expect(droppedPromptsNotice(ids(2)).droppedMessageIds).toEqual(ids(2))
    expect(
      isDroppedPromptsNotice({
        sessionUpdate: "notice",
        severity: "info",
        title: "3 waiting prompts were dropped"
      })
    ).toBe(true)
    expect(isUnreadablePromptNotice(unreadablePromptNotice)).toBe(true)
    expect(isUnreadablePromptNotice({ ...unreadablePromptNotice, severity: "info" })).toBe(false)
  })
})
