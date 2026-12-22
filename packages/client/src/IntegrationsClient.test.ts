import { assert, it } from "@effect/vitest"
import { ForgeTokenRejected, type Integration, StoreError } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { store } from "./Feed.ts"
import { IntegrationActionFailed } from "./HostTokens.ts"
import { listedJiraSites } from "./IntegrationsClient.ts"
import { coordinatorLog, fakeCoordinator } from "./test/FakeCoordinator.ts"
import { until } from "./test/FakeManager.ts"

const github = { provider: "github", host: "github.com" } as const
const integration: Integration = {
  ...github,
  login: "engineer",
  status: { type: "ok" },
  lastPolledAt: null,
  rateLimitRemaining: null
}
const listed = (value: Integration) => ({
  integrations: [value],
  hostsWithoutToken: [{ provider: "gitea", host: "gitea.example" }]
})

it.effect("re-reads when a view opens or reconnects and ignores an outdated read", () =>
  Effect.gen(function* () {
    const epoch = store(0)
    const oldRead = yield* Deferred.make<ReturnType<typeof listed>>()
    let calls = 0
    const client = yield* fakeCoordinator(
      coordinatorLog(),
      {
        ListIntegrations: () =>
          Effect.gen(function* () {
            if (++calls === 1) return yield* Deferred.await(oldRead)
            return listed({ ...integration, lastPolledAt: calls, rateLimitRemaining: 50 })
          })
      },
      undefined,
      undefined,
      epoch.view
    )
    assert.strictEqual(calls, 0)
    const close = client.openIntegrations()
    yield* until(() => calls === 1)
    epoch.set(1)
    yield* until(() => client.integrations.getSnapshot().status === "ready")
    yield* Deferred.succeed(oldRead, listed(integration))
    assert.deepStrictEqual(
      client.integrations.getSnapshot().snapshot,
      listed({
        ...integration,
        lastPolledAt: 2,
        rateLimitRemaining: 50
      })
    )

    close()
    epoch.set(2)
    assert.strictEqual(calls, 2)
    const closeAgain = client.openIntegrations()
    yield* until(
      () => client.integrations.getSnapshot().snapshot?.integrations[0]?.lastPolledAt === 3
    )
    closeAgain()
  })
)

it.effect(
  "sends a token once, tracks the host without the secret, and refreshes after removal",
  () =>
    Effect.gen(function* () {
      const epoch = store(0)
      const hold = yield* Deferred.make<void>()
      const token = Redacted.make("test-secret")
      let sent = 0
      let removed = 0
      let current: Integration | undefined
      const client = yield* fakeCoordinator(
        coordinatorLog(),
        {
          SetForgeToken: (input) =>
            Effect.gen(function* () {
              assert.isTrue(Redacted.value(input.token) === Redacted.value(token))
              sent++
              yield* Deferred.await(hold)
              current = integration
              return { integration }
            }),
          RemoveForgeToken: () =>
            Effect.sync(() => {
              removed++
              current = undefined
              return {}
            }),
          ListIntegrations: () =>
            Effect.sync(() =>
              current ? listed(current) : { integrations: [], hostsWithoutToken: [github] }
            )
        },
        undefined,
        undefined,
        epoch.view
      )
      const close = client.openIntegrations()
      yield* until(() => client.integrations.getSnapshot().status === "ready")
      const writing = yield* Effect.forkChild(
        Effect.tryPromise(() => client.setForgeToken({ ...github, token }))
      )
      yield* until(() => sent === 1)
      assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [
        { ...github, type: "set-token" }
      ])
      const busy = yield* Effect.tryPromise(() => client.removeForgeToken(github)).pipe(Effect.flip)
      assert(busy.cause instanceof IntegrationActionFailed)
      assert.strictEqual(busy.cause.outcome, "busy")
      epoch.set(1)
      yield* Deferred.succeed(hold, undefined)
      yield* Fiber.join(writing)
      yield* until(
        () => client.integrations.getSnapshot().snapshot?.integrations[0]?.login === "engineer"
      )
      assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [])

      yield* Effect.tryPromise(() => client.removeForgeToken(github))
      yield* until(
        () => client.integrations.getSnapshot().snapshot?.hostsWithoutToken[0]?.host === github.host
      )
      assert.strictEqual(removed, 1)
      assert.strictEqual(sent, 1)
      close()
    })
)

