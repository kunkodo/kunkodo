import { assert, describe, it } from "@effect/vitest"
import { ClientManagerHealthRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import { RpcTest } from "effect/rpc"
import packageJson from "../package.json" with { type: "json" }
import { RpcHandlersLive } from "./RpcHandlers.ts"

describe("Agent Manager RPC handlers", () => {
  it.effect("Health reports ok and the package version", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientManagerHealthRpcs)
      assert.deepStrictEqual(yield* client.Health(), {
        status: "ok",
        version: packageJson.version
      })
    }).pipe(Effect.provide(RpcHandlersLive))
  )
})
