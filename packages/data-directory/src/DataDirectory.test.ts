import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { platform } from "node:process"
import { dataDirectory, defaultDataRoot } from "./DataDirectory.ts"

const withEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))

describe("dataDirectory", () => {
  it.effect("puts each service in its own folder under KUNKODO_DATA_DIR", () =>
    Effect.gen(function* () {
      const env = { KUNKODO_DATA_DIR: join("/tmp", "kunkodo-test") }
      const agentManager = yield* dataDirectory("agent-manager").pipe(withEnv(env))
      const coordinator = yield* dataDirectory("workstream-coordinator").pipe(withEnv(env))
      assert.strictEqual(agentManager, join("/tmp", "kunkodo-test", "agent-manager"))
      assert.strictEqual(coordinator, join("/tmp", "kunkodo-test", "workstream-coordinator"))
    })
  )

  it.effect("defaults to the OS app-data location", () =>
    Effect.gen(function* () {
      const dir = yield* dataDirectory("agent-manager").pipe(withEnv({}))
      assert.strictEqual(dir, join(defaultDataRoot(), "agent-manager"))
    })
  )

  it.runIf(platform === "darwin")("is under Application Support on macOS", () => {
    assert.strictEqual(
      defaultDataRoot(),
      join(homedir(), "Library", "Application Support", "Kunkodo")
    )
  })

  it.runIf(platform === "linux")("is lowercase under the XDG data home on Linux", () => {
    assert.match(defaultDataRoot(), /[/\\]kunkodo$/)
  })
})
