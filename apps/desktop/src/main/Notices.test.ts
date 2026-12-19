import { describe, expect, it } from "vitest"
import { noticesFor } from "./Notices.ts"

const host = (focused: boolean) => {
  const shown: Array<{ title: string; body: string }> = []
  const clicks: Array<() => void> = []
  const opened: Array<string | undefined> = []
  const notify = noticesFor({
    windowFocused: () => focused,
    show: (notice, onClick) => {
      shown.push({ ...notice })
      clicks.push(onClick)
    },
    open: (sessionId) => opened.push(sessionId)
  })
  return { notify, shown, clicks, opened }
}

const sessionId = "01a28001-0000-7000-8000-000000000001"

describe("noticesFor", () => {
  it("shows a notice while the window has no focus, and opens its session on a click", () => {
    const { notify, shown, clicks, opened } = host(false)
    notify({ title: "Codex needs input", body: "Pricing table", sessionId })
    expect(shown).toEqual([{ title: "Codex needs input", body: "Pricing table" }])
    expect(opened).toEqual([])
    clicks[0]!()
    expect(opened).toEqual([sessionId])
  })

  it("shows nothing while the window has focus", () => {
    const { notify, shown } = host(true)
    notify({ title: "Claude needs input", body: "Session 1", sessionId })
    expect(shown).toEqual([])
  })

  it("only shows the window for a notice about no session", () => {
    const { notify, clicks, opened } = host(false)
    notify({ title: "Kunkodo", body: "Something" })
    clicks[0]!()
    expect(opened).toEqual([undefined])
  })
})
