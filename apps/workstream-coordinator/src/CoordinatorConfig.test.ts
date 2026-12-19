import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer } from "effect"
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

it.effect("reads the local port, origin allowlist and data directory", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* read({ KUNKODO_DATA_DIR: "/data" }), {
      port: 7430,
      allowedOrigins: [],
      dataDir: "/data/workstream-coordinator"
    })
    assert.deepStrictEqual(
      yield* read({
        KUNKODO_DATA_DIR: "/elsewhere",
        KUNKODO_COORDINATOR_PORT: "7431",
        KUNKODO_COORDINATOR_ALLOWED_ORIGINS: "https://client.example,kunkodo://app"
      }),
      {
        port: 7431,
        allowedOrigins: ["https://client.example", "kunkodo://app"],
        dataDir: "/elsewhere/workstream-coordinator"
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
