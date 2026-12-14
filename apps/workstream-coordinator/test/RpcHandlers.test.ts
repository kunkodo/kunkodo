import { assert, describe, it } from "@effect/vitest"
import { AgentManagerCoordinatorRpcs, CoordinatorRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import { RpcTest } from "effect/rpc"
import packageJson from "../package.json" with { type: "json" }
import { AgentManagerRpcHandlersLive, ClientRpcHandlersLive } from "../src/RpcHandlers.ts"

const expected = { status: "ok", version: packageJson.version }

describe("Coordinator RPC handlers", () => {
  it.effect("Health on the client group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(CoordinatorRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide(ClientRpcHandlersLive))
  )

  it.effect("Health on the Agent Manager group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(AgentManagerCoordinatorRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide(AgentManagerRpcHandlersLive))
  )
})
