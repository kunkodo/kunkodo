import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { ClientCoordinatorRpcs, ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import packageJson from "../package.json" with { type: "json" }
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { EventStore } from "./EventStore.ts"
import { Integrations } from "./Integrations.ts"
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
    const events = yield* EventStore
    const log = yield* ChangeLog
    const feed = yield* ChangeFeed
    const integrations = yield* Integrations
    const { engineerName } = yield* CoordinatorConfig
    const engineer = { type: "person", name: engineerName } as const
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
      WriteEntry: ({ workstreamId, entry, idempotencyKey, seenThrough, tellAgent }) =>
        store.writeEntry(engineerKey(idempotencyKey), {
          workstreamId,
          author: engineer,
          body: entry,
          ...(seenThrough === undefined ? {} : { seenThrough }),
          ...(tellAgent === undefined ? {} : { tellAgent })
        }),
      AttachSession: ({ sessionId, workstreamId, idempotencyKey }) =>
        store.attachSession(engineerKey(idempotencyKey), sessionId, workstreamId),
      DetachSession: ({ sessionId, idempotencyKey }) =>
        store.detachSession(engineerKey(idempotencyKey), sessionId),
      FindSessionWorkstream: ({ sessionId }) =>
        Effect.map(store.findSessionWorkstream(sessionId), (workstream) => ({ workstream })),
      Subscribe: ({ sessionId, target, idempotencyKey }) =>
        events.subscribe(engineerKey(idempotencyKey), { sessionId, target, createdBy: engineer }),
      // Only a session named is refused as a checker: the engineer names none.
      Unsubscribe: ({ subscriptionId, idempotencyKey }) =>
        events
          .unsubscribe(engineerKey(idempotencyKey), subscriptionId)
          .pipe(Effect.catchTag("CheckerSubscriptionForbidden", Effect.die)),
      DismissEvent: ({ eventId, idempotencyKey }) =>
        events.dismissEvent(engineerKey(idempotencyKey), eventId, engineer),
      SetForgeToken: ({ provider, host, token, email, cloudId }) =>
        Effect.map(
          integrations.setToken({ provider, host }, token, { email, cloudId }),
          (integration) => ({ integration })
        ),
      RemoveForgeToken: (key) => Effect.as(integrations.removeToken(key), {}),
      ListIntegrations: () => integrations.list,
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
    const events = yield* EventStore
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
      WriteSessionEvidence: ({ session, agent, workstreamId, entry, idempotencyKey }) =>
        store.writeSessionEvidence(idempotencyKey, { session, agent, workstreamId, body: entry }),
      WriteSessionPointer: ({ session, agent, workstreamId, entry, idempotencyKey }) =>
        store.writeSessionPointer(idempotencyKey, { session, agent, workstreamId, body: entry }),
      CreateSessionWorkstream: ({ sessionId, idempotencyKey, ...input }) =>
        store.createSessionWorkstream(idempotencyKey, sessionId, input),
      AttachStartedSession: ({ sessionId, workstreamId, role, idempotencyKey }) =>
        store.attachStartedSession(idempotencyKey, sessionId, workstreamId, role),
      Subscribe: ({ sessionId, agent, target, idempotencyKey }) =>
        events.subscribe(
          { scope: { session: sessionId }, key: idempotencyKey },
          { sessionId, target, createdBy: { type: "agent", name: agent } }
        ),
      Unsubscribe: ({ sessionId, subscriptionId, idempotencyKey }) =>
        events.unsubscribe(
          { scope: { session: sessionId }, key: idempotencyKey },
          subscriptionId,
          sessionId
        ),
      ListSubscriptions: ({ sessionId }) =>
        Effect.map(events.listSubscriptions(sessionId), (subscriptions) => ({ subscriptions })),
      EndSessionSubscriptions: ({ sessionId, idempotencyKey }) =>
        events.endSessionSubscriptions(idempotencyKey, sessionId),
      ReportEventDelivery: ({ sessionId, eventId, outcome, idempotencyKey }) =>
        events.reportDelivery(idempotencyKey, { sessionId, eventId, outcome }),
      Events: ({ afterCursor }) => events.pendingEvents(afterCursor)
    })
  })
)
