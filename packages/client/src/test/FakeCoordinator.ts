import {
  type Change,
  type ChangeEnvelope,
  type ChangeLogId,
  ClientCoordinatorRpcs,
  SessionNotFound,
  StoreError
} from "@kunkodo/protocol"
import { Clock, Effect, Layer, ManagedRuntime, Queue, Stream } from "effect"
import { type Rpc, type RpcGroup, RpcTest } from "effect/rpc"
import { CoordinatorClient } from "../CoordinatorClient.ts"
import { workstreamClientFromRuntime } from "../WorkstreamClient.ts"
import type { Coordinator } from "../WorkstreamCollections.ts"
import type { Store, WrapCollection } from "../Feed.ts"

type Handlers = {
  [R in RpcGroup.Rpcs<typeof ClientCoordinatorRpcs> as R["_tag"]]: Rpc.ToHandlerFn<R, never>
}
const unused = () => Effect.die("Unexpected Coordinator RPC")
const missingTranscript: Handlers["ReadTranscript"] = ({ sessionId }) =>
  Effect.fail(new SessionNotFound({ sessionId }))

/** The Coordinator's change log: one from before logs had an identity, unless it is given one. */
export const coordinatorLog = (identity?: ChangeLogId) => {
  let id = identity
  let log: ChangeEnvelope[] = []
  const afters: number[] = []
  const listeners = new Set<Queue.Enqueue<ChangeEnvelope, StoreError>>()
  return {
    afters,
    append(change: Change): number {
      const cursor = log.length + 1
      const envelope = { cursor, timestamp: cursor, change }
      log.push(envelope)
      for (const listener of listeners) Queue.offerUnsafe(listener, structuredClone(envelope))
      return cursor
    },
    read: ({ afterCursor = 0, limit }: { afterCursor?: number; limit: number }) =>
      Effect.sync(() => ({
        ...(id === undefined ? {} : { changeLogId: id }),
        headCursor: log.length,
        changes: structuredClone(log.slice(afterCursor, afterCursor + limit))
      })),
    changes: ({ afterCursor = 0 }: { afterCursor?: number }) =>
      Stream.callback<ChangeEnvelope, StoreError>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            afters.push(afterCursor)
            for (const envelope of log.slice(afterCursor))
              Queue.offerUnsafe(queue, structuredClone(envelope))
            listeners.add(queue)
          }),
          () =>
            Effect.sync(() => {
              listeners.delete(queue)
            })
        )
      ),
    disconnect: Effect.fnUntraced(function* () {
      for (const listener of listeners)
        yield* Queue.fail(listener, new StoreError({ message: "offline" }))
    }),
    replace(changes: ChangeEnvelope[], other = id) {
      id = other
      log = [...changes]
    }
  }
}

/**
 * A Coordinator client over handlers that fail every call, and feeds that
 * never answer: for a test of something beside it, such as `createClient`'s
 * connection to the Agent Manager.
 */
export const coordinatorLayerWith = (handlers: Partial<Handlers> = {}) =>
  Layer.effect(CoordinatorClient, RpcTest.makeClient(ClientCoordinatorRpcs)).pipe(
    Layer.provide(
      ClientCoordinatorRpcs.toLayer({
        ExportWorkstream: unused,
        RecordSoloWorkflowExportPins: unused,
        ImportWorkstreamPage: unused,
        FinishWorkstreamImport: unused,
        CancelWorkstreamImport: unused,
        Health: unused,
        Shutdown: unused,
        ListMembers: () => Effect.succeed({ members: [], machines: [] }),
        Invite: unused,
        WithdrawInvitation: unused,
        ChangeMemberRole: unused,
        RevokeMachine: unused,
        RevokeMember: unused,
        RenameSelf: unused,
        CreateWorkstream: unused,
        UpdateWorkstream: unused,
        ListWorkstreams: unused,
        GetWorkstream: unused,
        ListEntries: unused,
        WriteEntry: unused,
        AttachSession: unused,
        DetachSession: unused,
        FindSessionWorkstream: unused,
        Subscribe: unused,
        Unsubscribe: unused,
        DismissEvent: unused,
        SetForgeToken: unused,
        RemoveForgeToken: unused,
        ListIntegrations: () => Effect.succeed({ integrations: [], hostsWithoutToken: [] }),
        ListWorkflows: unused,
        GetWorkflow: unused,
        ReadChanges: () => Effect.never,
        Changes: () => Stream.never,
        ReadTranscript: missingTranscript,
        TranscriptUpdates: () => Stream.never,
        ...handlers
      })
    )
  )

export const idleCoordinatorLayer = () => coordinatorLayerWith()

export const fakeCoordinator = Effect.fn("fakeCoordinator")(function* (
  log: ReturnType<typeof coordinatorLog>,
  handlers: Partial<Handlers> = {},
  wrap?: WrapCollection,
  // Client-side calls in place of the real ones, such as one whose reply is
  // lost after the server answered.
  intercept: (rpc: Coordinator) => Partial<Coordinator> = () => ({}),
  reconnect?: Store<number>,
  local: NonNullable<Parameters<typeof workstreamClientFromRuntime>[3]> = {
    hasSession: () => true,
    verifySession: async () => {}
  }
) {
  const clock = yield* Clock.Clock
  const runtime = ManagedRuntime.make(
    Layer.effect(
      CoordinatorClient,
      Effect.map(RpcTest.makeClient(ClientCoordinatorRpcs), (rpc): Coordinator => ({
        ...rpc,
        ...intercept(rpc)
      }))
    ).pipe(
      Layer.provide(
        ClientCoordinatorRpcs.toLayer({
          ExportWorkstream: unused,
          RecordSoloWorkflowExportPins: unused,
          ImportWorkstreamPage: unused,
          FinishWorkstreamImport: unused,
          CancelWorkstreamImport: unused,
          Health: unused,
          Shutdown: unused,
          ListMembers: () => Effect.succeed({ members: [], machines: [] }),
          Invite: unused,
          WithdrawInvitation: unused,
          ChangeMemberRole: unused,
          RevokeMachine: unused,
          RevokeMember: unused,
          RenameSelf: unused,
          CreateWorkstream: unused,
          UpdateWorkstream: unused,
          ListWorkstreams: unused,
          GetWorkstream: unused,
          ListEntries: unused,
          WriteEntry: unused,
          AttachSession: unused,
          DetachSession: unused,
          FindSessionWorkstream: unused,
          Subscribe: unused,
          Unsubscribe: unused,
          ListWorkflows: unused,
          GetWorkflow: unused,
          DismissEvent: unused,
          SetForgeToken: unused,
          RemoveForgeToken: unused,
          ListIntegrations: () => Effect.succeed({ integrations: [], hostsWithoutToken: [] }),
          ReadChanges: log.read,
          Changes: log.changes,
          ReadTranscript: missingTranscript,
          TranscriptUpdates: () => Stream.never,
          ...handlers
        })
      ),
      Layer.merge(Layer.succeed(Clock.Clock, clock))
    )
  )
  yield* Effect.addFinalizer(() => runtime.disposeEffect)
  const client = workstreamClientFromRuntime(runtime, wrap, reconnect, local)
  yield* Effect.addFinalizer(() => Effect.tryPromise(client.cleanup).pipe(Effect.orDie))
  return client
})
