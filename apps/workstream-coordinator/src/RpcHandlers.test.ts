import { assert, describe, it } from "@effect/vitest"
import { ClientCoordinatorRpcs, ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import { RpcTest } from "effect/rpc"
import packageJson from "../package.json" with { type: "json" }
import { ClientRpcHandlersLive, ManagerRpcHandlersLive } from "./RpcHandlers.ts"

const expected = { status: "ok", version: packageJson.version }

describe("Coordinator RPC handlers", () => {
  it.effect("Health on the client group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientCoordinatorRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide(ClientRpcHandlersLive))
  )

  it.effect("Health on the Agent Manager group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ManagerCoordinatorRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide(ManagerRpcHandlersLive))
  )
})