it.effect("keeps a submitted token out of validation and RPC errors and never retries it", () =>
  Effect.gen(function* () {
    const epoch = store(0)
    const secret = "test-secret"
    let sent = 0
    const client = yield* fakeCoordinator(
      coordinatorLog(),
      {
        SetForgeToken: () =>
          Effect.sync(() => {
            sent++
          }).pipe(Effect.andThen(Effect.fail(new StoreError({ message: secret }))))
      },
      undefined,
      undefined,
      epoch.view
    )
    const rejected = yield* Effect.tryPromise(() =>
      client.setForgeToken({ ...github, token: Redacted.make(secret) })
    ).pipe(Effect.flip)
    assert(rejected.cause instanceof IntegrationActionFailed)
    assert.strictEqual(rejected.cause.outcome, "rejected")
    assert.notInclude(JSON.stringify(rejected), secret)

    const invalid = yield* Effect.tryPromise(() =>
      client.setForgeToken({ ...github, token: Redacted.make(` ${secret}`) })
    ).pipe(Effect.flip)
    epoch.set(1)
    assert(invalid.cause instanceof IntegrationActionFailed)
    assert.strictEqual(invalid.cause.outcome, "invalid")
    assert.notInclude(JSON.stringify(invalid), secret)
    assert.strictEqual(sent, 1)
    assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [])
  })
)

it.effect("times out each token mutation without keeping the host busy or retrying", () =>
  Effect.gen(function* () {
    let sends = 0
    const hold = Effect.gen(function* () {
      sends++
      return yield* Effect.never
    })
    const client = yield* fakeCoordinator(coordinatorLog(), {
      SetForgeToken: () => hold,
      RemoveForgeToken: () => hold
    })

    const operations = [
      () => client.setForgeToken({ ...github, token: Redacted.make("test-secret") }),
      () => client.removeForgeToken(github)
    ] as const
    for (const [index, send] of operations.entries()) {
      const finished = { error: undefined as unknown }
      const request = yield* Effect.forkChild(
        Effect.tryPromise({
          try: async () => {
            await send()
          },
          catch: (error) => {
            finished.error = error
          }
        }).pipe(Effect.flip)
      )
      yield* until(() => sends === index + 1)
      yield* TestClock.adjust("15 seconds")
      yield* until(() => finished.error !== undefined)
      assert(finished.error instanceof IntegrationActionFailed)
      assert.strictEqual(finished.error.outcome, "reply-unconfirmed")
      assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [])
      yield* Fiber.join(request)
    }
    assert.strictEqual(sends, 2)
  })
)

it.effect("shares one read among views opened together, and refreshes on request", () =>
  Effect.gen(function* () {
    const epoch = store(0)
    const hold = yield* Deferred.make<void>()
    let calls = 0
    const client = yield* fakeCoordinator(
      coordinatorLog(),
      {
        ListIntegrations: () =>
          Effect.gen(function* () {
            calls++
            yield* Deferred.await(hold)
            return listed({ ...integration, lastPolledAt: calls })
          })
      },
      undefined,
      undefined,
      epoch.view
    )
    const first = client.openIntegrations()
    const second = client.openIntegrations()
    yield* until(() => calls === 1)
    yield* Deferred.succeed(hold, undefined)
    yield* until(() => client.integrations.getSnapshot().status === "ready")
    assert.strictEqual(calls, 1)
    client.refreshIntegrations()
    yield* until(
      () => client.integrations.getSnapshot().snapshot?.integrations[0]?.lastPolledAt === 2
    )
    first()
    second()
    // With no view open, nothing is read.
    client.refreshIntegrations()
    assert.strictEqual(calls, 2)
  })
)

const jira = { provider: "jira", host: "issues.example" } as const
const jiraToken = { ...jira, token: Redacted.make("secret-token"), email: "test@example.com" }
const jiraSite: Integration = {
  ...integration,
  ...jira,
  status: {
    type: "failing",
    reason:
      "Catching up: 4 items at issues.example that failed before are read again a few each round",
    // Read as the Coordinator sends it, for the page to show as polling.
    catchingUp: { items: 4 }
  }
}

