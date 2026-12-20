import { assert, it } from "@effect/vitest"
import { type Integration, StoreError } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { store } from "./Feed.ts"
import { IntegrationActionFailed } from "./IntegrationsClient.ts"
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
