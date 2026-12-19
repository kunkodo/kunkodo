import { assert, describe, it } from "@effect/vitest"
import { defaultDataRoot } from "@kunkodo/data-directory"
import { ConfigProvider, Effect, Layer } from "effect"
import { join, resolve } from "node:path"
import { DesktopConfig, type LocalService, unpacked } from "./DesktopConfig.ts"

const facts = { program: "/app/agent-manager/main.js", bundledVersion: "1.2.3" }

const read = (packaged: boolean, env: Record<string, string>, service?: LocalService) =>
  DesktopConfig.pipe(
    Effect.provide(
      DesktopConfig.layer({ ...facts, packaged }, service).pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
      )
    )
  )

describe("DesktopConfig", () => {
  it.effect("keeps everything under KUNKODO_DATA_DIR, on the port it is given", () =>
    Effect.gen(function* () {
      const config = yield* read(true, {
        KUNKODO_DATA_DIR: "/tmp/kunkodo",
        KUNKODO_AGENT_MANAGER_PORT: "17420",
        KUNKODO_COORDINATOR_PORT: "17430"
      })
      assert.deepStrictEqual(config, {
        ...facts,
        packaged: true,
        dataRoot: "/tmp/kunkodo",
        service: "agent-manager",
        coordinatorPort: 17430,
        serviceDir: "/tmp/kunkodo/agent-manager",
        desktopDir: "/tmp/kunkodo/desktop",
        logFile: "/tmp/kunkodo/agent-manager/agent-manager.log",
        cacheFile: "/tmp/kunkodo/desktop/collections.sqlite",
        port: 17420,
        url: "http://127.0.0.1:17420"
      })
    })
  )

  it.effect("configures the Coordinator independently of the Agent Manager port", () =>
    Effect.gen(function* () {
      const config = yield* read(
        false,
        {
          KUNKODO_DATA_DIR: "/tmp/kunkodo",
          KUNKODO_AGENT_MANAGER_PORT: "invalid",
          KUNKODO_COORDINATOR_PORT: "17431"
        },
        "workstream-coordinator"
      )
      assert.strictEqual(config.service, "workstream-coordinator")
      assert.strictEqual(config.serviceDir, "/tmp/kunkodo/workstream-coordinator")
      assert.strictEqual(
        config.logFile,
        "/tmp/kunkodo/workstream-coordinator/workstream-coordinator.log"
      )
      assert.strictEqual(config.port, 17431)
      assert.strictEqual(config.coordinatorPort, 17431)
      assert.strictEqual(config.url, "http://127.0.0.1:17431")
      assert.strictEqual((yield* read(true, {}, "workstream-coordinator")).port, 7430)
      assert.strictEqual((yield* read(false, {}, "workstream-coordinator")).port, 7431)
    })
  )

  it.effect("defaults to the engineer's data and port only when packaged", () =>
    Effect.gen(function* () {
      const installed = yield* read(true, {})
      assert.strictEqual(installed.dataRoot, defaultDataRoot())
      assert.strictEqual(installed.port, 7420)
      assert.strictEqual(installed.coordinatorPort, 7430)
      const development = yield* read(false, {})
      assert.strictEqual(development.dataRoot, `${defaultDataRoot()}-development`)
      assert.strictEqual(development.port, 7421)
      assert.strictEqual(development.coordinatorPort, 7431)
    })
  )

  it.effect("refuses a port that is no port", () =>
    Effect.gen(function* () {
      const error = yield* read(true, { KUNKODO_AGENT_MANAGER_PORT: "seventy" }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "ConfigError")
    })
  )

  it.effect("makes a relative KUNKODO_DATA_DIR absolute, once", () =>
    Effect.gen(function* () {
      const config = yield* read(true, { KUNKODO_DATA_DIR: "relative/data" })
      assert.strictEqual(config.dataRoot, resolve("relative/data"))
      assert.strictEqual(config.serviceDir, join(resolve("relative/data"), "agent-manager"))
    })
  )

  it("looks for the Agent Manager in the unpacked archive, by the archive's folder alone", () => {
    assert.strictEqual(
      unpacked("/Applications/Kunkodo.app/Contents/Resources/app.asar/out/agent-manager/main.js"),
      "/Applications/Kunkodo.app/Contents/Resources/app.asar.unpacked/out/agent-manager/main.js"
    )
    assert.strictEqual(
      unpacked("/home/me/my.app.asar.d/out/main.js"),
      "/home/me/my.app.asar.d/out/main.js"
    )
    assert.strictEqual(
      unpacked("/repo/apps/desktop/out/agent-manager/main.js"),
      "/repo/apps/desktop/out/agent-manager/main.js"
    )
  })
})