it.effect(
  "submits only the Jira fields given and uses confirmed listings for link recognition",
  () =>
    Effect.gen(function* () {
      const hold = yield* Deferred.make<void>()
      let stored = false
      let sends = 0
      const client = yield* fakeCoordinator(coordinatorLog(), {
        SetForgeToken: (input) =>
          Effect.gen(function* () {
            sends++
            assert.deepStrictEqual(input, jiraToken)
            yield* Deferred.await(hold)
            stored = true
            return { integration: jiraSite }
          }),
        ListIntegrations: () =>
          Effect.sync(() => ({
            integrations: stored ? [jiraSite] : [],
            hostsWithoutToken: []
          }))
      })
      client.start()
      yield* until(() => client.integrations.getSnapshot().status === "ready")
      const link = `https://${jira.host}/browse/APP-9`
      const url = { type: "known", value: { kind: "url" } } as const
      assert.deepStrictEqual(client.recogniseLink(link), url)
      const writing = yield* Effect.forkChild(
        Effect.tryPromise(() => client.setForgeToken(jiraToken))
      )
      yield* until(() => sends === 1)
      assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [
        { ...jira, type: "set-token" }
      ])
      const busy = yield* Effect.tryPromise(() =>
        client.removeForgeToken({ ...jira, provider: "gitea" })
      ).pipe(Effect.flip)
      assert(busy.cause instanceof IntegrationActionFailed)
      assert.strictEqual(busy.cause.outcome, "busy")
      assert.deepStrictEqual(client.recogniseLink(link), url)

      yield* Deferred.succeed(hold, undefined)
      assert.deepStrictEqual(yield* Fiber.join(writing), { integration: jiraSite })
      yield* until(() => client.integrations.getSnapshot().snapshot?.integrations.length === 1)
      assert.deepStrictEqual(client.integrations.getSnapshot().snapshot?.integrations, [jiraSite])
      assert.deepStrictEqual(client.recogniseLink(link), {
        type: "known",
        value: { kind: "issue", forge: { provider: "jira", repo: "APP", number: 9 } }
      })
      assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [])
    })
)

it.effect("does not infer confirmation or retry after the Jira write's reply is lost", () =>
  Effect.gen(function* () {
    const token = { ...jiraToken, cloudId: "submitted-cloud" }
    let sends = 0
    const client = yield* fakeCoordinator(coordinatorLog(), {
      SetForgeToken: (input) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(input, token)
          sends++
          return yield* Effect.never
        }),
      ListIntegrations: () =>
        Effect.sync(() => ({
          integrations: sends === 0 ? [] : [jiraSite],
          hostsWithoutToken: []
        }))
    })
    const close = client.openIntegrations()
    const writing = yield* Effect.forkChild(
      Effect.tryPromise(() => client.setForgeToken(token)).pipe(Effect.flip)
    )
    yield* until(() => sends === 1)
    client.refreshIntegrations()
    yield* until(() => client.integrations.getSnapshot().snapshot?.integrations.length === 1)
    assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [
      { ...jira, type: "set-token" }
    ])
    yield* TestClock.adjust("15 seconds")
    const failure = (yield* Fiber.join(writing)).cause
    assert(failure instanceof IntegrationActionFailed)
    assert.strictEqual(failure.outcome, "reply-unconfirmed")
    assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [])
    assert.strictEqual(sends, 1)
    close()
  })
)

it.effect("reports the two Jira refusal reasons and keeps sensitive fields out of failures", () =>
  Effect.gen(function* () {
    const problem = ["cloud_id_needed", "other_provider"] as const
    let sends = 0
    const client = yield* fakeCoordinator(coordinatorLog(), {
      SetForgeToken: () =>
        Effect.fail(
          new ForgeTokenRejected({
            ...jira,
            problem: problem[sends++]!,
            message: "email test@example.com, cloudId submitted-cloud, token secret-token"
          })
        )
    })
    const invalid = yield* Effect.tryPromise(() =>
      client.setForgeToken({ ...jira, token: jiraToken.token, cloudId: "submitted-cloud" })
    ).pipe(Effect.flip)
    assert(invalid.cause instanceof IntegrationActionFailed)
    assert.strictEqual(invalid.cause.outcome, "invalid")
    assert.strictEqual(sends, 0)

    for (const [index, expected] of problem.entries()) {
      const failure = (yield* Effect.tryPromise(() =>
        client.setForgeToken({
          ...jiraToken,
          ...(index === 1 ? { cloudId: "submitted-cloud" } : {})
        })
      ).pipe(Effect.flip)).cause
      assert(failure instanceof IntegrationActionFailed)
      assert.strictEqual(failure.outcome, "rejected")
      assert.strictEqual(failure.problem, expected)
      for (const value of ["test@example.com", "submitted-cloud", "secret-token"])
        assert.notInclude(JSON.stringify(failure), value)
      assert.deepStrictEqual(client.pendingIntegrations.getSnapshot(), [])
    }
    assert.strictEqual(sends, 2)
  })
)

