import { assert, describe, it } from "@effect/vitest"
import {
  InvitationId,
  MachineId,
  MemberId,
  type Member,
  type Invitation,
  StoreError,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { coordinatorLog, fakeCoordinator } from "./test/FakeCoordinator.ts"
import { until } from "./test/FakeManager.ts"
import { sessionId } from "./test/Updates.ts"

const member: Member = {
  id: MemberId.make("01960000-1111-7111-8111-111111111101"),
  name: "Ada",
  role: "admin",
  created: 1
}

const invitation: Invitation = {
  id: InvitationId.make("01960000-1111-7111-8111-111111111102"),
  created: 3,
  expires: 10,
  role: "member",
  invitedBy: member.id,
  name: "Grace"
}

it.effect("confirms a write on a resumed projection of the same log", () =>
  Effect.gen(function* () {
    const log = coordinatorLog()
    log.append({ type: "member", member })
    const client = yield* fakeCoordinator(log, {
      Invite: () =>
        Effect.sync(() => ({ invitation, cursor: log.append({ type: "invitation", invitation }) }))
    })
    client.start()
    yield* until(() => client.invitationState.getSnapshot().status === "live")
    yield* log.disconnect()
    yield* until(() => client.invitationState.getSnapshot().status === "retrying")
    yield* TestClock.adjust(250)
    yield* until(() => client.invitationState.getSnapshot().status === "live")
    const result = yield* Effect.promise(() =>
      client.invite({ name: "Grace", idempotencyKey: "resumed" })
    )
    assert.strictEqual(result.status, "confirmed")
  })
)

it.effect("retries the connection identity read on a quiet log", () =>
  Effect.gen(function* () {
    const log = coordinatorLog()
    log.append({ type: "member", member })
    let reads = 0
    const client = yield* fakeCoordinator(log, {
      ListMembers: () =>
        ++reads === 1
          ? Effect.fail(new StoreError({ message: "busy" }))
          : Effect.succeed({
              members: [member],
              machines: [],
              self: { memberId: member.id, role: member.role }
            })
    })
    client.start()
    yield* until(() => reads === 1)
    yield* TestClock.adjust("5 seconds")
    yield* until(() => client.identity.getSnapshot() !== undefined)
    assert.strictEqual(reads, 2)
  })
)

it.effect(
  "flags the first attachment on the Coordinator’s own machine once teammates are enrolled",
  () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "member", member })
      const client = yield* fakeCoordinator(log)
      client.start()
      yield* until(
        () =>
          client.attachmentState.getSnapshot().status === "live" &&
          client.memberState.getSnapshot().status === "live"
      )
      assert.isFalse(client.firstAttachmentSharesTranscript(sessionId))
      log.append({
        type: "member",
        member: {
          ...member,
          id: MemberId.make("01960000-1111-7111-8111-111111111105"),
          role: "member"
        }
      })
      yield* until(() => client.members.size === 2)
      assert.isTrue(client.firstAttachmentSharesTranscript(sessionId))
    })
)

