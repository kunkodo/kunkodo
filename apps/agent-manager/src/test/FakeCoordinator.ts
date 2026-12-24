import { ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Clock, Effect, Layer, Stream } from "effect"
import { type RpcGroup, RpcTest } from "effect/rpc"
import {
  CoordinatorConnection,
  CoordinatorConnectionError,
  coordinatorLogOf
} from "../CoordinatorConnection.ts"

/** What a test fakes of the manager group. A call it leaves out is a defect. */
export type ManagerHandlers = Partial<
  RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof ManagerCoordinatorRpcs>>
>

const notFaked = (tag: string) => () => Effect.die(`The fake Coordinator has no ${tag}`)

/**
 * A Coordinator for the tests. `start` answers as the test says, by default
 * as when there is none. With `handlers`, `manager` runs against them through
 * Effect's in-memory RPC client, as against the real group; without, it fails
 * as when nothing listens on the Coordinator's port. Unless `Health` is among
 * them, its log has no identity, as before they had one, and its clock is the
 * test's.
 */
export const fakeCoordinator = (
  start: typeof CoordinatorConnection.Service.start = () =>
    Effect.succeed({ type: "failed", reason: "challenge" }),
  handlers?: ManagerHandlers
): Layer.Layer<CoordinatorConnection> =>
  Layer.effect(
    CoordinatorConnection,
    Effect.gen(function* () {
      if (handlers === undefined) {
        return CoordinatorConnection.of({
          start,
          events: () => Stream.fail(new CoordinatorConnectionError({ step: "listener" })),
          manager: () => Effect.fail(new CoordinatorConnectionError({ step: "listener" }))
        })
      }
      const all = Object.fromEntries(
        [...ManagerCoordinatorRpcs.requests.keys()].map((tag) => [
          tag,
          (handlers as Record<string, unknown>)[tag] ??
            (tag === "EndSessionSubscriptions"
              ? () => Effect.succeed({ subscriptions: [], cursor: null })
              : tag === "ReportForgeAccounts"
                ? () => Effect.succeed({ revision: 1 })
                : tag === "Health"
                  ? () =>
                      Effect.map(Clock.currentTimeMillis, (time) => ({
                        status: "ok",
                        version: "fake",
                        time
                      }))
                  : tag === "ListJiraSites"
                    ? () => Effect.succeed({ hosts: [] })
                    : tag === "IsWorkflowItemLinked"
                      ? () => Effect.succeed(true)
                      : tag === "TranscriptAttachments"
                        ? () => Stream.never
                        : notFaked(tag))
        ])
      ) as RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof ManagerCoordinatorRpcs>>
      // The handlers need nothing: the fakes are plain effects.
      const handlerLayer = ManagerCoordinatorRpcs.toLayer(all) as Layer.Layer<
        Layer.Success<ReturnType<typeof ManagerCoordinatorRpcs.toLayer>>
      >
      const client = yield* RpcTest.makeClient(ManagerCoordinatorRpcs).pipe(
        Effect.provide(handlerLayer)
      )
      return CoordinatorConnection.of({
        start,
        manager: (use) => use(client) as never,
        events: (from, managerId) =>
          handlers.Events === undefined
            ? Stream.never
            : Stream.unwrap(
                Effect.gen(function* () {
                  const afterCursor = yield* from(yield* coordinatorLogOf(client), client)
                  return client.Events({
                    afterCursor,
                    ...(managerId === undefined ? {} : { managerId })
                  })
                })
              )
      })
    })
  )
