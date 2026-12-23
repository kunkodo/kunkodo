import { assert, describe, it } from "@effect/vitest"
import type { MachinePrincipal } from "@kunkodo/local-server"
import { ManagerId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { ChangeLog } from "./ChangeLog.ts"
import { TeamStore } from "./TeamStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"
import { dialects } from "./test/Dialects.ts"
import { storesOn } from "./test/TestStores.ts"

const local = { type: "local" } as const

for (const [dialect, db] of dialects) {
  describe(`TeamStore on ${dialect}`, () => {
    it.effect(
      "keeps the solo engineer and client scope when an existing database gets a public address",
      () =>
        Effect.gen(function* () {
          const team = yield* TeamStore
          const store = yield* WorkstreamStore
          const old = yield* store.createWorkstream(
            { scope: { client: true }, key: "create" },
            { title: "Before upgrading" }
          )
          let wroteAdminCode = false
          yield* team.initialize("Ada", () =>
            Effect.sync(() => {
              wroteAdminCode = true
            })
          )
          assert.isFalse(wroteAdminCode)
          yield* team.initialize("Different environment")
          const engineer = yield* team.actor(local)
          assert.include(engineer, { role: "admin", name: "Ada" })
          const replay = yield* store.createWorkstream(
            { scope: { member: engineer.id }, key: "create" },
            { title: "Retry" }
          )
          assert.deepStrictEqual(replay, old)
          const log = yield* ChangeLog
          const page = yield* log.readPage({ limit: 100 })
          assert.deepStrictEqual(
            page.changes.map(({ change }) => change.type),
            ["workstream", "member"]
          )
        }).pipe(Effect.provide(storesOn(db)))
    )

    it.effect("consumes codes once, omits secrets from changes, and refuses an expired code", () =>
      Effect.gen(function* () {
        const team = yield* TeamStore
        const log = yield* ChangeLog
        yield* team.initialize("Ada")
        const invited = yield* team.invite(local, "invite", "Grace")
        assert.isDefined(invited.code)
        if (invited.code === undefined) return yield* Effect.die("The first reply needs a code")
        const { code, ...receipt } = invited
        assert.deepStrictEqual(yield* team.invite(local, "invite", "Grace"), receipt)
        const input = { code, label: "Laptop", managerId: ManagerId.make("manager-id") }
        const results = yield* Effect.all(
          [Effect.result(team.enroll(input)), Effect.result(team.enroll(input))],
          { concurrency: 2 }
        )
        assert.deepStrictEqual(results.map((result) => result._tag).toSorted(), [
          "Failure",
          "Success"
        ])
        const { machines } = yield* team.list(local)
        assert.lengthOf(machines, 1)
        const [machine] = machines
        if (machine === undefined) return yield* Effect.die("Enrolment must record a machine")
        const credential = yield* team.credential(machine.id)
        assert.isDefined(credential)
        assert.strictEqual(machine.managerId, input.managerId)
        const expired = yield* team.invite(local, "expire", "Expired")
        yield* TestClock.adjust("24 hours")
        const before = yield* log.readPage({ limit: 100 })
        assert.strictEqual(
          (yield* team.enroll({ code: expired.code ?? "", label: "Late" }).pipe(Effect.flip))._tag,
          "EnrollmentRefused"
        )
        assert.deepStrictEqual(yield* log.readPage({ limit: 100 }), before)
        assert.isFalse(JSON.stringify(before).includes(code))
        assert.isFalse(JSON.stringify(before).includes("code_hash"))
        assert.isFalse(JSON.stringify(before).includes("secret"))
      }).pipe(Effect.provide(storesOn(db)))
    )

    it.effect("withdraws invitations and expires them when the inviter loses authority", () =>
      Effect.gen(function* () {
        const team = yield* TeamStore
        const log = yield* ChangeLog
        yield* team.initialize("Ada")
        const ada = yield* team.actor(local)
        const joining = yield* team.invite(local, "grace", "Grace")
        const { machineId } = yield* team.enroll({ code: joining.code ?? "", label: "Laptop" })
        const credential = yield* team.credential(machineId)
        if (credential === undefined) return yield* Effect.die("Grace's machine was enrolled")
        const grace: MachinePrincipal = {
          type: "machine",
          machineId,
          memberId: credential.memberId
        }
        const withdrawn = yield* team.invite(local, "withdraw-me", "Other")
        const refusedWithdrawal = yield* team
          .withdrawInvitation(grace, "withdraw", withdrawn.invitation.id)
          .pipe(Effect.flip)
        assert.include(refusedWithdrawal, { _tag: "TeamAccessDenied", reason: "admin_required" })
        const receipt = yield* team.withdrawInvitation(local, "withdraw", withdrawn.invitation.id)
        assert.deepStrictEqual(
          yield* team.withdrawInvitation(local, "withdraw", withdrawn.invitation.id),
          receipt
        )
        const withdrawUsed = yield* team
          .withdrawInvitation(local, "used", joining.invitation.id)
          .pipe(Effect.flip)
        assert.include(withdrawUsed, { _tag: "TeamRecordNotFound", record: "invitation" })
        const refusedEnrollment = yield* team
          .enroll({ code: withdrawn.code ?? "", label: "Laptop" })
          .pipe(Effect.flip)
        assert.strictEqual(refusedEnrollment._tag, "EnrollmentRefused")

        yield* team.changeRole(local, "promote", grace.memberId, "admin")
        const named = yield* team.invite(grace, "named", "New member")
        const own = yield* team.invite(grace, "own")
        assert.strictEqual(named.invitation.invitedBy, grace.memberId)
        yield* TestClock.adjust(1)
        const demoted = yield* team.changeRole(local, "demote", grace.memberId, "member")
        const afterDemotion = yield* log.readPage({ afterCursor: own.cursor, limit: 10 })
        assert.deepStrictEqual(
          afterDemotion.changes.map(({ change }) => change),
          [
            { type: "invitation", invitation: { ...named.invitation, expires: 1 }, actor: ada.id },
            { type: "member", member: demoted.member, actor: ada.id }
          ]
        )
        assert.strictEqual(
          (yield* team.enroll({ code: named.code ?? "", label: "Laptop" }).pipe(Effect.flip))._tag,
          "EnrollmentRefused"
        )
        yield* team.enroll({ code: own.code ?? "", label: "Second laptop" })

        yield* team.changeRole(local, "promote-again", grace.memberId, "admin")
        const another = yield* team.invite(grace, "another-member", "Another member")
        const personal = yield* team.invite(grace, "personal")
        yield* TestClock.adjust(1)
        yield* team.revokeMember(local, "revoke", grace.memberId)
        const afterRevocation = yield* log.readPage({ afterCursor: personal.cursor, limit: 10 })
        assert.sameDeepMembers(
          afterRevocation.changes
            .map(({ change }) => change)
            .filter(({ type }) => type === "invitation"),
          [another, personal].map(({ invitation }) => ({
            type: "invitation" as const,
            invitation: { ...invitation, expires: 2 },
            actor: ada.id
          }))
        )
        for (const invitation of [another, personal]) {
          const refused = yield* team
            .enroll({ code: invitation.code ?? "", label: "Laptop" })
            .pipe(Effect.flip)
          assert.strictEqual(refused._tag, "EnrollmentRefused")
        }
      }).pipe(Effect.provide(storesOn(db)))
    )

    it.effect("checks the current role and revokes every machine of the member", () =>
      Effect.gen(function* () {
        const team = yield* TeamStore
        yield* team.initialize("Ada")
        const engineer = yield* team.actor(local)
        const last = yield* team.changeRole(local, "last", engineer.id, "member").pipe(Effect.flip)
        assert.include(last, { _tag: "TeamAccessDenied", reason: "last_admin" })
        const { code } = yield* team.invite(local, "new", "Grace")
        const first = yield* team.enroll({ code: code ?? "", label: "One" })
        const {
          machines: [machine]
        } = yield* team.list(local)
        if (machine === undefined) return yield* Effect.die("No machine after enrolment")
        const grace: MachinePrincipal = {
          type: "machine",
          machineId: first.machineId,
          memberId: machine.memberId
        }
        const denied = yield* team.invite(grace, "new", "Other person").pipe(Effect.flip)
        assert.include(denied, { _tag: "TeamAccessDenied", reason: "admin_required" })
        const added = yield* team.invite(grace, "second")
        const second = yield* team.enroll({ code: added.code ?? "", label: "Two" })
        yield* team.changeRole(local, "promote", grace.memberId, "admin")
        yield* team.invite(grace, "new", "Other person")
        yield* team.changeRole(local, "demote", grace.memberId, "member")
        // Demotion also refuses a replay of what had been allowed as an admin.
        const replay = yield* team.invite(grace, "new", "Other person").pipe(Effect.flip)
        assert.include(replay, { _tag: "TeamAccessDenied", reason: "admin_required" })
        const renamed = yield* team.rename(grace, "rename", "Grace Hopper")
        assert.include(renamed.member, { id: grace.memberId, name: "Grace Hopper" })
        yield* team.revokeMember(local, "revoke", grace.memberId)
        assert.isUndefined(yield* team.credential(first.machineId))
        assert.isUndefined(yield* team.credential(second.machineId))
        const revoked = yield* team.list(grace).pipe(Effect.flip)
        assert.include(revoked, { _tag: "TeamAccessDenied", reason: "member_required" })
      }).pipe(Effect.provide(storesOn(db)))
    )
  })
}
