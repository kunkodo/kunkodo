import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { ClientCoordinatorRpcs, ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import packageJson from "../package.json" with { type: "json" }
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import type { Idempotency } from "./WorkstreamStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

/** The most changes one `ReadChanges` returns. The client asks again. */
export const maxChangesPerRead = 1000

const health = () => Effect.succeed({ status: "ok" as const, version: packageJson.version })

export const ClientServerRpcs = ClientCoordinatorRpcs.middleware(HideDefects)
export const ManagerServerRpcs = ManagerCoordinatorRpcs.middleware(HideDefects)

const engineerKey = (key: string): Idempotency => ({ scope: { client: true }, key })

/**
 * Handlers for the client ↔ Coordinator RPC group: the engineer's. What they
 * write is authored by the person the Coordinator is configured for.
 */
export const ClientRpcHandlersLive = ClientServerRpcs.toLayer(
  Effect.gen(function* () {
    const shutdown = yield* Shutdown
    const store = yield* WorkstreamStore
    const log = yield* ChangeLog
    const feed = yield* ChangeFeed
    const { engineerName } = yield* CoordinatorConfig
    return ClientServerRpcs.of({
      Health: health,
      Shutdown: () => Effect.as(shutdown.request, {}),
      ListWorkstreams: () => Effect.map(store.listWorkstreams, (workstreams) => ({ workstreams })),
      GetWorkstream: ({ workstreamId }) => store.getWorkstream(workstreamId),
      CreateWorkstream: ({ idempotencyKey, ...input }) =>
        store.createWorkstream(engineerKey(idempotencyKey), input),
      UpdateWorkstream: ({ idempotencyKey, ...edit }) =>
        store.updateWorkstream(engineerKey(idempotencyKey), edit),
      ListEntries: ({ workstreamId }) =>
        Effect.map(store.listEntries(workstreamId), (entries) => ({ entries })),
      WriteEntry: ({ workstreamId, entry, idempotencyKey, seenThrough }) =>
        store.writeEntry(engineerKey(idempotencyKey), {
          workstreamId,
          author: { type: "person", name: engineerName },
          body: entry,
          ...(seenThrough === undefined ? {} : { seenThrough })
        }),
      AttachSession: ({ sessionId, workstreamId, idempotencyKey }) =>
        store.attachSession(engineerKey(idempotencyKey), sessionId, workstreamId),
      DetachSession: ({ sessionId, idempotencyKey }) =>
        store.detachSession(engineerKey(idempotencyKey), sessionId),
      FindSessionWorkstream: ({ sessionId }) =>
        Effect.map(store.findSessionWorkstream(sessionId), (workstream) => ({ workstream })),
      ReadChanges: ({ limit, ...range }) =>
        log.readPage({ ...range, limit: Math.min(limit, maxChangesPerRead) }),
      Changes: ({ afterCursor }) => feed.subscribe(afterCursor)
    })
  })
)

/**
 * Handlers for the Agent Manager ↔ Coordinator RPC group, always for the
 * session that the Agent Manager names. The limits on what an agent may do
 * are in the store's methods that these call (0003, 0013).
 */
export const ManagerRpcHandlersLive = ManagerServerRpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* WorkstreamStore
    return ManagerServerRpcs.of({
      Health: health,
      ListWorkstreams: () => Effect.map(store.listWorkstreams, (workstreams) => ({ workstreams })),
      GetWorkstream: ({ workstreamId }) => store.getWorkstream(workstreamId),
      ListEntries: ({ workstreamId }) =>
        Effect.map(store.listEntries(workstreamId), (entries) => ({ entries })),
      FindSessionWorkstream: ({ sessionId }) =>
        Effect.gen(function* () {
          const workstream = yield* store.findSessionWorkstream(sessionId)
          if (workstream !== null) return { workstream }
          return { workstream, detachedAt: yield* store.lastDetachedAt(sessionId) }
        }),
      WriteSessionEntry: ({ session, agent, workstreamId, entry, idempotencyKey }) =>
        store.writeSessionEntry(idempotencyKey, { session, agent, workstreamId, body: entry }),
      WriteSessionCheck: ({ session, agent, workstreamId, entry, idempotencyKey }) =>
        store.writeSessionCheck(idempotencyKey, { session, agent, workstreamId, body: entry }),
      CreateSessionWorkstream: ({ sessionId, idempotencyKey, ...input }) =>
        store.createSessionWorkstream(idempotencyKey, sessionId, input),
      AttachStartedSession: ({ sessionId, workstreamId, role, idempotencyKey }) =>
        store.attachStartedSession(idempotencyKey, sessionId, workstreamId, role)
    })
  })
)