it.effect("reads added Jira sites on start and reconnect without opening integrations", () =>
  Effect.gen(function* () {
    const epoch = store(0)
    const hold = yield* Deferred.make<void>()
    let reads = 0
    const client = yield* fakeCoordinator(
      coordinatorLog(),
      {
        ListIntegrations: () =>
          Effect.gen(function* () {
            if (++reads === 1) {
              yield* Deferred.await(hold)
              return { integrations: [jiraSite], hostsWithoutToken: [] }
            }
            return { integrations: [], hostsWithoutToken: [] }
          })
      },
      undefined,
      undefined,
      epoch.view
    )
    const custom = `https://${jira.host}/jira/software/projects/APP/boards/1?selectedIssue=app-9`
    const builtIn = "https://team.atlassian.net/browse/APP-9"
    const ordinary = `https://${jira.host}/engineering/app/issues/9`
    const unknown = { type: "sites-unknown" } as const
    const forge = { provider: "jira", repo: "APP", number: 9 }
    client.start()
    yield* until(() => reads === 1)
    assert.isUndefined(listedJiraSites(client.integrations.getSnapshot().snapshot))
    assert.deepStrictEqual(client.recogniseLink(custom), unknown)
    assert.deepStrictEqual(client.forgeItemRefOf(custom), unknown)
    assert.deepStrictEqual(client.recogniseLink(ordinary), unknown)
    assert.deepStrictEqual(client.forgeItemRefOf(builtIn), {
      type: "known",
      value: { kind: "issue", forge, url: builtIn }
    })

    yield* Deferred.succeed(hold, undefined)
    yield* until(() => client.integrations.getSnapshot().status === "ready")
    assert.deepStrictEqual(
      listedJiraSites(client.integrations.getSnapshot().snapshot),
      new Set([jira.host])
    )
    assert.deepStrictEqual(client.forgeItemRefOf(custom), {
      type: "known",
      value: { kind: "issue", forge, url: `https://${jira.host}/browse/APP-9` }
    })
    epoch.set(1)
    yield* until(() => client.integrations.getSnapshot().snapshot?.integrations.length === 0)
    assert.strictEqual(reads, 2)
    assert.deepStrictEqual(listedJiraSites(client.integrations.getSnapshot().snapshot), new Set())
    assert.deepStrictEqual(client.recogniseLink(custom), { type: "known", value: { kind: "url" } })
  })
)

it.effect("times out a hung startup listing and retries it without opening a view", () =>
  Effect.gen(function* () {
    let reads = 0
    const client = yield* fakeCoordinator(coordinatorLog(), {
      ListIntegrations: () =>
        Effect.gen(function* () {
          if (++reads === 1) return yield* Effect.never
          return listed(jiraSite)
        })
    })
    client.start()
    yield* until(() => reads === 1)
    yield* TestClock.adjust(9_999)
    assert.strictEqual(client.integrations.getSnapshot().status, "loading")
    yield* TestClock.adjust(1)
    yield* until(() => client.integrations.getSnapshot().status === "failed")
    assert.strictEqual(reads, 1)
    yield* TestClock.adjust(1_000)
    yield* until(() => client.integrations.getSnapshot().status === "ready")
    assert.strictEqual(reads, 2)
    assert.deepStrictEqual(client.integrations.getSnapshot().snapshot, listed(jiraSite))
  })
)

it.effect("cancels a scheduled initial listing retry on cleanup", () =>
  Effect.gen(function* () {
    const epoch = store(0)
    let reads = 0
    const client = yield* fakeCoordinator(
      coordinatorLog(),
      {
        ListIntegrations: () =>
          Effect.gen(function* () {
            reads++
            return yield* new StoreError({ message: "Try again" })
          })
      },
      undefined,
      undefined,
      epoch.view
    )
    client.start()
    yield* until(() => client.integrations.getSnapshot().status === "failed")
    yield* TestClock.testClockWith((clock) =>
      until(() => clock.stateUnsafe().sleeps.some(([deadline]) => deadline === 1_000))
    )
    yield* Effect.tryPromise(client.cleanup)
    epoch.set(1)
    yield* TestClock.adjust(30_000)
    assert.strictEqual(reads, 1)
  })
)
