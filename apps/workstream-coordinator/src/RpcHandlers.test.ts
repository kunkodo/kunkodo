import { assert, describe, it } from "@effect/vitest"
import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { Effect, Layer } from "effect"
import { RpcTest } from "effect/rpc"
import packageJson from "../package.json" with { type: "json" }
import {
  ClientRpcHandlersLive,
  ClientServerRpcs,
  ManagerRpcHandlersLive,
  ManagerServerRpcs
} from "./RpcHandlers.ts"

const expected = { status: "ok", version: packageJson.version }
const defects = HideDefects.layer("Workstream Coordinator")
const clientHandlers = ClientRpcHandlersLive.pipe(
  Layer.provideMerge(Shutdown.layer("Workstream Coordinator")),
  Layer.provideMerge(defects)
)

describe("Coordinator RPC handlers", () => {
  it.effect("Health on the client group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientServerRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide(clientHandlers))
  )

  it.effect("Health on the Agent Manager group", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ManagerServerRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide([ManagerRpcHandlersLive, defects]))
  )

  it.effect("Shutdown requests a stop", () =>
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(ClientServerRpcs)
      const shutdown = yield* Shutdown
      assert.deepStrictEqual(yield* client.Shutdown(), {})
      yield* shutdown.requested
    }).pipe(Effect.provide(clientHandlers))
  )
})
