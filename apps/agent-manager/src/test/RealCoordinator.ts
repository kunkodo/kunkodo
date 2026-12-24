import { SqliteClient } from "@effect/sql-sqlite-node"
import { ConnectionPrincipal, HideDefects } from "@kunkodo/local-server"
import { ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { RpcTest } from "effect/rpc"
import { SqlClient } from "effect/sql"
import { TeamStore } from "../../../workstream-coordinator/src/TeamStore.ts"
import {
  ManagerRpcHandlersLive,
  ManagerServerRpcs
} from "../../../workstream-coordinator/src/RpcHandlers.ts"
import { storesOn } from "../../../workstream-coordinator/src/test/TestStores.ts"
import { WorkstreamStore } from "../../../workstream-coordinator/src/WorkstreamStore.ts"
import type { ManagerHandlers } from "./FakeCoordinator.ts"

/**
 * The Coordinator itself in this process, on a SQLite database of its own in
 * memory: a client of its manager group and the same as handlers, for
 * `fakeCoordinator`, its store, for what a test does there as the engineer, and
 * its database. For what depends on how the two services'
 * records meet. A test replaces a handler to lose its reply.
 */
export const realCoordinator = Effect.gen(function* () {
  // Built apart: its database is under the same service as the Agent Manager's.
  const services = yield* Layer.build(
    ManagerRpcHandlersLive.pipe(
      Layer.provideMerge(HideDefects.layer("Workstream Coordinator")),
      Layer.provideMerge(Layer.succeed(ConnectionPrincipal, { type: "local" })),
      Layer.provideMerge(storesOn(SqliteClient.layer({ filename: ":memory:" })))
    )
  )
  const team = yield* Effect.provideContext(TeamStore, services)
  yield* team.initialize("Ada")
  const client = yield* RpcTest.makeClient(ManagerServerRpcs).pipe(Effect.provideContext(services))
  const calls = client as unknown as Record<string, (payload: unknown) => unknown>
  const handlers = Object.fromEntries(
    [...ManagerCoordinatorRpcs.requests.keys()].map((tag) => [
      tag,
      (payload: unknown) => calls[tag]!(payload)
    ])
  ) as ManagerHandlers
  return {
    client,
    handlers,
    store: yield* Effect.provideContext(WorkstreamStore, services),
    sql: yield* Effect.provideContext(SqlClient.SqlClient, services)
  }
})
