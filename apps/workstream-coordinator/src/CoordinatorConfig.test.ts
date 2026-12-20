import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer } from "effect"
import { userInfo } from "node:os"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"

const read = (env: Record<string, string>) =>
  CoordinatorConfig.pipe(
    Effect.provide(
      CoordinatorConfig.layer.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        Layer.provide(NodeServices.layer)
      )
    )
  )

it.effect("reads the local port, origin allowlist, data directory and engineer", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* read({ KUNKODO_DATA_DIR: "/data" }), {
      port: 7430,
      allowedOrigins: [],
      dataDir: "/data/workstream-coordinator",
      engineerName: userInfo().username
    })
    assert.deepStrictEqual(
      yield* read({
        KUNKODO_DATA_DIR: "/elsewhere",
        KUNKODO_COORDINATOR_PORT: "7431",
        KUNKODO_COORDINATOR_ALLOWED_ORIGINS: "https://client.example,kunkodo://app",
        KUNKODO_ENGINEER_NAME: "Ada Lovelace"
      }),
      {
        port: 7431,
        allowedOrigins: ["https://client.example", "kunkodo://app"],
        dataDir: "/elsewhere/workstream-coordinator",
        engineerName: "Ada Lovelace"
      }
    )
  })
)

it.effect("cannot allow an opaque origin or a local file", () =>
  Effect.gen(function* () {
    for (const origin of ["null", "file://", "file:///Users/me/page.html"]) {
      const error = yield* read({ KUNKODO_COORDINATOR_ALLOWED_ORIGINS: origin }).pipe(Effect.flip)
      assert.match(String(error), /an origin such as/, origin)
    }
  })
)

it.effect("takes an empty engineer name as none", () =>
  Effect.gen(function* () {
    const config = yield* read({ KUNKODO_DATA_DIR: "/data", KUNKODO_ENGINEER_NAME: "" })
    assert.strictEqual(config.engineerName, userInfo().username)
  })
)
