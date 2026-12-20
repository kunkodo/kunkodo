import type { CheckerSettings, CheckerSettingsChange } from "@kunkodo/protocol"
import { expect, it, vi } from "vitest"
import { checkerSettingsClient } from "./CheckerSettingsClient.ts"

const defaults: CheckerSettings = { enabled: false, rules: "" }

it("serializes patches and keeps older reads and saves from replacing the latest edit", async () => {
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
    save: { status: "saving", input: { idempotencyKey: "b" } }
  })
  expect(client.checkerSettings.getSnapshot().settings).toBeUndefined()
  second.resolve({ enabled: true, rules: "My rules" })
  await b
  expect(set.mock.calls).toEqual([[{ enabled: true }], [{ agent: null, rules: "My rules" }]])
  expect(client.checkerSettings.getSnapshot().settings).toEqual({
    enabled: true,
    rules: "My rules"
  })
  expect(client.retryCheckerSettings("a")).toBeUndefined()
  await client.setCheckerSettings({ idempotencyKey: "a", change: { enabled: true } })
  expect(set).toHaveBeenCalledTimes(2)
})

it("keeps a lost save separate from failure and retries only its original fields", async () => {
  const set = vi
    .fn<(change: CheckerSettingsChange) => Promise<CheckerSettings>>()
    .mockRejectedValueOnce(new Error("Lost response"))
    .mockResolvedValueOnce({ ...defaults, model: "chosen" })
  const client = checkerSettingsClient(async () => defaults, set)
  await client.getCheckerSettings()
  const change = { model: "chosen" }
  const pending = client.setCheckerSettings({ idempotencyKey: "save", change })
  change.model = "next draft"
  expect(await pending).toMatchObject({ status: "sent-but-unconfirmed" })
  expect(client.checkerSettings.getSnapshot().settings).toEqual(defaults)
  expect(await client.retryCheckerSettings("save")).toMatchObject({ status: "confirmed" })
  expect(set.mock.calls).toEqual([[{ model: "chosen" }], [{ model: "chosen" }]])
  await expect(client.setCheckerSettings({ idempotencyKey: "save", change })).rejects.toMatchObject(
    {
      _tag: "CheckerSettingsKeyReused"
    }
  )
})
