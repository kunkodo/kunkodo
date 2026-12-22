import { assert, it } from "@effect/vitest"
import { ForgeTokenRejected, type ForgeWriteAccount } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Redacted } from "effect"
import { store } from "./Feed.ts"
import { IntegrationActionFailed } from "./HostTokens.ts"
import { fakeManager, type ManagerHandlers, until } from "./test/FakeManager.ts"

type Account = typeof ForgeWriteAccount.Type
const jira = { provider: "jira", host: "example.atlassian.net" } as const
const github = { provider: "github", host: "github.com" } as const

it.effect("saves, lists and removes this Agent Manager's write tokens, one change per host", () =>
  Effect.gen(function* () {
    const secret = "test-secret"
    const hold = yield* Deferred.make<void>()
    const epoch = store(0)
    let accounts: readonly Account[] = []
    const sent: Array<Parameters<ManagerHandlers["SetForgeWriteToken"]>[0]> = []
    const { client } = yield* fakeManager(
      {
        SetForgeWriteToken: (input) =>
          Effect.gen(function* () {
            sent.push(input)
            yield* Deferred.await(hold)
            const { provider, host } = input
            const account = { provider, host, login: "Engineer" }
            accounts = [...accounts, account]
            return account
          }),
        RemoveForgeWriteToken: ({ host }) =>
          Effect.sync(() => {
            accounts = accounts.filter((account) => account.host !== host)
            return {}
          }),
        ListForgeWriteTokens: () => Effect.sync(() => ({ accounts }))
      },
      undefined,
      undefined,
      epoch.view
    )
    const { writeTokens } = client
    // Read while a view is open, and not before.
    assert.deepStrictEqual(writeTokens.state.getSnapshot(), { status: "idle" })
    const close = writeTokens.open()
    yield* until(() => writeTokens.state.getSnapshot().status === "ready")

    const input = {
      ...jira,
      token: Redacted.make(secret),
      email: "engineer@example.com",
      cloudId: "site-1"
    }
    const saving = yield* Effect.forkChild(Effect.tryPromise(() => writeTokens.set(input)))
    yield* until(() => sent.length === 1)
    assert.deepStrictEqual(writeTokens.pending.getSnapshot(), [{ ...jira, type: "set-token" }])
    const busy = yield* Effect.tryPromise(() => writeTokens.remove(jira)).pipe(Effect.flip)
    assert(busy.cause instanceof IntegrationActionFailed)
    assert.strictEqual(busy.cause.outcome, "busy")
    // Another host is not held up.
    yield* Effect.tryPromise(() => writeTokens.remove(github))
    yield* Deferred.succeed(hold, undefined)
    assert.deepStrictEqual(yield* Fiber.join(saving), { ...jira, login: "Engineer" })
    yield* until(() => writeTokens.state.getSnapshot().snapshot?.accounts.length === 1)
    assert.strictEqual(Redacted.value(sent[0]!.token), secret)
    assert.deepStrictEqual([sent[0]?.email, sent[0]?.cloudId], [input.email, input.cloudId])
    assert.deepStrictEqual(writeTokens.pending.getSnapshot(), [])

    // Another client's change is read on a reconnect.
    accounts = [...accounts, { ...github, login: "engineer" }]
    epoch.set(1)
    yield* until(() => writeTokens.state.getSnapshot().snapshot?.accounts.length === 2)
    yield* Effect.tryPromise(() => writeTokens.remove(jira))
    yield* until(() => writeTokens.state.getSnapshot().snapshot?.accounts.length === 1)
    close()
  })
)

it.effect("says why a write token was refused, without the token or its account's email", () =>
  Effect.gen(function* () {
    const secret = "test-secret"
    const email = "engineer@example.com"
    let calls = 0
    const { client } = yield* fakeManager({
      SetForgeWriteToken: () =>
        Effect.suspend(() => {
          calls++
          return Effect.fail(
            new ForgeTokenRejected({
              ...jira,
              problem: "cloud_id_needed",
              message: `No cloud ID for ${email} with ${secret}`
            })
          )
        }),
      ListForgeWriteTokens: () => Effect.succeed({ accounts: [] })
    })
    const { writeTokens } = client
    const attempt = (fields: object) =>
      Effect.tryPromise(() =>
        writeTokens.set({ ...jira, token: Redacted.make(secret), ...fields })
      ).pipe(
        Effect.flip,
        Effect.map(({ cause }) => cause)
      )
    const refused = yield* attempt({ email })
    assert(refused instanceof IntegrationActionFailed)
    assert.deepStrictEqual([refused.outcome, refused.problem], ["rejected", "cloud_id_needed"])
    // A Jira site's token needs its account's email: it is not sent without one.
    const invalid = yield* attempt({})
    assert(invalid instanceof IntegrationActionFailed)
    assert.strictEqual(invalid.outcome, "invalid")
    assert.strictEqual(calls, 1)
    for (const held of [refused, invalid, writeTokens.state.getSnapshot()]) {
      const said = JSON.stringify(held) + String(held)
      assert.notInclude(said, secret)
      assert.notInclude(said, email)
    }
  })
)
