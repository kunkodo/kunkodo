import type { Notice } from "@kunkodo/ui"
import { describe, expect, it } from "vitest"
import { cacheSchemaVersion } from "../shared/collections.ts"
import { channels } from "../shared/channels.ts"
import { fakeIpcMain } from "../test/FakeIpcMain.ts"
import { fromAppOnly, registerDesktopIpc } from "./DesktopIpc.ts"

const app = "kunkodo://app/"
const others = ["https://example.com/", "file:///index.html", "kunkodo://elsewhere/", "null"]

const registered = (
  pickFolder: () => Promise<string | undefined> = () =>
    Promise.resolve("/Users/engineer/code/kunkodo")
) => {
  const fake = fakeIpcMain()
  const notices: Array<Notice> = []
  const badges: Array<number> = []
  const opened: string[] = []
  const copied: string[] = []
  let starts = 0
  let coordinatorStarts = 0
  let coordinatorReads = 0
  const dispose = registerDesktopIpc(fake.ipc, {
    startAgentManager: async () => {
      starts++
    },
    startCoordinator: async () => {
      coordinatorStarts++
    },
    clientToken: () => Promise.resolve("the-token"),
    coordinatorToken: async () => `coordinator-${++coordinatorReads}`,
    coordinatorAddress: async () => ({ url: "http://127.0.0.1:7430" }),
    joinCoordinator: async () => ({ status: "refused", reason: "refused" }),
    leaveCoordinator: async () => ({ status: "done", value: undefined }),
    localWorkstreams: async () => ({ status: "done", value: { workstreams: [] } }),
    importWorkstream: async (workstreamId) => ({
      status: "done",
      value: { workstreamId, cursor: 1, sessions: [], workflows: [] }
    }),
    coordinatorStatus: () => ({ state: "running", version: "0.2.0" }),
    status: () => ({ state: "running", version: "1.0.0" }),
    notify: (notice) => notices.push(notice),
    setBadge: (count) => badges.push(count),
    pickFolder,
    openExternal: async (url) => {
      opened.push(url)
    },
    copyText: (text) => {
      copied.push(text)
    }
  })
  return {
    ...fake,
    notices,
    badges,
    opened,
    copied,
    dispose,
    starts: () => starts,
    coordinatorStarts: () => coordinatorStarts
  }
}

