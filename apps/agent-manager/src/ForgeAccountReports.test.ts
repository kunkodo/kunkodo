import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { writePrivateFile } from "@kunkodo/data-directory"
import { type ForgeAccount, maxForgeAccounts, StoreError } from "@kunkodo/protocol"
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
import { realCoordinator } from "./test/RealCoordinator.ts"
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
const reported = (answer: Effect.Effect<void, StoreError> = Effect.void) =>
  Effect.map(Queue.unbounded<ReadonlyArray<ForgeAccount>>(), (reports) => ({
    next: Queue.take(reports),
    count: Queue.size(reports),
    coordinator: fakeCoordinator(undefined, {
      Events: () => Stream.never,
      ReportForgeAccounts: ({ expectedRevision, accounts }) =>
        Queue.offer(reports, accounts).pipe(
          Effect.andThen(answer),
          Effect.as({ revision: expectedRevision + 1 })
        )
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
        return calls === 2 ? Effect.die("Unknown request") : Effect.void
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
      while ((yield* next).length === 0);
      yield* quiet
      yield* connected.open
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

it.effect("keeps a removed account removed when a report that was lost arrives after all", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    const { client, handlers, sql } = yield* realCoordinator
    type Report = Parameters<typeof client.ReportForgeAccounts>[0]
    const sent = yield* Queue.unbounded<Report>()
    let cut = true
    const coordinator = fakeCoordinator(undefined, {
      ...handlers,
      ReportForgeAccounts: (report) =>
        cut
          ? Effect.andThen(Queue.offer(sent, report), new StoreError({ message: "No answer." }))
          : Effect.ensuring(client.ReportForgeAccounts(report), Queue.offer(sent, report))
    })
    const running = writes(fakeForgeWriteProvider().fetcher).pipe(
      Layer.provideMerge(storesAt(dir)),
      Layer.provide(coordinator)
    )
    const kept = sql`SELECT account_id AS id FROM forge_accounts`
    const late = yield* Effect.gen(function* () {
      const tokens = yield* ForgeWriteTokens
      yield* tokens.set({ provider: "github", host: "github.com", token })
      const lost = yield* Queue.take(sent)
      assert.deepStrictEqual(lost.accounts, [github])
      cut = false
      yield* tokens.remove({ provider: "github", host: "github.com" })
      assert.deepStrictEqual((yield* Queue.take(sent)).accounts, [])
      return lost
    }).pipe(Effect.provide(running), Effect.scoped)
    const arrived = yield* Effect.exit(client.ReportForgeAccounts(late))
    assert.deepStrictEqual(yield* kept, [])
    assert.strictEqual(arrived._tag, "Failure")

    // Started again it knows no revision, and is told it.
    yield* Effect.gen(function* () {
      const tokens = yield* ForgeWriteTokens
      yield* tokens.set({ provider: "github", host: "github.com", token })
      yield* Queue.take(sent)
      yield* Queue.take(sent)
      assert.deepStrictEqual(yield* kept, [{ id: github.accountId }])
    }).pipe(Effect.provide(running), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)

for (const [limit, wait, headers] of [
  ["secondary", "60 seconds", { "retry-after": "60" }],
  ["primary", "2 hours", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "7200" }]
] as const) {
  it.effect(`asks GitHub again for an account once its ${limit} limit ends, not before`, () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir
      const saved = [github, gitea].map(({ provider, host, login }) => ({
        provider,
        host,
        login,
        token: writeSecret
      }))
      yield* writePrivateFile(
        dir,
        forgeWriteTokensFile,
        JSON.stringify({ version: 1, tokens: saved })
      )
      const provided = fakeForgeWriteProvider()
      let asked = 0
      const { next, count, coordinator } = yield* reported()
      yield* Effect.gen(function* () {
        const { accounts: connected } = yield* WorkflowSignals
        yield* connected.open
        // The limit is that host's alone.
        while ((yield* next).length === 0);
        yield* quiet
        // Connected to again meanwhile, it still leaves GitHub alone.
        yield* TestClock.adjust("30 seconds")
        yield* connected.open
        assert.deepStrictEqual(yield* next, [gitea])
        yield* quiet
        assert.strictEqual(asked, 1)
        yield* TestClock.adjust(wait)
        assert.deepStrictEqual(yield* next, [github, gitea])
        assert.strictEqual(asked, 2)
        yield* TestClock.adjust("1 day")
        yield* quiet
        assert.strictEqual(yield* count, 0)
      }).pipe(
        Effect.provide(
          writes(async (input, init) => {
            if (new URL(new Request(input).url).hostname !== "api.github.com")
              return provided.fetcher(input, init)
            asked += 1
            return asked === 1
              ? Response.json({ message: "Slow down" }, { status: 403, headers })
              : provided.fetcher(input, init)
          }).pipe(Layer.provideMerge(storesAt(dir)), Layer.provide(coordinator))
        ),
        Effect.scoped
      )
    }).pipe(Effect.provide(NodeServices.layer))
  )
}

it.effect("keeps no token for a host past what one report takes, and reports the first", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    // As a file from before there was a limit can be.
    const hosts = [gitea.host, ...Array.from({ length: maxForgeAccounts }, (_, n) => `h${n}.test`)]
    const saved = hosts.map((host) => ({ ...gitea, host, token: writeSecret }))
    yield* writePrivateFile(
      dir,
      forgeWriteTokensFile,
      JSON.stringify({ version: 1, tokens: saved })
    )
    const { next, coordinator } = yield* reported()
    const reportedHosts = Effect.map(next, (accounts) => accounts.map(({ host }) => host))
    yield* Effect.gen(function* () {
      const tokens = yield* ForgeWriteTokens
      const { accounts: connected } = yield* WorkflowSignals
      yield* connected.open
      assert.deepStrictEqual(yield* reportedHosts, hosts.slice(0, -1))
      const add = tokens.set({ provider: "github", host: "github.com", token })
      assert.include(yield* Effect.flip(add), { problem: "too_many_hosts" })
      // One for a host that has one is no more hosts.
      yield* tokens.set({ provider: "gitea", host: gitea.host, token })
      assert.deepStrictEqual(yield* reportedHosts, hosts.slice(0, -1))
      yield* tokens.remove({ provider: "gitea", host: "h0.test" })
      const left = hosts.filter((host) => host !== "h0.test")
      assert.deepStrictEqual(yield* reportedHosts, left)
      assert.include(yield* Effect.flip(add), { problem: "too_many_hosts" })
      yield* tokens.remove({ provider: "gitea", host: "h1.test" })
      yield* reportedHosts
      yield* add
      assert.deepStrictEqual(yield* reportedHosts, [
        ...left.filter((host) => host !== "h1.test"),
        "github.com"
      ])
    }).pipe(
      Effect.provide(
        writes(fakeForgeWriteProvider().fetcher).pipe(
          Layer.provideMerge(storesAt(dir)),
          Layer.provide(coordinator)
        )
      ),
      Effect.scoped
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

/** GitHub's own token, saved without its account's id. */
const savedGithub = JSON.stringify({
  version: 1,
  tokens: [{ provider: github.provider, host: github.host, login: "writer", token: writeSecret }]
})

it.effect("never reports an account found out for a token that was removed meanwhile", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    yield* writePrivateFile(dir, forgeWriteTokensFile, savedGithub)
    const provided = fakeForgeWriteProvider()
    const asked = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const { next, count, coordinator } = yield* reported()
    yield* Effect.gen(function* () {
      const tokens = yield* ForgeWriteTokens
      yield* (yield* WorkflowSignals).accounts.open
      yield* Effect.promise(() => asked.promise)
      yield* tokens.remove({ provider: "github", host: "github.com" })
      released.resolve()
      const reports = [yield* next]
      yield* quiet
      while ((yield* count) > 0) reports.push(yield* next)
      for (const accounts of reports) assert.deepStrictEqual(accounts, [])
      assert.deepStrictEqual(yield* tokens.list, [])
    }).pipe(
      Effect.provide(
        writes(async (input, init) => {
          asked.resolve()
          await released.promise
          return provided.fetcher(input, init)
        }).pipe(Layer.provideMerge(storesAt(dir)), Layer.provide(coordinator))
      ),
      Effect.scoped
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("asks for an account in the host's turn, and by the limit that a write met", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    yield* writePrivateFile(dir, forgeWriteTokensFile, savedGithub)
    const { coordinator } = yield* reported()
    const paths: string[] = []
    const writing = Promise.withResolvers<void>()
    const running = (until?: Promise<void>) => {
      const stores = Layer.provideMerge(storesAt(dir))
      const fetcher: typeof fetch = async (input) => {
        const { pathname } = new URL(new Request(input).url)
        paths.push(pathname)
        await until
        const limit = pathname === "/user" ? "60" : "7200"
        return new Response(null, { status: 429, headers: { "retry-after": limit } })
      }
      const http = ForgeWriteHttp.layer.pipe(Layer.provide(Layer.succeed(ForgeWriteFetch, fetcher)))
      return ForgeAccountReports.pipe(
        Layer.provide(ForgeWriteTokens.layer),
        // A write that has the host's turn before anything is asked.
        Layer.provideMerge(
          Layer.effectDiscard(
            Effect.gen(function* () {
              if (until === undefined) return
              const { serialized, connect } = yield* ForgeWriteHttp
              const api = connect(github, { base: "https://api.github.com" })
              yield* serialized("github.com", api.request("POST", "/write", {})).pipe(
                Effect.forkScoped({ startImmediately: true })
              )
            })
          )
        ),
        Layer.provideMerge(http),
        stores,
        Layer.provide(coordinator)
      )
    }
    yield* Effect.gen(function* () {
      yield* (yield* WorkflowSignals).accounts.open
      yield* quiet
      assert.deepStrictEqual(paths, ["/write"])
      writing.resolve()
      yield* quiet
      yield* TestClock.adjust("61 seconds")
      yield* quiet
    }).pipe(Effect.provide(running(writing.promise)), Effect.scoped)
    yield* Effect.gen(function* () {
      yield* (yield* WorkflowSignals).accounts.open
      yield* TestClock.adjust("61 seconds")
      yield* quiet
    }).pipe(Effect.provide(running()), Effect.scoped)
    assert.deepStrictEqual(paths, ["/write"])
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("asks nothing with a token that was removed while it waited its turn", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    yield* writePrivateFile(dir, forgeWriteTokensFile, savedGithub)
    const { coordinator } = yield* reported()
    let asked = 0
    const written = Promise.withResolvers<void>()
    const http = ForgeWriteHttp.layer.pipe(
      Layer.provide(
        Layer.succeed(ForgeWriteFetch, async () => {
          asked += 1
          return new Response(null, { status: 429, headers: { "retry-after": "7200" } })
        })
      )
    )
    // Another write has the host's turn before the token is asked about.
    const writing = Layer.effectDiscard(
      Effect.gen(function* () {
        const { serialized } = yield* ForgeWriteHttp
        yield* serialized(
          "github.com",
          Effect.promise(() => written.promise)
        ).pipe(Effect.forkScoped({ startImmediately: true }))
      })
    )
    yield* Effect.gen(function* () {
      const tokens = yield* ForgeWriteTokens
      yield* quiet
      yield* tokens.remove({ provider: "github", host: "github.com" })
      written.resolve()
      yield* quiet
      yield* TestClock.adjust("1 minute")
      yield* quiet
      assert.strictEqual(asked, 0)
    }).pipe(
      Effect.provide(
        ForgeAccountReports.pipe(
          Layer.provideMerge(ForgeWriteTokens.layer),
          Layer.provideMerge(writing),
          Layer.provideMerge(http),
          Layer.provideMerge(storesAt(dir)),
          Layer.provide(coordinator)
        )
      ),
      Effect.scoped
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("asks about a refused token once, however often another host is asked", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    const saved = [github, gitea].map(({ provider, host, login }) => ({
      provider,
      host,
      login,
      token: writeSecret
    }))
    yield* writePrivateFile(
      dir,
      forgeWriteTokensFile,
      JSON.stringify({ version: 1, tokens: saved })
    )
    const { coordinator } = yield* reported()
    const asked = { "api.github.com": 0, "git.example.test": 0 }
    yield* Effect.gen(function* () {
      yield* quiet
      for (let n = 0; n < 5; n++) {
        yield* TestClock.adjust("30 seconds")
        yield* quiet
      }
      assert.strictEqual(asked["api.github.com"], 1)
      assert.isAtLeast(asked["git.example.test"], 4)
    }).pipe(
      Effect.provide(
        writes(async (input) => {
          const host = new URL(new Request(input).url).hostname as keyof typeof asked
          asked[host] += 1
          return new Response(null, { status: host === "api.github.com" ? 401 : 500 })
        }).pipe(Layer.provideMerge(storesAt(dir)), Layer.provide(coordinator))
      ),
      Effect.scoped
    )
  }).pipe(Effect.provide(NodeServices.layer))
)
