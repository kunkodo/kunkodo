import { JiraSites } from "./JiraSites.ts"
import { ConnectionPrincipal, HideDefects, type Principal, Shutdown } from "@kunkodo/local-server"
import {
  type Author,
  ClientCoordinatorRpcs,
  ManagerCoordinatorRpcs,
  StoreError,
  TeamAccessDenied
} from "@kunkodo/protocol"
import { Effect, Option } from "effect"
import packageJson from "../package.json" with { type: "json" }
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { TeamStore } from "./TeamStore.ts"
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

const principal = Effect.serviceOption(ConnectionPrincipal).pipe(
  Effect.flatMap(
    Option.match({
      // A proof is required even if an RPC server was wired without its guard.
      onNone: () => Effect.fail(new TeamAccessDenied({ reason: "member_required" })),
      onSome: Effect.succeed
    })
  )
)

const memberRefused = () => new StoreError({ message: "An active Coordinator member is required." })

const memberOf = (team: typeof TeamStore.Service, who: Principal) =>
  team.actor(who).pipe(Effect.catchTag("TeamAccessDenied", () => Effect.fail(memberRefused())))

const authorOf = (team: typeof TeamStore.Service, who: Principal) =>
  Effect.map(memberOf(team, who), ({ id, name }): Author => ({
    type: "person",
    name,
    memberId: id
  }))

/** The client group's writes belong to the member authenticated at upgrade. */
export const ClientRpcHandlersLive = ClientServerRpcs.toLayer(
  Effect.gen(function* () {
    const shutdown = yield* Shutdown
    const store = yield* WorkstreamStore
    const events = yield* EventStore
    const log = yield* ChangeLog
    const feed = yield* ChangeFeed
    const integrations = yield* Integrations
    const workflows = yield* WorkflowStore
    const team = yield* TeamStore
    const asMember = <A, E>(
      key: string,
      call: (
        idempotency: Idempotency,
        author: Effect.Effect<Author, StoreError>
      ) => Effect.Effect<A, E>
    ) =>
      Effect.gen(function* () {
        const who = yield* principal.pipe(Effect.mapError(memberRefused))
        const { id } = yield* memberOf(team, who)
        return yield* call(
          { scope: { member: id }, key, authorize: Effect.asVoid(memberOf(team, who)) },
          authorOf(team, who)
        )
      })
    return ClientServerRpcs.of({
      Health: yield* healthOf,
      Shutdown: () =>
        Effect.gen(function* () {
          const who = yield* principal
          if (who.type !== "local") return yield* new TeamAccessDenied({ reason: "local_required" })
          return yield* Effect.as(shutdown.request, {})
        }),
      ListMembers: () => Effect.flatMap(principal, team.list),
      Invite: ({ idempotencyKey, name }) =>
        Effect.flatMap(principal, (who) => team.invite(who, idempotencyKey, name)),
      WithdrawInvitation: ({ idempotencyKey, invitationId }) =>
        Effect.flatMap(principal, (who) =>
          team.withdrawInvitation(who, idempotencyKey, invitationId)
        ),
      ChangeMemberRole: ({ idempotencyKey, memberId, role }) =>
        Effect.flatMap(principal, (who) => team.changeRole(who, idempotencyKey, memberId, role)),
      RevokeMachine: ({ idempotencyKey, machineId }) =>
        Effect.flatMap(principal, (who) => team.revokeMachine(who, idempotencyKey, machineId)),
      RevokeMember: ({ idempotencyKey, memberId }) =>
        Effect.flatMap(principal, (who) => team.revokeMember(who, idempotencyKey, memberId)),
      RenameSelf: ({ idempotencyKey, name }) =>
        Effect.flatMap(principal, (who) => team.rename(who, idempotencyKey, name)),
      ListWorkstreams: () => Effect.map(store.listWorkstreams, (workstreams) => ({ workstreams })),
      GetWorkstream: ({ workstreamId }) => store.getWorkstream(workstreamId),
      CreateWorkstream: ({ idempotencyKey, ...input }) =>
        asMember(idempotencyKey, (key) => store.createWorkstream(key, input)),
      UpdateWorkstream: ({ idempotencyKey, ...edit }) =>
        asMember(idempotencyKey, (key) => store.updateWorkstream(key, edit)),
      ListEntries: ({ workstreamId }) =>
        Effect.map(store.listEntries(workstreamId), (entries) => ({ entries })),
      WriteEntry: ({ workstreamId, entry, idempotencyKey, seenThrough, tellAgent }) =>
        asMember(idempotencyKey, (key, author) =>
          store.writeEntry(key, {
            workstreamId,
            author,
            body: entry,
            ...(seenThrough === undefined ? {} : { seenThrough }),
            ...(tellAgent === undefined ? {} : { tellAgent })
          })
        ),
      AttachSession: ({ sessionId, workstreamId, idempotencyKey }) =>
        asMember(idempotencyKey, (key) => store.attachSession(key, sessionId, workstreamId)),
      DetachSession: ({ sessionId, idempotencyKey }) =>
        asMember(idempotencyKey, (key) => store.detachSession(key, sessionId)),
      FindSessionWorkstream: ({ sessionId }) =>
        Effect.map(store.findSessionWorkstream(sessionId), (workstream) => ({ workstream })),
      Subscribe: ({ sessionId, target, idempotencyKey }) =>
        asMember(idempotencyKey, (key, createdBy) =>
          events.subscribe(key, { sessionId, target, createdBy })
        ),
      // Only a session named is refused as a checker: the engineer names none.
      Unsubscribe: ({ subscriptionId, idempotencyKey }) =>
        asMember(idempotencyKey, (key) => events.unsubscribe(key, subscriptionId)).pipe(
          Effect.catchTag("CheckerSubscriptionForbidden", Effect.die)
        ),
      DismissEvent: ({ eventId, idempotencyKey }) =>
        asMember(idempotencyKey, (key, author) => events.dismissEvent(key, eventId, author)),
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
    const team = yield* TeamStore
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
        Effect.gen(function* () {
          const who = yield* principal.pipe(Effect.mapError(memberRefused))
          return yield* events.subscribeWorkflow(idempotencyKey, {
            ...input,
            createdBy: authorOf(team, who)
          })
        }),
      EndWorkflowSubscription: ({ idempotencyKey, ...input }) =>
        events.endWorkflowSubscription(idempotencyKey, input),
      ReportWorkflowEventDelivery: ({ idempotencyKey, ...input }) =>
        events.reportWorkflowDelivery(idempotencyKey, input),
      WriteWorkflowPointer: ({ idempotencyKey, entry, ...input }) =>
        store.writeWorkflowPointer(idempotencyKey, { ...input, body: entry })
    })
  })
)
