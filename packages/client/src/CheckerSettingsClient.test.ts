import {
  CheckerAgentChanged,
  type CheckerSettings,
  type CheckerSettingsChange,
  StoreError
} from "@kunkodo/protocol"
import { expect, it, vi } from "vitest"
import { checkerSettingsClient } from "./CheckerSettingsClient.ts"

const defaults: CheckerSettings = { enabled: false, rules: "" }

it("keeps the last confirmed settings when a newer queued save loses its reply", async () => {
  const read = Promise.withResolvers<CheckerSettings>()
  const first = Promise.withResolvers<CheckerSettings>()
  const second = Promise.withResolvers<CheckerSettings>()
  const set = vi
    .fn<(change: CheckerSettingsChange) => Promise<CheckerSettings>>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
  const client = checkerSettingsClient(() => read.promise, set)
  const stale = client.getCheckerSettings()
  const a = client.setCheckerSettings({ idempotencyKey: "a", change: { enabled: true } })
  const b = client.setCheckerSettings({
    idempotencyKey: "b",
    change: { agent: null, rules: "My rules" }
  })
  await vi.waitFor(() => expect(set.mock.calls).toEqual([[{ enabled: true }]]))
  read.resolve(defaults)
  await stale
  first.resolve({ ...defaults, enabled: true })
  await a
  expect(client.checkerSettings.getSnapshot()).toMatchObject({
    settings: { enabled: true, rules: "" },
    save: { status: "saving", input: { idempotencyKey: "b" } }
  })
  second.reject(new Error("Lost response"))
  expect(await b).toMatchObject({ status: "sent-but-unconfirmed" })
  expect(set.mock.calls).toEqual([[{ enabled: true }], [{ agent: null, rules: "My rules" }]])
  expect(client.checkerSettings.getSnapshot().settings).toEqual({
    enabled: true,
    rules: ""
  })
  expect(client.retryCheckerSettings("a")).toBeUndefined()
  await client.setCheckerSettings({ idempotencyKey: "a", change: { enabled: true } })
  expect(set).toHaveBeenCalledTimes(2)
})

it("keeps a lost save separate from failure and retries only its original fields", async () => {
  const set = vi
    .fn<(change: CheckerSettingsChange) => Promise<CheckerSettings>>()
    .mockRejectedValueOnce(new Error("Lost response"))
    .mockRejectedValueOnce(new StoreError({ message: "Unavailable on retry" }))
    .mockResolvedValueOnce({ ...defaults, model: "chosen" })
  const client = checkerSettingsClient(async () => defaults, set)
  await client.getCheckerSettings()
  const change = { model: "chosen" }
  const pending = client.setCheckerSettings({ idempotencyKey: "save", change })
  change.model = "next draft"
  expect(await pending).toMatchObject({ status: "sent-but-unconfirmed" })
  expect(client.checkerSettings.getSnapshot().settings).toEqual(defaults)
  expect(await client.retryCheckerSettings("save")).toMatchObject({
    status: "sent-but-unconfirmed",
    cause: { message: "Unavailable on retry" }
  })
  expect(await client.retryCheckerSettings("save")).toMatchObject({ status: "confirmed" })
  expect(set.mock.calls).toEqual([
    [{ model: "chosen" }],
    [{ model: "chosen" }],
    [{ model: "chosen" }]
  ])
  await expect(client.setCheckerSettings({ idempotencyKey: "save", change })).rejects.toMatchObject(
    {
      _tag: "CheckerSettingsKeyReused"
    }
  )
})

it("skips reads while saving and reports a typed refusal as failed", async () => {
  const read = vi.fn<() => Promise<CheckerSettings>>().mockResolvedValue(defaults)
  const pending = Promise.withResolvers<CheckerSettings>()
  const client = checkerSettingsClient(read, () => pending.promise)
  await client.getCheckerSettings()
  const save = client.setCheckerSettings({ idempotencyKey: "refused", change: { enabled: true } })
  await client.getCheckerSettings()
  expect(read).toHaveBeenCalledTimes(1)
  const cause = new StoreError({ message: "Could not save" })
  pending.reject(cause)
  expect(await save).toMatchObject({ status: "failed", cause })
  expect(client.checkerSettings.getSnapshot()).toMatchObject({
    settings: defaults,
    save: { status: "failed", cause }
  })
})

it("reads again once a save settles when a read was asked for during it", async () => {
  const save = Promise.withResolvers<CheckerSettings>()
  const get = vi
    .fn<() => Promise<CheckerSettings>>()
    .mockResolvedValue({ ...defaults, rules: "From elsewhere" })
  const client = checkerSettingsClient(get, () => save.promise)
  const saving = client.setCheckerSettings({ idempotencyKey: "a", change: { enabled: true } })
  await client.getCheckerSettings()
  expect(get).not.toHaveBeenCalled()
  save.reject(new StoreError({ message: "locked" }))
  expect(await saving).toMatchObject({ status: "failed" })
  await vi.waitFor(() => expect(get).toHaveBeenCalledOnce())
  await vi.waitFor(() =>
    expect(client.checkerSettings.getSnapshot().settings?.rules).toBe("From elsewhere")
  )
})

it("marks a model refused for an agent changed elsewhere as failed, sent with its agent", async () => {
  const set = vi
    .fn<(change: CheckerSettingsChange) => Promise<CheckerSettings>>()
    .mockRejectedValue(new CheckerAgentChanged({ agent: "codex" }))
  const client = checkerSettingsClient(async () => defaults, set)
  const change = { model: "opus", expectedAgent: "claude" } as const
  expect(await client.setCheckerSettings({ idempotencyKey: "m", change })).toMatchObject({
    status: "failed",
    cause: { _tag: "CheckerAgentChanged" }
  })
  expect(set).toHaveBeenCalledWith(change)
})
