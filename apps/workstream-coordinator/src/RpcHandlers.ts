import { JiraSites } from "./JiraSites.ts"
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
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

/** The most changes one `ReadChanges` returns. The client asks again. */
export const maxChangesPerRead = 1000

/** `Health`, on both groups: with the log that a cursor kept by the caller has to be of. */
const healthOf = Effect.map(
  ChangeLog,
  ({ id }) =>
    () =>
      Effect.succeed({ status: "ok" as const, version: packageJson.version, changeLogId: id })
)

export const ClientServerRpcs = ClientCoordinatorRpcs.middleware(HideDefects)
export const ManagerServerRpcs = ManagerCoordinatorRpcs.middleware(HideDefects)

const engineerKey = (key: string): Idempotency => ({ scope: { client: true }, key })

/** The person the Coordinator is configured for. */
const configuredEngineer = Effect.map(
  CoordinatorConfig,
  ({ engineerName }) => ({ type: "person", name: engineerName }) as const
)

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
    const workflows = yield* WorkflowStore
    const engineer = yield* configuredEngineer
    return ClientServerRpcs.of({
      Health: yield* healthOf,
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
      ListWorkflows: () => Effect.map(workflows.listWorkflows, (found) => ({ workflows: found })),
      GetWorkflow: ({ workflowId, version }) => workflows.getWorkflow(workflowId, version),
      ReadChanges: ({ limit, ...range }) =>
        log.readPage({ ...range, limit: Math.min(limit, maxChangesPerRead) }),
      Changes: ({ afterCursor }) => feed.subscribe(afterCursor)
    })
  })
)

/**
 * Handlers for the Agent Manager ↔ Coordinator RPC group, for the session or
 * the enabled workflow that the Agent Manager names. The limits on what an
 * agent may do are in the store's methods that these call (0003, 0013). What
 * an enabled workflow follows, it follows for the engineer who enabled it.
 */
export const ManagerRpcHandlersLive = ManagerServerRpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* WorkstreamStore
    const events = yield* EventStore
    const workflows = yield* WorkflowStore
    const engineer = yield* configuredEngineer
    const jiraSites = yield* JiraSites
    return ManagerServerRpcs.of({
      IsWorkflowItemLinked: ({ workstreamId, address }) =>
        events.isWorkflowItemLinked(workstreamId, address),
      ListJiraSites: () =>
        Effect.map(jiraSites.current, (sites) => ({ hosts: [...sites].toSorted() })),
      Health: yield* healthOf,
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
      Events: ({ afterCursor, managerId }) => events.pendingEvents(afterCursor, managerId),
      ListWorkflows: () => Effect.map(workflows.listWorkflows, (found) => ({ workflows: found })),
      GetWorkflow: ({ workflowId, version }) => workflows.getWorkflow(workflowId, version),
      WriteWorkflowVersion: ({ idempotencyKey, ...input }) =>
        workflows.writeVersion(idempotencyKey, input),
      SubscribeWorkflow: ({ idempotencyKey, ...input }) =>
        events.subscribeWorkflow(idempotencyKey, { ...input, createdBy: engineer }),
      EndWorkflowSubscription: ({ idempotencyKey, ...input }) =>
        events.endWorkflowSubscription(idempotencyKey, input),
      ReportWorkflowEventDelivery: ({ idempotencyKey, ...input }) =>
        events.reportWorkflowDelivery(idempotencyKey, input),
      WriteWorkflowPointer: ({ idempotencyKey, entry, ...input }) =>
        store.writeWorkflowPointer(idempotencyKey, { ...input, body: entry })
    })
  })
)
