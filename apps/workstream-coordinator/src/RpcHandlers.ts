import { JiraSites } from "./JiraSites.ts"
import { ConnectionPrincipal, HideDefects, type Principal, Shutdown } from "@kunkodo/local-server"
import {
  type Author,
  ClientCoordinatorRpcs,
  type IdempotencyKey,
  ManagerCoordinatorRpcs,
  type ManagerId,
  StoreError,
  TeamAccessDenied
} from "@kunkodo/protocol"
import { Clock, Effect, Option, Stream } from "effect"
import packageJson from "../package.json" with { type: "json" }
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { TeamStore } from "./TeamStore.ts"
import { TranscriptStore } from "./TranscriptStore.ts"
import { EventStore } from "./EventStore.ts"
import { Integrations } from "./Integrations.ts"
import { machineOf } from "./SessionMachines.ts"
import type { Idempotency, ManagerWrite } from "./WorkstreamStore.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamTransfer } from "./WorkstreamTransfer.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

/** The most changes one `ReadChanges` returns. The client asks again. */
export const maxChangesPerRead = 1000

/** `Health`, on both groups: with the log that a cursor kept by the caller has to be of. */
const healthOf = Effect.map(ChangeLog, ({ id }) => ({
  status: "ok" as const,
  version: packageJson.version,
  changeLogId: id
}))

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

const namedMemberOf = (team: typeof TeamStore.Service, who: Principal) =>
  Effect.map(memberOf(team, who), ({ id, name }) => ({ id, name }))

/**
 * How a record names the Agent Manager of an enabled workflow: as its machine
 * was enrolled with it. Only the local token's, and a machine enrolled with
 * none, are named as the call has it, since nothing in the connection says. An
 * older Agent Manager looks for that name on its events. Nothing is allowed by
 * it: whose an enablement is goes by the machine (team-coordinator 0017).
 */
const managerNameOf = (who: Principal, given: ManagerId): ManagerId =>
  (who.type === "machine" ? who.managerId : undefined) ?? given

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
    const transcripts = yield* TranscriptStore
    const transfer = yield* WorkstreamTransfer
    const transferOwner = Effect.map(principal.pipe(Effect.mapError(memberRefused)), (who) => ({
      machine: machineOf(who),
      authorize: memberOf(team, who)
    }))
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
          {
            scope: { member: id },
            key,
            authorize: Effect.asVoid(memberOf(team, who)),
            machine: machineOf(who)
          },
          authorOf(team, who)
        )
      })
    const health = yield* healthOf
    return ClientServerRpcs.of({
      RecordSoloWorkflowExportPins: ({ pins }) =>
        Effect.gen(function* () {
          const who = yield* principal
          if (who.type !== "local") return yield* new TeamAccessDenied({ reason: "local_required" })
          for (const pin of pins) {
            yield* transfer.reportPin(null, Effect.asVoid(memberOf(team, who)), pin).pipe(
              Effect.catchTag("EnablementMismatch", () =>
                Effect.fail(
                  new StoreError({
                    message: "The workflow enablement belongs to another machine."
                  })
                )
              )
            )
          }
          return {}
        }),
      ExportWorkstream: (input) =>
        Effect.flatMap(transferOwner, ({ authorize }) =>
          transfer.read(input, Effect.asVoid(authorize))
        ),
      ImportWorkstreamPage: (input) =>
        Effect.as(
          Effect.flatMap(transferOwner, (owner) => transfer.stage(owner, input)),
          {}
        ),
      FinishWorkstreamImport: (input) =>
        Effect.flatMap(transferOwner, (owner) => transfer.finish(owner, input)),
      CancelWorkstreamImport: ({ transferId }) =>
        Effect.as(
          Effect.flatMap(transferOwner, (owner) => transfer.cancel(owner, transferId)),
          {}
        ),
      Health: () => Effect.succeed(health),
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
        ).pipe(Effect.catchTag("SessionNotOnMachine", Effect.die)),
      // A member's writes are for any machine's sessions, and only a session
      // named is refused as a checker: the engineer names none.
      Unsubscribe: ({ subscriptionId, idempotencyKey }) =>
        asMember(idempotencyKey, (key) => events.unsubscribe(key, subscriptionId)).pipe(
          Effect.catchTags({
            CheckerSubscriptionForbidden: Effect.die,
            SessionNotOnMachine: Effect.die
          })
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
      ReadTranscript: (range) =>
        Effect.gen(function* () {
          const who = yield* principal.pipe(Effect.mapError(memberRefused))
          yield* memberOf(team, who)
          return { ...(yield* transcripts.read(range)), changeLogId: log.id }
        }),
      TranscriptUpdates: ({ sessionId, afterCursor }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const who = yield* principal.pipe(Effect.mapError(memberRefused))
            yield* memberOf(team, who)
            return transcripts.follow(sessionId, afterCursor)
          })
        ),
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
 *
 * Whose call it is comes from the connection's principal alone, never from
 * the path it came in by or from its payload: the stores refuse a write for a
 * session or an enablement of another machine's (team-coordinator 0004).
 */
