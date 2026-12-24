import {
  ClientCoordinatorRpcs,
  IdempotencyKeyReused,
  TeamAccessDenied,
  TeamRecordNotFound,
  type Attachment,
  type Author,
  type MachineId,
  type Member,
  type SessionId,
  type TeamIdentity
} from "@kunkodo/protocol"
import { Effect, Schedule, Schema } from "effect"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { type FeedStatus, type Store, store, waitFor } from "./Feed.ts"
import {
  type Coordinator,
  type CoordinatorRuntime,
  sameChange,
  type workstreamCollections
} from "./WorkstreamCollections.ts"

type TeamMethod =
  | "Invite"
  | "WithdrawInvitation"
  | "ChangeMemberRole"
  | "RevokeMachine"
  | "RevokeMember"
  | "RenameSelf"

type Input<M extends TeamMethod> = Parameters<Coordinator[M]>[0]
type Receipt<M extends TeamMethod> = Effect.Success<ReturnType<Coordinator[M]>>

export type TeamSubmission = {
  [M in TeamMethod]: { readonly method: M; readonly input: Input<M> }
}[TeamMethod]

type Refusal = TeamAccessDenied | TeamRecordNotFound | IdempotencyKeyReused
const isRefusal = Schema.is(
  Schema.Union([TeamAccessDenied, TeamRecordNotFound, IdempotencyKeyReused])
)

type Outcome =
  | { readonly status: "confirmed" | "sent-but-unconfirmed" }
  | { readonly status: "failed"; readonly reason: "invalid" | "offline" | "superseded" }
  | { readonly status: "failed"; readonly reason: "refused"; readonly refusal: Refusal }

export type TeamActionState = TeamSubmission &
  (Outcome | { readonly status: "sending" | "confirming" })

export type TeamActionResult<M extends TeamMethod> = Outcome & { readonly receipt?: Receipt<M> }

type Collections = ReturnType<typeof workstreamCollections>
type Feed = Collections["members"] | Collections["machines"] | Collections["invitations"]
type Position = ReturnType<Collections["members"]["state"]["getSnapshot"]>["position"]
type Listing = Pick<
  Effect.Success<ReturnType<Coordinator["ListMembers"]>>,
  "self" | "localMemberId"
>

// A replay from a replacement database has a new identity, even if its first cursor agrees.
const sameLog = (before: Position, after: Position) =>
  before != null && after != null
    ? before.log === after.log && sameChange(before.first, after.first)
    : before === after

export function resolveAuthor(author: Author, member?: Member, self?: TeamIdentity) {
  return {
    ...author,
    name: member !== undefined && member.id === author.memberId ? member.name : author.name,
    writtenName: author.name,
    isYou: self !== undefined && self.memberId === author.memberId
  }
}

