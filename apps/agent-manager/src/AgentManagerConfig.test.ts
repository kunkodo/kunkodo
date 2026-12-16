import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer } from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"

const read = (env: Record<string, string>) =>
  AgentManagerConfig.pipe(
    Effect.provide(
      AgentManagerConfig.layer.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        Layer.provide(NodeServices.layer)
      )
    )
  )

const allowing = (origins: string) => read({ KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS: origins })

describe("AgentManagerConfig", () => {
  it.effect("allows no other origins unless told to", () =>
    Effect.gen(function* () {
      const config = yield* read({ KUNKODO_DATA_DIR: "/data" })
      assert.deepStrictEqual(config, {
        port: 7420,
        allowedOrigins: [],
        dataDir: "/data/agent-manager"
      })
      assert.deepStrictEqual((yield* allowing("")).allowedOrigins, [])
    })
  )

  it.effect("reads the port", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* read({ KUNKODO_AGENT_MANAGER_PORT: "8000" })).port, 8000)
    })
  )

  it.effect("reads a list of origins", () =>
    Effect.gen(function* () {
      const { allowedOrigins } = yield* allowing("http://localhost:5173,kunkodo://app")
      assert.deepStrictEqual(allowedOrigins, ["http://localhost:5173", "kunkodo://app"])
    })
  )

  it.effect("refuses to start with one that could never match, or that names no page", () =>
    Effect.gen(function* () {
      for (const origin of [
        "null",
        "file://",
        "file:///Users/me/page.html",
        "*",
        "localhost:5173",
        "http://localhost:5173/",
        "http://LOCALHOST:5173",
        "http://localhost:5173, http://localhost:5174"
      ]) {
        const error = yield* allowing(origin).pipe(Effect.flip)
        assert.match(String(error), /an origin such as/, origin)
      }
    })
  )
})