describe("team actions", () => {
  it.effect(
    "confirms the invitation only after the feed and returns the code only to its caller",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "member", member })
        const code = "abcdefghijklmnopqrstuv"
        const client = yield* fakeCoordinator(log, {
          Invite: () => Effect.succeed({ invitation, cursor: 2, code })
        })
        client.start()
        yield* until(() => client.invitationState.getSnapshot().status === "live")
        const making = yield* Effect.forkScoped(
          Effect.promise(() => client.invite({ name: "Grace", idempotencyKey: "invite-grace" }))
        )
        yield* until(() => client.teamActions.getSnapshot()[0]?.status === "confirming")
        assert.isUndefined(client.invitations.get(invitation.id))
        assert.notInclude(JSON.stringify(client.teamActions.getSnapshot()), code)
        log.append({ type: "invitation", invitation })
        const result = yield* Fiber.join(making)
        assert.strictEqual(result.status, "confirmed")
        assert.strictEqual(result.receipt?.code, code)
        assert.notInclude(JSON.stringify(client.invitations.get(invitation.id)), code)
        assert.notInclude(JSON.stringify(client.teamActions.getSnapshot()), code)
      })
  )

  it.effect("keeps a lost reply unconfirmed and resends only the submitted fields and key", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "member", member })
      const seen: unknown[] = []
      let cursor = 0
      const client = yield* fakeCoordinator(log, {
        Invite: (input) =>
          Effect.gen(function* () {
            seen.push(input)
            if (seen.length === 1) {
              cursor = log.append({ type: "invitation", invitation })
              return yield* new StoreError({ message: "Reply unavailable" })
            }
            return { invitation, cursor }
          })
      })
      client.start()
      yield* until(() => client.invitationState.getSnapshot().status === "live")
      const submitted = { name: "Grace", idempotencyKey: "keep-key" }
      const first = yield* Effect.promise(() => client.invite(submitted))
      assert.strictEqual(first.status, "sent-but-unconfirmed")
      submitted.name = "The draft changed"
      const second = yield* Effect.promise(() => client.retryTeamAction("keep-key")!)
      assert.strictEqual(second.status, "confirmed")
      assert.deepStrictEqual(seen, [
        { name: "Grace", idempotencyKey: "keep-key" },
        { name: "Grace", idempotencyKey: "keep-key" }
      ])
    })
  )

  it.effect(
    "keeps the newer rename when an older receipt arrives, and resolves authors from the feed",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "member", member })
        const released = yield* Deferred.make<void>()
        const client = yield* fakeCoordinator(log, {
          ListMembers: () =>
            Effect.succeed({
              members: [member],
              machines: [],
              localMemberId: member.id,
              self: { memberId: member.id, role: member.role }
            }),
          RenameSelf: ({ name }) =>
            Effect.gen(function* () {
              const renamed = { ...member, name }
              const cursor = log.append({ type: "member", member: renamed })
              if (name === "First") yield* Deferred.await(released)
              return { cursor, member: renamed }
            })
        })
        client.start()
        yield* until(() => client.identity.getSnapshot()?.memberId === member.id)
        const first = yield* Effect.forkScoped(
          Effect.promise(() =>
            client.submitTeamAction({
              method: "RenameSelf",
              input: { name: "First", idempotencyKey: "first" }
            })
          )
        )
        yield* until(() => client.members.get(member.id)?.name === "First")
        const second = yield* Effect.promise(() =>
          client.submitTeamAction({
            method: "RenameSelf",
            input: { name: "Second", idempotencyKey: "second" }
          })
        )
        assert.strictEqual(second.status, "confirmed")
        yield* Deferred.succeed(released, undefined)
        yield* Fiber.join(first)
        assert.strictEqual(client.teamActions.getSnapshot()[0]?.input.idempotencyKey, "second")
        assert.deepStrictEqual(
          client.author({ type: "person", name: member.name, memberId: member.id }),
          {
            type: "person",
            name: "Second",
            memberId: member.id,
            writtenName: member.name,
            isYou: true
          }
        )
        log.append({ type: "member", member: { ...member, name: "Second", role: "member" } })
        yield* until(() => client.identity.getSnapshot()?.role === "member")
      })
  )

  it.effect("bounds a missing receipt even if the feed has a matching change", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "member", member })
      const client = yield* fakeCoordinator(log, {
        Invite: () =>
          Effect.andThen(
            Effect.sync(() => log.append({ type: "invitation", invitation })),
            Effect.never
          )
      })
      client.start()
      yield* until(() => client.invitationState.getSnapshot().status === "live")
      const write = yield* Effect.forkScoped(
        Effect.promise(() => client.invite({ name: "Grace", idempotencyKey: "lost-reply" }))
      )
      yield* until(() => client.invitations.has(invitation.id))
      yield* TestClock.adjust("15 seconds")
      assert.strictEqual((yield* Fiber.join(write)).status, "sent-but-unconfirmed")
    })
  )

  it.effect(
    "reads a teammate’s machine and member from the feed and refuses to attach their session",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        const machineId = MachineId.make("01960000-1111-7111-8111-111111111103")
        const machine = { id: machineId, label: "Laptop", memberId: member.id, created: 2 }
        const attachment = {
          sessionId,
          workstreamId: WorkstreamId.make("01960000-1111-7111-8111-111111111104"),
          attachedAt: 3,
          machineId
        }
        log.append({ type: "member", member })
        log.append({ type: "machine", machine })
        log.append({ type: "session_attached", attachment })
        const client = yield* fakeCoordinator(log)
        client.start()
        yield* until(
          () =>
            client.attachmentState.getSnapshot().status === "live" &&
            client.memberState.getSnapshot().status === "live" &&
            client.machineState.getSnapshot().status === "live"
        )
        const known = client.membership(sessionId)
        assert.isDefined(known)
        assert.deepInclude(client.sessionOwnership(known!), { readOnly: true, memberId: member.id })
        assert.strictEqual(client.sessionOwnership(known!).machine?.label, machine.label)
        assert.isFalse(client.canAttachSession(sessionId))
        const result = yield* Effect.promise(() =>
          client
            .attachSession({
              sessionId,
              workstreamId: attachment.workstreamId,
              idempotencyKey: "attach"
            })
            .then(
              () => undefined,
              (reason: unknown) => reason
            )
        )
        assert.deepInclude(result, { _tag: "SessionNotOnMachine", sessionId })
      })
  )
})
