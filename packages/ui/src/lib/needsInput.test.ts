import { describe, expect, it } from "vitest"
import { now, projectId, session, sessionId } from "../test/fixtures.ts"
import { type InboxAlerts, NeedsInputAlerts } from "./needsInput.ts"

const names = (id: string) => (id === projectId(1) ? "kunkodo" : undefined)

/** A watcher that knows the name of project 1 only. */
const alerts = () => {
  const watcher = new NeedsInputAlerts()
  return {
    update: (sessions: Parameters<NeedsInputAlerts["update"]>[0]) => watcher.update(sessions, names)
  }
}

const item = (id: string, decisions = 1) => ({
  id,
  sessionId: sessionId(1),
  workstreamId: "workstream-1",
  decisions: Array.from({ length: decisions }, () => ({}))
})
const inbox = (items: ReturnType<typeof item>[], live = true) =>
  ({
    items,
    live,
    from: () => "Session 1 in Core"
  }) as unknown as InboxAlerts

describe("NeedsInputAlerts", () => {
  it("sets the badge from the first list without announcing what already waits", () => {
    const watcher = alerts()
    expect(watcher.update([session(1, { state: "requires_action" }), session(2)])).toEqual({
      badge: 1,
      notices: []
    })
  })

  it("announces a session that comes to need input, once, for either agent", () => {
    const watcher = alerts()
    watcher.update([session(1, { state: "running" }), session(2, { agent: "codex" })])
    expect(
      watcher.update([
        session(1, { state: "requires_action", pendingPermissions: 1 }),
        session(2, { agent: "codex", pendingQuestions: 1, projectId: projectId(5) })
      ])
    ).toEqual({
      badge: 2,
      notices: [
        { title: "Claude needs input", body: "Session 1 (kunkodo)", sessionId: sessionId(1) },
        { title: "Codex needs input", body: "Session 2", sessionId: sessionId(2) }
      ]
    })
    // Still waiting: neither the badge nor a notice again.
    expect(
      watcher.update([
        session(1, { state: "requires_action", pendingPermissions: 2 }),
        session(2, { agent: "codex", pendingQuestions: 1 })
      ])
    ).toEqual({ notices: [] })
  })

  it("clears the badge once answered or closed, and announces a second need", () => {
    const watcher = alerts()
    watcher.update([session(1)])
    watcher.update([session(1, { state: "requires_action" })])
    expect(watcher.update([session(1, { state: "running" })])).toEqual({
      badge: 0,
      notices: []
    })
    expect(watcher.update([session(1, { state: "requires_action" })]).notices).toHaveLength(1)
    expect(watcher.update([session(1, { state: "requires_action", closedAt: now })])).toEqual({
      badge: 0,
      notices: []
    })
  })

  it("names an untitled session", () => {
    const watcher = alerts()
    watcher.update([])
    const { title: _, ...untitled } = session(3, { state: "requires_action" })
    expect(watcher.update([untitled]).notices).toEqual([
      { title: "Claude needs input", body: "Untitled session (kunkodo)", sessionId: sessionId(3) }
    ])
  })

  it("cuts a long title to what the desktop shell takes", () => {
    const watcher = alerts()
    watcher.update([])
    const [notice] = watcher.update([
      session(1, { state: "requires_action", title: "x".repeat(2000) })
    ]).notices
    expect(notice!.body).toHaveLength(1000)
    expect(notice!.body.endsWith("…")).toBe(true)
  })

  describe("with the inbox", () => {
    it("counts decision items in the badge, from the cache too, and announces none of the first", () => {
      const inboxAlerts = new NeedsInputAlerts()
      expect(
        inboxAlerts.update(
          [session(1, { state: "requires_action" })],
          names,
          inbox([item("a")], false)
        )
      ).toEqual({
        badge: 2,
        notices: []
      })
      // The first live inbox only sets what is already known.
      expect(inboxAlerts.update([], names, inbox([item("a"), item("b"), item("c")]))).toEqual({
        badge: 3,
        notices: []
      })
    })

    it("announces an item that comes to the live inbox, once", () => {
      const inboxAlerts = new NeedsInputAlerts()
      inboxAlerts.update([], names, inbox([item("a")]))
      expect(inboxAlerts.update([], names, inbox([item("a"), item("b", 2)]))).toEqual({
        badge: 2,
        notices: [
          { title: "Decisions to review", body: "2 decisions to review, from Session 1 in Core" }
        ]
      })
      expect(inboxAlerts.update([], names, inbox([item("a"), item("b", 2)]))).toEqual({
        notices: []
      })
    })

    it("announces nothing from the cache, and keeps what it knew for the log's return", () => {
      const inboxAlerts = new NeedsInputAlerts()
      inboxAlerts.update([], names, inbox([item("a")]))
      expect(inboxAlerts.update([], names, inbox([item("a"), item("b")], false)).notices).toEqual(
        []
      )
      expect(inboxAlerts.update([], names, inbox([item("a"), item("b")])).notices).toHaveLength(1)
    })

    it("follows the inbox while the session list is not read, each from its own baseline", () => {
      const inboxAlerts = new NeedsInputAlerts()
      expect(inboxAlerts.update(undefined, names, inbox([item("a")]))).toEqual({
        badge: 1,
        notices: []
      })
      expect(
        inboxAlerts.update(undefined, names, inbox([item("a"), item("b")])).notices
      ).toHaveLength(1)
      // The list read at last: its own first list announces nothing.
      expect(
        inboxAlerts.update(
          [session(1, { state: "requires_action" })],
          names,
          inbox([item("a"), item("b")])
        )
      ).toEqual({ badge: 3, notices: [] })
    })
  })
})