export const ManagerRpcHandlersLive = ManagerServerRpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* WorkstreamStore
    const events = yield* EventStore
    const workflows = yield* WorkflowStore
    const team = yield* TeamStore
    const transcripts = yield* TranscriptStore
    const log = yield* ChangeLog
    const feed = yield* ChangeFeed
    const jiraSites = yield* JiraSites
    const health = yield* healthOf
    const transfer = yield* WorkstreamTransfer
    const connection = principal.pipe(Effect.mapError(memberRefused))

    const asMachine = <A, E>(
      key: IdempotencyKey,
      call: (from: ManagerWrite, who: Principal) => Effect.Effect<A, E>
    ) =>
      Effect.flatMap(connection, (who) =>
        call({ key, machine: machineOf(who), authorize: Effect.asVoid(memberOf(team, who)) }, who)
      )

    return ManagerServerRpcs.of({
      ReportWorkflowExportPin: (input) =>
        Effect.as(
          Effect.flatMap(connection, (who) =>
            transfer.reportPin(machineOf(who), Effect.asVoid(memberOf(team, who)), input)
          ),
          {}
        ),
      ListTranscriptSessions: ({ afterSessionId }) =>
        Effect.gen(function* () {
          const who = yield* connection
          yield* memberOf(team, who)
          const sessions = yield* transcripts.list(machineOf(who), afterSessionId)
          return { sessions, changeLogId: log.id }
        }),
      TranscriptAttachments: ({ afterCursor }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const who = yield* connection
            yield* memberOf(team, who)
            const machine = machineOf(who)
            return feed.subscribe(afterCursor).pipe(
              Stream.map(({ change }) => change),
              Stream.filter(
                (change) => change.type === "session_attached" || change.type === "session_detached"
              ),
              Stream.mapEffect((change) =>
                transcripts.attachment(
                  machine,
                  change.type === "session_attached"
                    ? change.attachment.sessionId
                    : change.sessionId
                )
              ),
              Stream.filter(Option.isSome),
              Stream.map(({ value }) => value)
            )
          })
        ),
      UploadTranscript: (input) =>
        Effect.flatMap(connection, (who) =>
          transcripts.upload(machineOf(who), Effect.asVoid(memberOf(team, who)), input)
        ),
      ReportForgeAccounts: (report) =>
        Effect.flatMap(connection, (who) => team.reportForgeAccounts(who, report)).pipe(
          Effect.catchTag("TeamAccessDenied", () => Effect.fail(memberRefused()))
        ),
      IsWorkflowItemLinked: ({ workstreamId, address }) =>
        events.isWorkflowItemLinked(workstreamId, address),
      ListJiraSites: () =>
        Effect.map(jiraSites.current, (sites) => ({ hosts: [...sites].toSorted() })),
      Health: () =>
        Effect.gen(function* () {
          const time = yield* Clock.currentTimeMillis
          return yield* Effect.all({
            headCursor: log.readHead,
            memberId: Effect.map(
              Effect.flatMap(connection, (who) => memberOf(team, who)),
              ({ id }) => id
            )
          }).pipe(
            Effect.map((known) => ({
              ...health,
              ...known,
              time,
              workflowExportPins: true as const
            })),
            // The store logged why. The service itself is up.
            Effect.catchTag("StoreError", () => Effect.succeed({ ...health, time }))
          )
        }),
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
      WriteSessionEntry: ({ idempotencyKey, entry, ...input }) =>
        asMachine(idempotencyKey, (from) =>
          store.writeSessionEntry(from, { ...input, body: entry })
        ),
      WriteSessionCheck: ({ idempotencyKey, entry, ...input }) =>
        asMachine(idempotencyKey, (from) =>
          store.writeSessionCheck(from, { ...input, body: entry })
        ),
      WriteSessionEvidence: ({ idempotencyKey, entry, ...input }) =>
        asMachine(idempotencyKey, (from) =>
          store.writeSessionEvidence(from, { ...input, body: entry })
        ),
      WriteSessionPointer: ({ idempotencyKey, entry, ...input }) =>
        asMachine(idempotencyKey, (from) =>
          store.writeSessionPointer(from, { ...input, body: entry })
        ),
      CreateSessionWorkstream: ({ sessionId, idempotencyKey, ...input }) =>
        asMachine(idempotencyKey, (from) => store.createSessionWorkstream(from, sessionId, input)),
      AttachStartedSession: ({ sessionId, workstreamId, role, idempotencyKey }) =>
        asMachine(idempotencyKey, (from) =>
          store.attachStartedSession(from, sessionId, workstreamId, role)
        ),
      Subscribe: ({ sessionId, agent, target, idempotencyKey }) =>
        asMachine(idempotencyKey, (from) =>
          events.subscribe(from, {
            sessionId,
            target,
            createdBy: { type: "agent", name: agent }
          })
        ),
      Unsubscribe: ({ sessionId, subscriptionId, idempotencyKey }) =>
        asMachine(idempotencyKey, (from) => events.unsubscribe(from, subscriptionId, sessionId)),
      ListSubscriptions: ({ sessionId }) =>
        Effect.map(events.listSubscriptions(sessionId), (subscriptions) => ({ subscriptions })),
      EndSessionSubscriptions: ({ sessionId, idempotencyKey }) =>
        asMachine(idempotencyKey, (from) => events.endSessionSubscriptions(from, sessionId)),
      ReportEventDelivery: ({ idempotencyKey, ...input }) =>
        asMachine(idempotencyKey, (from) => events.reportDelivery(from, input)),
      // Naming itself at all says that the reader knows workflows' events.
      Events: ({ afterCursor, managerId }) =>
        Stream.unwrap(
          Effect.map(connection, (who) =>
            events.pendingEvents({
              machine: machineOf(who),
              afterCursor,
              workflows: managerId !== undefined
            })
          )
        ),
      ListWorkflows: () => Effect.map(workflows.listWorkflows, (found) => ({ workflows: found })),
      GetWorkflow: ({ workflowId, version }) => workflows.getWorkflow(workflowId, version),
      WriteWorkflowVersion: ({ idempotencyKey, ...input }) =>
        asMachine(idempotencyKey, (from, who) =>
          workflows.writeVersion(from, { ...input, member: namedMemberOf(team, who) })
        ),
      SubscribeWorkflow: ({ idempotencyKey, managerId, ...input }) =>
        asMachine(idempotencyKey, (from, who) =>
          events.subscribeWorkflow(from, {
            ...input,
            managerId: managerNameOf(who, managerId),
            createdBy: authorOf(team, who)
          })
        ),
      EndWorkflowSubscription: ({ idempotencyKey, managerId, ...input }) =>
        asMachine(idempotencyKey, (from, who) =>
          events.endWorkflowSubscription(from, {
            ...input,
            managerId: managerNameOf(who, managerId)
          })
        ),
      ReportWorkflowEventDelivery: ({ idempotencyKey, managerId, ...input }) =>
        asMachine(idempotencyKey, (from, who) =>
          events.reportWorkflowDelivery(from, {
            ...input,
            managerId: managerNameOf(who, managerId)
          })
        ),
      WriteWorkflowPointer: ({ idempotencyKey, entry, ...input }) =>
        asMachine(idempotencyKey, (from, who) =>
          store.writeWorkflowPointer(from, {
            ...input,
            body: {
              ...entry,
              run: { ...entry.run, managerId: managerNameOf(who, entry.run.managerId) }
            }
          })
        )
    })
  })
)
