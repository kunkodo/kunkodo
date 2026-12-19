import { describe, expect, it } from "vitest"
import {
  droppedPromptsNotice,
  isDroppedPromptsNotice,
  isUnreadablePromptNotice,
  unreadablePromptNotice
} from "./PromptQueueNotices.ts"

describe("prompt queue notices", () => {
  it("recognizes the current and historical logged drop notices", () => {
    expect(droppedPromptsNotice(1).title).toBe("1 waiting prompt was dropped")
    expect(droppedPromptsNotice(2).title).toBe("2 waiting prompts were dropped")
    expect(isDroppedPromptsNotice(droppedPromptsNotice(1))).toBe(true)
    expect(isDroppedPromptsNotice(droppedPromptsNotice(2))).toBe(true)
    expect(isDroppedPromptsNotice({ ...droppedPromptsNotice(2), severity: "warning" })).toBe(false)
    expect(
      isDroppedPromptsNotice({
        ...droppedPromptsNotice(2),
        title: "2 waiting prompts could not be dropped"
      })
    ).toBe(false)
    expect(isUnreadablePromptNotice(unreadablePromptNotice)).toBe(true)
    expect(isUnreadablePromptNotice({ ...unreadablePromptNotice, severity: "info" })).toBe(false)
  })
})