export function teamClient(
  runtime: CoordinatorRuntime,
  { members, machines, invitations }: Collections,
  machineId: MachineId | undefined,
  hasLocalSession: (id: SessionId) => boolean,
  localList?: Store<{ readonly status: FeedStatus }>
) {
  const identity = store<TeamIdentity | undefined>(undefined)
  let listing: Listing | undefined
  const readOwnership = () => ({
    localMemberId: listing?.localMemberId,
    localSessionsReady: localList === undefined || localList.getSnapshot().status === "live"
  })
  const ownership = store(readOwnership())
  const publishOwnership = () => ownership.set(readOwnership())
  let unwatchOwnership: (() => void) | undefined
  let read: AbortController | undefined
  let identityPosition: Position
  const refreshIdentity = () => {
    const { status, position } = members.state.getSnapshot()
    if (status !== "live" || !sameLog(identityPosition, position)) {
      read?.abort()
      read = undefined
      listing = undefined
      identityPosition = position
      publishOwnership()
    }
    if (status !== "live") return identity.set(undefined)
    const self = listing?.self
    if (self !== undefined) {
      const member = members.collection.base.get(self.memberId)
      const before = identity.view.getSnapshot()
      if (member === undefined || member.revoked !== undefined) identity.set(undefined)
      else if (before?.memberId !== self.memberId || before.role !== member.role)
        identity.set({ ...self, role: member.role })
      return
    }
    if (read !== undefined) return
    const request = new AbortController()
    read = request
    void runtime
      .runPromise(
        Effect.flatMap(CoordinatorClient, (rpc) => rpc.ListMembers({})).pipe(
          Effect.timeout("15 seconds"),
          Effect.retry({
            schedule: Schedule.min([Schedule.exponential(250), Schedule.spaced(5000)]),
            while: (error) => error._tag !== "TeamAccessDenied"
          }),
          // A refusal settles this reading until the feed connects again.
          Effect.catchTag("TeamAccessDenied", () => Effect.undefined)
        ),
        { signal: request.signal }
      )
      .then(
        (result) => {
          if (read !== request || result === undefined) return
          const { self: connected, localMemberId } = result
          listing = {
            ...(connected === undefined ? {} : { self: connected }),
            ...(localMemberId === undefined ? {} : { localMemberId })
          }
          publishOwnership()
          if (connected !== undefined) refreshIdentity()
        },
        () => {
          if (read === request) read = undefined
        }
      )
  }

  type Attempt = {
    readonly submission: TeamSubmission
    readonly key: string
    readonly slot: string
    readonly abort: AbortController
    state: TeamActionState
  }
  const attempts = new Map<string, Attempt>()
  const active = new Set<Attempt>()
  const actions = store<readonly TeamActionState[]>([])
  const publish = () => actions.set(Array.from(attempts.values(), (attempt) => attempt.state))
  let unsubscribe: (() => void) | undefined

  async function dispatch<M extends TeamMethod>(
    submission: TeamSubmission,
    slot: string,
    feed: Feed,
    send: (rpc: Coordinator) => Effect.Effect<Receipt<M>, unknown>,
    recordId: (receipt: Receipt<M>) => string
  ): Promise<TeamActionResult<M>> {
    const start = feed.state.getSnapshot()
    const attempt: Attempt = {
      submission,
      key: submission.input.idempotencyKey,
      slot,
      abort: new AbortController(),
      state: { ...submission, status: "sending" }
    }
    attempts.set(slot, attempt)
    active.add(attempt)
    publish()
    const finish = (outcome: Outcome, receipt?: Receipt<M>): TeamActionResult<M> => {
      attempt.state = { ...submission, ...outcome }
      if (attempts.get(slot) === attempt) publish()
      return receipt === undefined ? outcome : { ...outcome, receipt }
    }
    let sent = false
    let lost = false
    let receipt: Receipt<M> | undefined
    const checkFeed = () => {
      const next = feed.state.getSnapshot()
      // An empty log gets its first record on the first write.
      if (
        next.status !== "live" ||
        (start.position != null && !sameLog(start.position, next.position))
      )
        lost = true
    }
    const unwatch = feed.state.subscribe(checkFeed)
    try {
      if (start.status !== "live") return finish({ status: "failed", reason: "offline" })
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const rpc = yield* CoordinatorClient
          const schema = ClientCoordinatorRpcs.requests.get(submission.method)!.payloadSchema
          const validated = yield* Schema.encodeUnknownEffect(schema)(submission.input).pipe(
            Effect.as(true),
            Effect.catchTag("SchemaError", () => Effect.succeed(false))
          )
          if (!validated) return { status: "failed", reason: "invalid" } as const
          checkFeed()
          if (lost) return { status: "failed", reason: "offline" } as const
          if (attempts.get(slot) !== attempt)
            return { status: "failed", reason: "superseded" } as const
          sent = true
          const answer = yield* send(rpc)
          receipt = answer
          const id = recordId(answer)
          attempt.state = { ...submission, status: "confirming" }
          if (attempts.get(slot) === attempt) publish()
          const observed = yield* waitFor(
            feed.state,
            ({ position }) =>
              lost ||
              ((position?.last.cursor ?? 0) >= answer.cursor &&
                (feed.collection.base.get(id)?.cursor ?? 0) >= answer.cursor)
          )
          return {
            status: lost || observed.status !== "live" ? "sent-but-unconfirmed" : "confirmed"
          } as const
        }).pipe(Effect.timeout("15 seconds")),
        { signal: attempt.abort.signal }
      )
      return finish(result, receipt)
    } catch (error) {
      return finish(
        !sent
          ? { status: "failed", reason: "offline" }
          : isRefusal(error)
            ? { status: "failed", reason: "refused", refusal: error }
            : { status: "sent-but-unconfirmed" },
        receipt
      )
    } finally {
      unwatch()
      active.delete(attempt)
    }
  }

  function submit(
    submission: Extract<TeamSubmission, { method: "Invite" }>
  ): Promise<TeamActionResult<"Invite">>
  function submit(submission: TeamSubmission): Promise<TeamActionResult<TeamMethod>>
  function submit(submission: TeamSubmission) {
    switch (submission.method) {
      case "Invite":
        return dispatch<"Invite">(
          submission,
          `invite:${submission.input.idempotencyKey}`,
          invitations,
          (rpc) => rpc.Invite(submission.input),
          (receipt) => receipt.invitation.id
        )
      case "WithdrawInvitation":
        return dispatch<"WithdrawInvitation">(
          submission,
          `invitation:${submission.input.invitationId}`,
          invitations,
          (rpc) => rpc.WithdrawInvitation(submission.input),
          (receipt) => receipt.invitation.id
        )
      case "ChangeMemberRole":
        return dispatch<"ChangeMemberRole">(
          submission,
          `role:${submission.input.memberId}`,
          members,
          (rpc) => rpc.ChangeMemberRole(submission.input),
          (receipt) => receipt.member.id
        )
      case "RevokeMachine":
        return dispatch<"RevokeMachine">(
          submission,
          `machine:${submission.input.machineId}`,
          machines,
          (rpc) => rpc.RevokeMachine(submission.input),
          (receipt) => receipt.machine.id
        )
      case "RevokeMember":
        return dispatch<"RevokeMember">(
          submission,
          `revoke:${submission.input.memberId}`,
          members,
          (rpc) => rpc.RevokeMember(submission.input),
          (receipt) => receipt.member.id
        )
      case "RenameSelf":
        return dispatch<"RenameSelf">(
          submission,
          "rename-self",
          members,
          (rpc) => rpc.RenameSelf(submission.input),
          (receipt) => receipt.member.id
        )
    }
  }

  return {
    start() {
      unsubscribe ??= members.state.subscribe(refreshIdentity)
      if (unwatchOwnership === undefined) {
        const memberChanges = members.collection.subscribeChanges(publishOwnership)
        const machineChanges = machines.collection.subscribeChanges(publishOwnership)
        const unwatchList = localList?.subscribe(publishOwnership)
        unwatchOwnership = () => {
          memberChanges.unsubscribe()
          machineChanges.unsubscribe()
          unwatchList?.()
        }
      }
      refreshIdentity()
    },
    cleanup() {
      unsubscribe?.()
      unsubscribe = undefined
      unwatchOwnership?.()
      unwatchOwnership = undefined
      read?.abort()
      read = undefined
      listing = undefined
      publishOwnership()
      identity.set(undefined)
      for (const attempt of active) attempt.abort.abort()
      attempts.clear()
      publish()
    },
    client: {
      members: members.collection,
      memberState: members.state,
      machines: machines.collection,
      machineState: machines.state,
      invitations: invitations.collection,
      invitationState: invitations.state,
      identity: identity.view,
      /** Subscribe to this store when rendering `sessionOwnership`. */
      ownershipState: ownership.view,
      teamActions: actions.view,
      invite: (input: Input<"Invite">) => submit({ method: "Invite", input: { ...input } }),
      submitTeamAction: (submission: TeamSubmission) => submit(structuredClone(submission)),
      retryTeamAction(key: string) {
        const attempt = Array.from(attempts.values()).find((candidate) => candidate.key === key)
        if (
          attempt?.state.status === "sent-but-unconfirmed" ||
          (attempt?.state.status === "failed" && attempt.state.reason === "offline")
        )
          return submit(attempt.submission)
      },
      dismissTeamAction(key: string) {
        const attempt = Array.from(attempts.values()).find((candidate) => candidate.key === key)
        if (attempt && !active.has(attempt)) {
          attempts.delete(attempt.slot)
          publish()
        }
      },
      author(author: Author) {
        const member =
          author.memberId === undefined ? undefined : members.collection.get(author.memberId)
        return resolveAuthor(author, member, identity.view.getSnapshot())
      },
      sessionOwnership(attachment: Pick<Attachment, "sessionId" | "machineId">) {
        const { localMemberId, localSessionsReady } = ownership.view.getSnapshot()
        const machine =
          attachment.machineId === undefined
            ? undefined
            : machines.collection.get(attachment.machineId)
        const memberId = attachment.machineId === undefined ? localMemberId : machine?.memberId
        return {
          memberId,
          member: memberId === undefined ? undefined : members.collection.get(memberId),
          machine,
          readOnly: hasLocalSession(attachment.sessionId)
            ? false
            : machineId !== attachment.machineId || localSessionsReady
              ? true
              : ("unknown" as const)
        }
      }
    }
  }
}
