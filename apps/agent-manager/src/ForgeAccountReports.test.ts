import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { writePrivateFile } from "@kunkodo/data-directory"
import { type ForgeAccount, StoreError } from "@kunkodo/protocol"
import { Effect, FileSystem, Layer, Queue, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { ForgeAccountReports } from "./ForgeAccountReports.ts"
import { ForgeWriteFetch, ForgeWriteHttp } from "./ForgeWriteHttp.ts"
import { ForgeWriteTokens, forgeWriteTokensFile } from "./ForgeWriteTokens.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import {
  cloudId,
  fakeForgeWriteProvider,
  jiraEmail,
  writeSecret
} from "./test/FakeForgeWriteProvider.ts"
import { managerAt, quiet } from "./test/TestManager.ts"
import { storesAt, tempDataDir } from "./test/TestStores.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"

const github = {
  provider: "github",
  host: "github.com",
  login: "writer",
  accountId: "4"
} as const
const gitea = { ...github, provider: "gitea", host: "git.example.test" } as const
const jira = {
  provider: "jira",
  host: "tickets.example.test",
  login: "Jira Writer",
  accountId: "a-1"
} as const
const token = Redacted.make(writeSecret)

/** The reports a Coordinator got, each answered as `answer` says. */
const reported = (answer: Effect.Effect<object, StoreError> = Effect.succeed({})) =>
  Effect.map(Queue.unbounded<ReadonlyArray<ForgeAccount>>(), (reports) => ({
    next: Queue.take(reports),
    count: Queue.size(reports),
    coordinator: fakeCoordinator(undefined, {
      Events: () => Stream.never,
      ReportForgeAccounts: ({ accounts }) => Effect.andThen(Queue.offer(reports, accounts), answer)
    })
  }))

const writes = (fetcher: typeof fetch) =>
  ForgeAccountReports.pipe(
    Layer.provideMerge(ForgeWriteTokens.layer),
    Layer.provide(ForgeWriteHttp.layer),
    Layer.provide(Layer.succeed(ForgeWriteFetch, fetcher))
  )

it.live("reports every write token's account as it connects, and again as they change", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    const { fetcher } = fakeForgeWriteProvider()
    const { next, coordinator } = yield* reported()
    // The session manager's reader of events makes the connection.
    const running = writes(fetcher).pipe(
      Layer.provideMerge(managerAt(dir, undefined, coordinator)),
      Layer.provide(coordinator)
    )
    yield* Effect.gen(function* () {
      const tokens = yield* ForgeWriteTokens
      assert.deepStrictEqual(yield* next, [])
      yield* tokens.set({ provider: "github", host: "github.com", token })
      assert.deepStrictEqual(yield* next, [github])
      yield* tokens.set({ provider: "jira", host: jira.host, token, email: jiraEmail })
      assert.deepStrictEqual(yield* next, [github, jira])
      yield* tokens.remove({ provider: "github", host: "github.com" })
      assert.deepStrictEqual(yield* next, [jira])
    }).pipe(Effect.provide(running), Effect.scoped)
    yield* next.pipe(
      Effect.map((accounts) => assert.deepStrictEqual(accounts, [jira])),
      Effect.provide(running),
      Effect.scoped
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("reports again after a failure, and waits for a new Coordinator after an older one", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    const { fetcher } = fakeForgeWriteProvider()
    let calls = 0
    const { next, count, coordinator } = yield* reported(
      Effect.suspend(() => {
        calls += 1
        if (calls === 1) return Effect.fail(new StoreError({ message: "Full." }))
        // As a Coordinator that has no such call answers.
        return calls === 2 ? Effect.die("Unknown request") : Effect.succeed({})
      })
    )
    yield* Effect.gen(function* () {
      const { accounts: connected } = yield* WorkflowSignals
      yield* connected.open
      yield* next
      yield* quiet
      assert.strictEqual(yield* count, 0)
      yield* TestClock.adjust("1 second")
      yield* next
      yield* TestClock.adjust("1 hour")
      yield* quiet
      assert.strictEqual(yield* count, 0)
      yield* connected.open
      yield* next
    }).pipe(
      Effect.provide(
        writes(fetcher).pipe(Layer.provideMerge(storesAt(dir)), Layer.provide(coordinator))
      ),
      Effect.scoped
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("asks for the account of a token saved without its id, until it is known", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    const secret = { token: writeSecret }
    const { provider, host, login } = github
    const saved = [
      { provider, host, login: "renamed", ...secret },
      { provider: "gitea", host: gitea.host, login, token: "revoked" },
      { provider: "jira", host: jira.host, login: "Old", email: jiraEmail, cloudId, ...secret }
    ]
    yield* writePrivateFile(
      dir,
      forgeWriteTokensFile,
      JSON.stringify({ version: 1, tokens: saved })
    )
    const provided = fakeForgeWriteProvider()
    let away = true
    const { next, count, coordinator } = yield* reported()
    yield* Effect.gen(function* () {
      const { accounts: connected } = yield* WorkflowSignals
      yield* connected.open
      // One provider is away, and another refuses the token.
      assert.deepStrictEqual(yield* next, [github])
      away = false
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* next, [github, jira])
      yield* TestClock.adjust("1 hour")
      yield* quiet
      assert.strictEqual(yield* count, 0)
    }).pipe(
      Effect.provide(
        writes((input, init) =>
          away && new URL(new Request(input).url).hostname === jira.host
            ? Promise.reject(new Error("Away"))
            : provided.fetcher(input, init)
        ).pipe(Layer.provideMerge(storesAt(dir)), Layer.provide(coordinator))
      ),
      Effect.scoped
    )
    const fs = yield* FileSystem.FileSystem
    const Kept = Schema.fromJsonString(
      Schema.Struct({
        tokens: Schema.Array(
          Schema.Struct({
            login: Schema.String,
            accountId: Schema.optionalKey(Schema.String),
            token: Schema.String
          })
        )
      })
    )
    const { tokens } = yield* fs
      .readFileString(join(dir, forgeWriteTokensFile))
      .pipe(Effect.flatMap(Schema.decodeEffect(Kept)))
    assert.deepStrictEqual(tokens, [
      { login: "writer", accountId: "4", ...secret },
      { login, token: "revoked" },
      { login: jira.login, accountId: jira.accountId, ...secret }
    ])
  }).pipe(Effect.provide(NodeServices.layer))
)