describe("registerDesktopIpc", () => {
  it("returns a typed join refusal to the app’s page", async () => {
    const { invoke } = registered()
    expect(
      await invoke(app, channels.joinCoordinator, {
        url: "https://team.example",
        code: "abcdefghijklmnopqrstuv"
      })
    ).toEqual({ status: "refused", reason: "refused" })
  })

  it("answers the app's page", async () => {
    const { invoke, send, notices, badges } = registered()
    expect(await invoke(app, channels.clientToken)).toBe("the-token")
    expect(await invoke(app, channels.coordinatorToken)).toBe("coordinator-1")
    expect(await invoke(app, channels.coordinatorToken)).toBe("coordinator-2")
    expect(await invoke(app, channels.coordinatorStatus)).toEqual({
      state: "running",
      version: "0.2.0"
    })
    expect(await invoke(app, channels.agentManagerStatus)).toEqual({
      state: "running",
      version: "1.0.0"
    })
    expect(await invoke(app, channels.pickFolder)).toBe("/Users/engineer/code/kunkodo")
    send(app, channels.notify, {
      title: "Needs input",
      body: "Session 1",
      sessionId: "01a28001-0000-7000-8000-000000000001"
    })
    send(app, channels.notify, { title: "Done", body: "The turn ended." })
    send(app, channels.setBadge, 3)
    expect(notices).toEqual([
      {
        title: "Needs input",
        body: "Session 1",
        sessionId: "01a28001-0000-7000-8000-000000000001"
      },
      { title: "Done", body: "The turn ended." }
    ])
    expect(badges).toEqual([3])
  })

  it("answers no other page", async () => {
    const { invoke, send, notices, badges } = registered()
    for (const url of others) {
      await expect(invoke(url, channels.clientToken)).rejects.toThrow("Only the app's own page")
      await expect(invoke(url, channels.coordinatorToken)).rejects.toThrow(
        "Only the app's own page"
      )
      await expect(invoke(url, channels.coordinatorStatus)).rejects.toThrow(
        "Only the app's own page"
      )
      await expect(invoke(url, channels.agentManagerStatus)).rejects.toThrow(
        "Only the app's own page"
      )
      await expect(invoke(url, channels.pickFolder)).rejects.toThrow("Only the app's own page")
      send(url, channels.notify, { title: "Phish", body: "" })
      send(url, channels.setBadge, 1)
    }
    expect(notices).toEqual([])
    expect(badges).toEqual([])
  })

  it("refuses foreign frames and bad arguments on the move channels", async () => {
    const { invoke } = registered()
    for (const [channel, message] of [
      [channels.coordinatorAddress, "This call takes no arguments"],
      [channels.leaveCoordinator, "This call takes no arguments"],
      [channels.localWorkstreams, "This call takes no arguments"]
    ] as const) {
      for (const url of others)
        await expect(invoke(url, channel)).rejects.toThrow("Only the app's own page")
      await expect(invoke(app, channel, false)).rejects.toThrow(message)
    }
    for (const channel of [channels.joinCoordinator, channels.importWorkstream]) {
      for (const url of others)
        await expect(invoke(url, channel)).rejects.toThrow("Only the app's own page")
      expect(await invoke(app, channel, false)).toEqual({
        status: "refused",
        reason: "invalid_input"
      })
    }
  })

  it("drops what is not of the shape the preload sends", () => {
    const { send, notices, badges } = registered()
    for (const notice of [
      undefined,
      "text",
      { title: "", body: "" },
      { title: "x".repeat(201), body: "" },
      { title: "t", body: 1 },
      { title: "t", body: "b", sessionId: "not-a-session" },
      { title: "t", body: "b", extra: { toString: () => "x" } }
    ])
      send(app, channels.notify, notice)
    for (const count of [-1, 1.5, "2", Number.NaN, 100_000]) send(app, channels.setBadge, count)
    // An extra key is dropped, not passed on.
    expect(notices).toEqual([{ title: "t", body: "b" }])
    expect(badges).toEqual([])
  })

  it("gives the page only an absolute path from the folder dialog", async () => {
    const cancelled = registered(() => Promise.resolve(undefined))
    expect(await cancelled.invoke(app, channels.pickFolder)).toBeUndefined()
    const relative = registered(() => Promise.resolve("relative/path"))
    expect(await relative.invoke(app, channels.pickFolder)).toBeUndefined()
  })

  it("opens only validated web addresses from the app page", async () => {
    const { invoke, opened } = registered()
    await invoke(app, channels.openExternal, "HTTPS://EXAMPLE.COM/notes")
    await invoke(app, channels.openExternal, "http://example.test")
    for (const url of [
      "file:///tmp/a",
      "javascript:void(0)",
      "/notes",
      "https://alice@example.test",
      "https://?",
      "https://example.test/" + "a".repeat(2081),
      { href: "https://example.test" }
    ]) {
      await expect(invoke(app, channels.openExternal, url)).rejects.toThrow("Only HTTP and HTTPS")
    }
    for (const page of others) {
      await expect(invoke(page, channels.openExternal, "https://example.test")).rejects.toThrow(
        "Only the app"
      )
    }
    expect(opened).toEqual(["https://example.com/notes", "http://example.test/"])
  })

  it("writes bounded text only from the app page", async () => {
    const { invoke, copied } = registered()
    await invoke(app, channels.copyText, "one\ntwo")
    for (const input of ["a".repeat(65_537), ["text"], null]) {
      await expect(invoke(app, channels.copyText, input)).rejects.toThrow("Clipboard text")
    }
    for (const page of others) {
      await expect(invoke(page, channels.copyText, "wrong sender")).rejects.toThrow("Only the app")
    }
    expect(copied).toEqual(["one\ntwo"])
  })

  it("starts the Agent Manager when the app's page asks, and for no other page", async () => {
    const { invoke, starts } = registered()
    for (const url of others)
      await expect(invoke(url, channels.startAgentManager)).rejects.toThrow(
        "Only the app's own page"
      )
    expect(starts()).toBe(0)
    // What it takes is nothing: whatever comes with the request is ignored.
    await invoke(app, channels.startAgentManager, "--inspect")
    expect(starts()).toBe(1)
  })

  it("starts the Workstream Coordinator when the app's page asks, and for no other page", async () => {
    const { invoke, coordinatorStarts } = registered()
    for (const url of others)
      await expect(invoke(url, channels.startCoordinator)).rejects.toThrow(
        "Only the app's own page"
      )
    expect(coordinatorStarts()).toBe(0)
    await invoke(app, channels.startCoordinator, "--inspect")
    expect(coordinatorStarts()).toBe(1)
  })

  it("takes everything back when disposed", () => {
    const { channels: registeredChannels, dispose } = registered()
    expect(registeredChannels()).toHaveLength(16)
    dispose()
    expect(registeredChannels()).toEqual([])
  })
})

const handled = () => {
  const fake = fakeIpcMain()
  fromAppOnly(fake.ipc).handle(channels.persistence, (_event, request) => Promise.resolve(request))
  return fake
}

describe("fromAppOnly", () => {
  const session = "transcript:01a27717-87aa-77b9-b018-a0168c7e899e"

  it("passes on the app's page's requests about its collections", async () => {
    const { invoke } = handled()
    for (const collectionId of [
      "projects",
      "sessions",
      session,
      "workstreams",
      "workstream-entries",
      "session-attachments",
      "subscriptions",
      "events",
      "forge-items",
      "workflow-versions",
      "workflow-enablements",
      "workflow-runs"
    ]) {
      const request = {
        v: 6,
        collectionId,
        resolution: { mode: "sync-present", schemaVersion: cacheSchemaVersion }
      }
      expect(await invoke(app, channels.persistence, request)).toEqual(request)
    }
    expect(await invoke(app, channels.persistence, { collectionId: "sessions" })).toEqual({
      collectionId: "sessions"
    })
  })

  it("refuses other pages, other collections, and another mode or cache version", async () => {
    const { invoke } = handled()
    await expect(
      invoke(others[0]!, channels.persistence, { collectionId: "sessions" })
    ).rejects.toThrow("Only the app's own page")
    for (const request of [
      { collectionId: "other" },
      { collectionId: "transcript:../../x" },
      { collectionId: `${session}x` },
      { collectionId: 7 },
      "sessions",
      { collectionId: "sessions", resolution: { mode: "sync-absent" } },
      {
        collectionId: "sessions",
        resolution: { mode: "sync-present", schemaVersion: cacheSchemaVersion - 1 }
      }
    ])
      await expect(invoke(app, channels.persistence, request)).rejects.toThrow(
        "The app keeps no such collection"
      )
  })
})
