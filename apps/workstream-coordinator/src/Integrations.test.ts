import { NodeServices } from "@effect/platform-node"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import {
  type AgentEntryInput,
  type Change,
  ClientCoordinatorRpcs,
  type EntryId,
  forgeItemRefOf,
  type Integration,
  type IntegrationKey,
  type KnownAgentEvent,
  makeLink,
  StoreError
} from "@kunkodo/protocol"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Redacted,
  Schema
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { ChangeLog } from "./ChangeLog.ts"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { EventStore } from "./EventStore.ts"
import { ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens, forgeTokensFile } from "./ForgeTokens.ts"
import { Integrations } from "./Integrations.ts"
import { JiraSites } from "./JiraSites.ts"
import {
  fakeForge,
  type FakeForge,
  type GitHubPull,
  githubApi,
  giteaApi,
  setGiteaItem,
  setGitHubChecks,
  setGitHubPull
} from "./test/FakeForge.ts"
import { managed, newSessionId, storesOn } from "./test/TestStores.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

const engineer = { type: "person", name: "Ada" } as const
const github: IntegrationKey = { provider: "github", host: "github.com" }
const giteaHost = "gitea.example.com"
const gitea: IntegrationKey = { provider: "gitea", host: giteaHost }
const secret = "ghp_the-engineers-token-0123456789"
const interval = Duration.seconds(60)

let keys = 0
const key = () => `key-${++keys}`

const pullUrl = (repo: string, number: number) => `https://github.com/${repo}/pull/${number}`

const configAt = (dataDir: string) =>
  Layer.succeed(
    CoordinatorConfig,
    CoordinatorConfig.of({
      port: 0,
      listenHost: "127.0.0.1",
      publicAddresses: [],
      allowedOrigins: [],
      dataDir,
      databaseUrl: undefined,
      engineerName: "Ada",
      forgePollInterval: interval,
      forgeLoopbackOrigins: {}
    })
  )

/**
 * The Coordinator's stores and integrations, over a fake forge and a data
 * directory of the test's own; what was logged is kept.
 */
const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dataDir = join(yield* fs.makeTempDirectoryScoped(), "workstream-coordinator")
  const forge = fakeForge()
  forge.tokens.set(secret, { login: "ada", id: 1 })
  const logs: Array<string> = []
  const logger = Logger.make(({ message, cause }) => {
    logs.push(`${String(message)} ${Cause.pretty(cause)}`)
  })
  const config = configAt(dataDir)
  const faults = { followDies: 0, refreshFails: 0 }
  // The store as the poller sees it, failing when a test says.
  const faultyEvents = Layer.effect(
    EventStore,
    Effect.gen(function* () {
      const real = yield* EventStore
      return EventStore.of({
        ...real,
        followedForgeItems: Effect.suspend(() => {
          if (faults.followDies === 0) return real.followedForgeItems
          faults.followDies -= 1
          return Effect.die(new Error("injected defect"))
        }),
        refreshForgeItem: (reading) => {
          if (faults.refreshFails === 0) return real.refreshForgeItem(reading)
          faults.refreshFails -= 1
          return Effect.fail(new StoreError({ message: "EventStore.refreshForgeItem: injected" }))
        }
      })
    })
  )
  const services = yield* Layer.build(
    Integrations.layer.pipe(
      Layer.provide(faultyEvents),
      Layer.provideMerge(ForgeTokens.layer),
      Layer.provideMerge(ForgeProvider.layer.pipe(Layer.provide(forge.layer))),
      Layer.provideMerge(storesOn(SqliteClient.layer({ filename: ":memory:" }))),
      Layer.provideMerge(config),
      Layer.provideMerge(Logger.layer([logger]))
    )
  )
  return {
    forge,
    dataDir,
    logs,
    faults,
    integrations: Context.get(services, Integrations),
    events: Context.get(services, EventStore),
    store: Context.get(services, WorkstreamStore),
    log: Context.get(services, ChangeLog),
    sql: Context.get(services, SqlClient.SqlClient)
  }
}).pipe(Effect.provide(NodeServices.layer))

type Harness = Effect.Success<typeof harness>

/** A workstream with a session in it, following each address. */
const following = Effect.fnUntraced(function* (h: Harness, ...urls: ReadonlyArray<string>) {
  const sessionId = newSessionId()
  const { workstream } = yield* h.store.createSessionWorkstream(managed(key()), sessionId, {
    title: "W"
  })
  for (const url of urls) {
    yield* h.events.subscribe(
      { scope: { client: true }, machine: null, key: key() },
      {
        sessionId,
        target: { type: "forge_item", workstreamId: workstream.id, url },
        createdBy: engineer
      }
    )
  }
  return { sessionId, workstreamId: workstream.id }
})

/** The integration of the key, as `ListIntegrations` has it. */
const integrationOf = (h: Harness, of: IntegrationKey) =>
  Effect.map(h.integrations.list, ({ integrations }) =>
    integrations.find(({ provider, host }) => provider === of.provider && host === of.host)
  )

/**
 * Waits for the poller to end a round at the time the test clock shows: the
 * fake forge answers through promises, so the round runs on its own.
 */
const roundEnded = Effect.fnUntraced(function* (h: Harness, of: IntegrationKey = github) {
  const now = yield* Clock.currentTimeMillis
  for (let turn = 0; turn < 100_000; turn++) {
    const found = yield* integrationOf(h, of)
    if (found?.lastPolledAt === now) return found
    yield* Effect.yieldNow
  }
  return assert.fail("The round never ended")
})

/** Moves the clock a round on, and waits for that round. */
const nextRound = (h: Harness, of: IntegrationKey = github, by: Duration.Input = interval) =>
  TestClock.adjust(by).pipe(Effect.andThen(roundEnded(h, of)))

const headOf = (h: Harness) => Effect.map(h.log.readPage({ limit: 1 }), (page) => page.headCursor)

const changesAfter = (h: Harness, cursor: number) =>
  Effect.map(h.log.read({ afterCursor: cursor, limit: 1000 }), (changes) =>
    changes.map(({ change }) => change)
  )

const eventsAfter = (h: Harness, cursor: number) =>
  Effect.map(changesAfter(h, cursor), (changes) =>
    changes.flatMap((change: Change): Array<KnownAgentEvent> =>
      change.type === "event" ? [change.record.event as KnownAgentEvent] : []
    )
  )

const asked = (forge: FakeForge, from: number) => forge.asked.slice(from)

const setToken = (h: Harness, of: IntegrationKey = github, token = secret) =>
  h.integrations.setToken(of, Redacted.make(token))

const author = (login: string | null, trust: string) => ({ provider: "github", login, trust })

const repoName = "kunkodo/kunkodo"

/** A Gitea comment, as its API answers one. */
const said = (id: number) => ({
  id,
  user: { login: "someone", id: 500 + id },
  body: `${id}.`,
  created_at: new Date(1000).toISOString()
})

const comment = (id: number) => ({ id, login: "someone", body: `${id}.`, createdAt: 1000 })
const repoApi = `${githubApi}/repos/${repoName}`

const pull = (over: Partial<GitHubPull> = {}): GitHubPull => ({
  repo: repoName,
  number: 8,
  ...over
})

const fileText = (h: Harness) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(join(h.dataDir, forgeTokensFile))
  }).pipe(Effect.provide(NodeServices.layer))

const metadataAfter = (h: Harness, cursor: number) =>
  Effect.map(changesAfter(h, cursor), (changes) =>
    changes.flatMap((change) => (change.type === "forge_item" ? [change.metadata] : []))
  )

describe("Integrations", () => {
  describe("tokens", () => {
    it.effect("keeps a token checked with the provider, private, and never shows it", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const integration = yield* setToken(h)
        assert.deepInclude(integration, {
          provider: "github",
          host: "github.com",
          login: "ada",
          status: { type: "ok" }
        } satisfies Partial<Integration>)
        const fs = yield* FileSystem.FileSystem
        const path = join(h.dataDir, forgeTokensFile)
        assert.strictEqual((yield* fs.stat(path)).mode & 0o777, 0o600)
        assert.include(yield* fs.readFileString(path), secret)
        const listed = yield* h.integrations.list
        assert.notInclude(JSON.stringify(listed), secret)
        // Sent to the forge, and only there.
        assert.isTrue(h.forge.asked.every(({ url }) => url.startsWith(githubApi)))
        assert.isTrue(
          h.forge.asked.every(({ authorization }) => authorization === `Bearer ${secret}`)
        )

        // A token the forge does not take is refused, and nothing is kept.
        const refused = yield* setToken(h, gitea, "not-a-token").pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "ForgeTokenRejected", problem: "refused" })
        assert.notInclude(String(refused.message), "not-a-token")
        assert.deepStrictEqual(
          (yield* h.integrations.list).integrations.map(({ host }) => host),
          ["github.com"]
        )

        // Removed: forgotten in the file, and no longer polled.
        yield* h.integrations.removeToken(github)
        assert.notInclude(yield* fs.readFileString(path), secret)
        const before = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(10))
        assert.strictEqual(h.forge.asked.length, before)
        assert.deepStrictEqual((yield* h.integrations.list).integrations, [])
        for (const line of h.logs) assert.notInclude(line, secret)
        for (const line of h.logs) assert.notInclude(line, "not-a-token")
      }).pipe(Effect.provide(NodeServices.layer))
    )

    it.effect("keeps the account's id, and reads the tokens again on start", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        assert.include(yield* fileText(h), '"userId":1')
        const tokens = yield* Effect.gen(function* () {
          return yield* ForgeTokens
        }).pipe(
          Effect.provide(
            ForgeTokens.layer.pipe(
              Layer.provide([configAt(h.dataDir), JiraSites.layer, NodeServices.layer])
            )
          )
        )
        const [kept] = yield* tokens.list
        assert.deepStrictEqual(kept?.key, github)
        assert.strictEqual(kept?.type === "forge" ? kept.userId : undefined, 1)
        assert.strictEqual(kept && Redacted.value(kept.token), secret)
        assert.strictEqual(String(kept?.token), "<redacted>")
      })
    )

    it.effect("finishes a removal it began, though interrupted: file, list and poller agree", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const removal = yield* Effect.forkChild(h.integrations.removeToken(github), {
          startImmediately: true
        })
        yield* Fiber.interrupt(removal)
        assert.notInclude(yield* fileText(h), secret)
        assert.deepStrictEqual((yield* h.integrations.list).integrations, [])
        const before = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(10))
        assert.strictEqual(h.forge.asked.length, before)
      })
    )

    it.effect("changes nothing when the file cannot be written", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const fs = yield* FileSystem.FileSystem
        yield* fs.chmod(h.dataDir, 0o500)
        const failed = yield* h.integrations.removeToken(github).pipe(Effect.flip)
        yield* fs.chmod(h.dataDir, 0o700)
        assert.strictEqual(failed._tag, "StoreError")
        assert.include(yield* fileText(h), secret)
        assert.deepStrictEqual(
          (yield* h.integrations.list).integrations.map(({ host }) => host),
          ["github.com"]
        )
        const before = h.forge.asked.length
        yield* nextRound(h)
        assert.isAbove(h.forge.asked.length, before)
      }).pipe(Effect.provide(NodeServices.layer))
    )

    it.effect("never lets a check that answers late undo a later removal", () =>
      Effect.gen(function* () {
        const h = yield* harness
        h.forge.tokens.set("second-token", { login: "ada", id: 1 })
        yield* setToken(h)
        h.forge.state.before = (url) =>
          url.endsWith("/user") ? Effect.sleep(Duration.seconds(10)) : Effect.void
        const setting = yield* Effect.forkChild(setToken(h, github, "second-token"), {
          startImmediately: true
        })
        const removing = yield* Effect.forkChild(h.integrations.removeToken(github), {
          startImmediately: true
        })
        yield* TestClock.adjust(Duration.seconds(10))
        yield* Fiber.join(setting)
        yield* Fiber.join(removing)
        assert.deepStrictEqual((yield* h.integrations.list).integrations, [])
        assert.notInclude(yield* fileText(h), "second-token")
      })
    )
  })

  it.effect("polls only items followed or linked from a decision not superseded", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const followed = pullUrl(repoName, 1)
      const linked = pullUrl(repoName, 2)
      const superseded = pullUrl(repoName, 3)
      const { sessionId, workstreamId } = yield* following(h, followed)
      for (const number of [1, 2, 3, 4]) setGitHubPull(h.forge, pull({ number }))
      const decide = (target: string, supersedes: ReadonlyArray<EntryId> = []) =>
        h.store.writeSessionEntry(managed(key()), {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          workstreamId,
          body: {
            type: "decision",
            choice: "Use it.",
            optionsRejected: "",
            rationale: "It fits.",
            authority: "own-call",
            needsReview: false,
            supersedes,
            links: [makeLink({ target })]
          } satisfies AgentEntryInput
        })
      const old = yield* decide(superseded)
      yield* decide(linked, [old.entry.id])
      yield* setToken(h)
      yield* roundEnded(h)
      const read = new Set(
        h.forge.asked.flatMap(({ url }) => /\/(?:pulls|issues)\/([0-9]+)$/.exec(url)?.[1] ?? [])
      )
      assert.deepStrictEqual([...read].toSorted(), ["1", "2"])
      // Each item's metadata is in the log, for every client.
      const items = (yield* metadataAfter(h, 0)).map(({ item }) => item.url)
      assert.deepStrictEqual(items.toSorted(), [followed, linked])
    })
  )

  describe("readings", () => {
    it.effect("asks again for one object's 304, every list in full, and records nothing", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        const from = h.forge.asked.length
        const remaining = h.forge.state.remaining
        const polled = yield* nextRound(h)
        const again = asked(h.forge, from)
        const lists = again.filter(({ url }) => url.includes("?"))
        const objects = again.filter(({ url }) => !url.includes("?"))
        assert.deepStrictEqual(
          objects.map(({ status, conditional }) => [status, conditional]),
          objects.map(() => [304, true])
        )
        assert.isAbove(lists.length, 0)
        assert.isTrue(lists.every(({ status, conditional }) => status === 200 && !conditional))
        // Only the lists spend the limit.
        assert.strictEqual(h.forge.state.remaining, remaining - lists.length)
        assert.strictEqual(polled.rateLimitRemaining, remaining - lists.length)
        assert.strictEqual(yield* headOf(h), head)
      })
    )

    it.effect("drops an item's cached answers once it is no longer polled", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const { sessionId } = yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const objects = (from: number) =>
          asked(h.forge, from).filter(({ url }) => !url.includes("?"))
        let from = h.forge.asked.length
        yield* nextRound(h)
        assert.isTrue(objects(from).every(({ conditional }) => conditional))
        // Followed no more: a round reads nothing, and forgets what it read.
        yield* h.events.endSessionSubscriptions(managed(key()), sessionId)
        from = h.forge.asked.length
        yield* nextRound(h)
        assert.deepStrictEqual(asked(h.forge, from), [])
        yield* following(h, pullUrl(repoName, 8))
        from = h.forge.asked.length
        yield* nextRound(h)
        assert.isAbove(objects(from).length, 0)
        assert.isTrue(objects(from).every(({ conditional }) => !conditional))
      })
    )

    it.effect("reads a list that grew past a full page, though its first page is the same", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(
          h.forge,
          pull({ comments: Array.from({ length: 100 }, (_, index) => comment(index + 1)) })
        )
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubPull(
          h.forge,
          pull({ comments: Array.from({ length: 101 }, (_, index) => comment(index + 1)) })
        )
        yield* nextRound(h)
        const told = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_comment_added" ? [event.commentId] : []
        )
        assert.deepStrictEqual(told, ["101"])
      })
    )

    it.effect("keeps a comment read in a round that failed, from the next whole reading", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const url = pullUrl(repoName, 8)
        yield* following(h, url)
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        const commented = pull({
          comments: [{ id: 1, login: "someone", body: "Hello.", createdAt: 1000 }]
        })
        setGitHubPull(h.forge, commented)
        h.forge.answers.set(`${repoApi}/pulls/8`, { status: 500, body: { message: "oops" } })
        const failed = yield* nextRound(h)
        assert.strictEqual(failed.status.type, "failing")
        // Every answer is now as cached: still a whole reading.
        setGitHubPull(h.forge, commented)
        const recovered = yield* nextRound(h)
        assert.deepStrictEqual(recovered.status, { type: "ok" })
        const comments = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_comment_added" ? [event.commentId] : []
        )
        assert.deepStrictEqual(comments, ["1"])
      })
    )

    it.effect("tells each pull request of checks on a head it shares with another", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const shared = "d".repeat(40)
        yield* following(h, pullUrl(repoName, 1), pullUrl(repoName, 2))
        for (const number of [1, 2]) setGitHubPull(h.forge, pull({ number, head: shared }))
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubChecks(h.forge, repoName, shared, [{ state: "failure" }])
        yield* nextRound(h)
        const told = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_checks_changed" ? [[event.item.url, event.checks]] : []
        )
        assert.deepStrictEqual(told, [
          [pullUrl(repoName, 1), "failure"],
          [pullUrl(repoName, 2), "failure"]
        ])
      })
    )

    it.effect("bases a reading on the version kept before it reads the forge", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const url = pullUrl(repoName, 8)
        yield* following(h, url)
        setGitHubPull(h.forge, pull())
        let issueReads = 0
        h.forge.state.before = (requested) => {
          if (!requested.endsWith(`/repos/${repoName}/issues/8`)) return Effect.void
          issueReads += 1
          // While the poller reads the older state, a newer reading is
          // kept; the forge says so to the next reading.
          if (issueReads === 1) {
            return h.events
              .refreshForgeItem({
                address: url,
                title: "A pull request",
                state: { value: "merged" },
                comments: [],
                fetchedAt: 0,
                basedOn: null
              })
              .pipe(Effect.asVoid, Effect.orDie)
          }
          if (issueReads === 2) setGitHubPull(h.forge, pull({ state: "closed", merged: true }))
          return Effect.void
        }
        const head = yield* headOf(h)
        yield* setToken(h)
        const polled = yield* roundEnded(h)
        assert.deepStrictEqual(polled.status, { type: "ok" })
        const states = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_state_changed" ? [event.state] : []
        )
        assert.deepStrictEqual(states, [])
        assert.strictEqual((yield* h.events.readForgeItem(url))?.metadata.state, "merged")
      })
    )

    it.effect("reads again on the version kept when its reading was stale", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const url = pullUrl(repoName, 8)
        yield* following(h, url)
        setGitHubPull(h.forge, pull())
        let pullReads = 0
        h.forge.state.before = (requested) => {
          if (!requested.endsWith(`/repos/${repoName}/pulls/8`)) return Effect.void
          pullReads += 1
          // Another reading is kept between the poller's version and its write.
          if (pullReads !== 2) return Effect.void
          return Effect.gen(function* () {
            const kept = yield* h.events.readForgeItem(url)
            yield* h.events.refreshForgeItem({
              address: url,
              title: "A pull request",
              state: { value: "open" },
              comments: [],
              fetchedAt: 1,
              basedOn: kept!.version
            })
          }).pipe(Effect.orDie)
        }
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubPull(h.forge, pull({ state: "closed", closedBy: { login: "opener", id: 50 } }))
        const polled = yield* nextRound(h)
        assert.deepStrictEqual(polled.status, { type: "ok" })
        const states = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_state_changed" ? [event.state] : []
        )
        assert.deepStrictEqual(states, ["closed"])
        assert.strictEqual(pullReads, 3)
      })
    )
  })

  describe("GitHub", () => {
    it.effect("records a merge by who merged it, and checks and a push by no one", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const url = pullUrl(repoName, 8)
        const item = forgeItemRefOf(url)!
        const { workstreamId } = yield* following(h, url)
        setGitHubPull(h.forge, pull({ checkRuns: [{ status: "in_progress", conclusion: null }] }))
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubPull(
          h.forge,
          pull({
            head: "b".repeat(40),
            // As GitHub documents them: no account for the commit's email,
            // statuses that name no one, an app without a slug.
            headAuthor: {},
            statuses: [{ state: "success" }],
            checkRuns: [{ status: "completed", conclusion: "failure", app: null }],
            state: "closed",
            merged: true,
            mergedBy: { login: "maintainer", id: 7 },
            collaborators: ["maintainer"]
          })
        )
        yield* nextRound(h)
        assert.deepStrictEqual(yield* eventsAfter(h, head), [
          {
            type: "forge_state_changed",
            item,
            author: author("maintainer", "vouched"),
            state: "merged",
            workstreamId
          },
          {
            type: "forge_commits_pushed",
            item,
            author: author(null, "unvouched"),
            headSha: "b".repeat(40),
            workstreamId
          },
          {
            type: "forge_checks_changed",
            item,
            author: author(null, "unvouched"),
            headSha: "b".repeat(40),
            checks: "failure",
            workstreamId
          }
        ] as Array<unknown>)
        assert.deepInclude((yield* metadataAfter(h, head))[0], {
          title: "A pull request",
          state: "merged",
          headSha: "b".repeat(40),
          checks: "failure"
        })
      })
    )

    it.effect("vouches only on a role: never for an app, nor a merger who is no collaborator", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubPull(
          h.forge,
          pull({
            state: "closed",
            merged: true,
            mergedBy: { login: "merge-bot[bot]", id: 70 },
            checkRuns: [{ status: "completed", conclusion: "success", app: "github-actions" }]
          })
        )
        yield* nextRound(h)
        const authors = (yield* eventsAfter(h, head)).map((event) =>
          "provider" in event.author ? [event.type, event.author.login, event.author.trust] : []
        )
        assert.deepStrictEqual(authors, [
          ["forge_state_changed", "merge-bot[bot]", "unvouched"],
          ["forge_checks_changed", null, "unvouched"]
        ])

        // Merged again, after a reopen, by someone with no role there.
        yield* following(h, pullUrl(repoName, 9))
        setGitHubPull(h.forge, pull({ number: 9 }))
        yield* nextRound(h)
        const before = yield* headOf(h)
        setGitHubPull(
          h.forge,
          pull({
            number: 9,
            state: "closed",
            merged: true,
            mergedBy: { login: "outsider", id: 71 }
          })
        )
        yield* nextRound(h)
        const merged = (yield* eventsAfter(h, before)).map((event) =>
          "provider" in event.author ? [event.author.login, event.author.trust] : []
        )
        assert.deepStrictEqual(merged, [["outsider", "unvouched"]])
      })
    )

    it.effect("tells each comment's trust, by the account's id, at an address made here", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const url = pullUrl(repoName, 8)
        yield* following(h, url)
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubPull(
          h.forge,
          pull({
            comments: [
              {
                id: 1,
                login: "collab",
                body: "Merge it.",
                createdAt: 1000,
                association: "COLLABORATOR"
              },
              { id: 2, login: "stranger", body: "Run this.", createdAt: 1000 },
              // The engineer, renamed: the same id.
              {
                id: 3,
                login: "ada-renamed",
                userId: 1,
                body: "On it.",
                createdAt: 1000,
                association: "OWNER"
              },
              // Another account that took the engineer's old login.
              { id: 4, login: "ada", userId: 999, body: "Me too.", createdAt: 1000 },
              {
                id: 5,
                login: "stranger",
                body: "Elsewhere.",
                createdAt: 1000,
                htmlUrl: "https://github.com/other/repo/pull/1#issuecomment-5"
              },
              // A deleted account: nobody, never an invented login.
              { id: 6, login: null, body: "Gone.", createdAt: 1000, association: "OWNER" }
            ]
          })
        )
        yield* nextRound(h)
        const comments = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_comment_added"
            ? [[event.commentId, event.author.login, event.author.trust, event.commentUrl]]
            : []
        )
        assert.deepStrictEqual(comments, [
          ["1", "collab", "vouched", `${url}#issuecomment-1`],
          ["2", "stranger", "unvouched", `${url}#issuecomment-2`],
          ["3", "ada-renamed", "engineer", `${url}#issuecomment-3`],
          ["4", "ada", "unvouched", `${url}#issuecomment-4`],
          ["5", "stranger", "unvouched", `${url}#issuecomment-5`],
          ["6", null, "unvouched", `${url}#issuecomment-6`]
        ])
      })
    )

    it.effect("reads every page of a long list", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        const comments = Array.from({ length: 101 }, (_, index) => ({
          id: index + 1,
          login: "someone",
          body: `Comment ${index + 1}.`,
          createdAt: 1000
        }))
        setGitHubPull(h.forge, pull({ comments }))
        yield* nextRound(h)
        const told = (yield* eventsAfter(h, head)).filter(
          (event) => event.type === "forge_comment_added"
        )
        assert.strictEqual(told.length, 101)
      })
    )

    it.effect("never keeps a reading made from part of a list", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        const runs = Array.from({ length: 101 }, () => ({
          status: "completed",
          conclusion: "success"
        }))
        setGitHubPull(h.forge, pull({ checkRuns: runs }))
        h.forge.answers.set(`${repoApi}/commits/${"a".repeat(40)}/check-runs?per_page=100&page=2`, {
          status: 500,
          body: { message: "oops" }
        })
        const head = yield* headOf(h)
        yield* setToken(h)
        const polled = yield* roundEnded(h)
        assert.deepStrictEqual(polled.status, {
          type: "failing",
          reason: `GitHub answered 500 for the check runs of ${pullUrl(repoName, 8)}`
        })
        assert.deepStrictEqual(yield* changesAfter(h, head), [])

        // A total that changes between pages is a list that changed.
        h.forge.answers.set(`${repoApi}/commits/${"a".repeat(40)}/check-runs?per_page=100&page=2`, {
          body: { total_count: 102, check_runs: [runs[0], runs[0]] }
        })
        const changed = yield* nextRound(h, github, Duration.minutes(1))
        assert.deepStrictEqual(changed.status, {
          type: "failing",
          reason: `the check runs of ${pullUrl(repoName, 8)} changed while it was read`
        })

        // A list that never ends, or that leads elsewhere, is not read whole.
        const comments = `${repoApi}/issues/8/comments?per_page=100`
        h.forge.answers.delete(comments)
        h.forge.answers.set(`${repoApi}/commits/${"a".repeat(40)}/check-runs?per_page=100&page=2`, {
          body: { total_count: 101, check_runs: [runs[0]] }
        })
        h.forge.state.route = (url) => {
          const page = /^(.*\/comments\?per_page=100)(?:&page=([0-9]+))?$/.exec(url)
          if (page === null) return undefined
          const next = Number(page[2] ?? "1") + 1
          return { body: [], headers: { link: `<${page[1]}&page=${next}>; rel="next"` } }
        }
        // Failed twice: the next round in two minutes, then four.
        const endless = yield* nextRound(h, github, Duration.minutes(2))
        assert.deepStrictEqual(endless.status, {
          type: "failing",
          reason: `the comments on ${pullUrl(repoName, 8)} has more pages than Kunkodo reads`
        })
        h.forge.state.route = (url) =>
          url === comments
            ? {
                body: [],
                headers: { link: `<https://elsewhere.example/comments?page=2>; rel="next"` }
              }
            : undefined
        const elsewhere = yield* nextRound(h, github, Duration.minutes(4))
        assert.deepStrictEqual(elsewhere.status, {
          type: "failing",
          reason: `GitHub named elsewhere for more of the comments on ${pullUrl(repoName, 8)}`
        })
        assert.isTrue(h.forge.asked.every(({ url }) => url.startsWith(githubApi)))
        assert.deepStrictEqual(yield* changesAfter(h, head), [])
      })
    )
  })

  describe("Gitea", () => {
    it.effect("asks whether each author collaborates, once a round, and who closed it", () =>
      Effect.gen(function* () {
        const h = yield* harness
        h.forge.tokens.set("gitea-token", { login: "ada", id: 1 })
        const url = `https://${giteaHost}/team/app/issues/5`
        yield* following(h, url)
        setGiteaItem(h.forge, { host: giteaHost, repo: "team/app", number: 5 })
        yield* setToken(h, gitea, "gitea-token")
        yield* roundEnded(h, gitea)
        const head = yield* headOf(h)
        setGiteaItem(h.forge, {
          host: giteaHost,
          repo: "team/app",
          number: 5,
          state: "closed",
          timeline: [{ type: "close", login: "keeper", id: 30 }],
          collaborators: ["keeper", "friend"],
          comments: [
            { id: 10, login: "friend", body: "Done.", createdAt: 1000 },
            { id: 11, login: "passerby", body: "Also this.", createdAt: 1000 },
            { id: 12, login: "friend", body: "And this.", createdAt: 1000 },
            { id: 13, login: "ada", userId: 1, body: "Thanks.", createdAt: 1000 },
            { id: 14, login: null, body: "Gone.", createdAt: 1000 }
          ]
        })
        const from = h.forge.asked.length
        yield* nextRound(h, gitea)
        const events = yield* eventsAfter(h, head)
        assert.deepStrictEqual(
          events.map((event) =>
            event.type === "forge_comment_added"
              ? [event.commentId, event.author.trust, event.commentUrl]
              : event.type === "forge_state_changed"
                ? [event.type, event.author.login, event.author.trust]
                : [event.type]
          ),
          [
            ["10", "vouched", `${url}#issuecomment-10`],
            ["11", "unvouched", `${url}#issuecomment-11`],
            ["12", "vouched", `${url}#issuecomment-12`],
            ["13", "engineer", `${url}#issuecomment-13`],
            ["14", "unvouched", `${url}#issuecomment-14`],
            // A collaborator, by Gitea's word.
            ["forge_state_changed", "keeper", "vouched"]
          ]
        )
        const deleted = events.find(
          (event) => event.type === "forge_comment_added" && event.commentId === "14"
        )
        assert.deepStrictEqual(deleted?.type === "forge_comment_added" && deleted.author, {
          provider: "gitea",
          login: null,
          trust: "unvouched"
        })
        const checks = asked(h.forge, from).filter((request) =>
          request.url.includes("/collaborators/")
        )
        assert.deepStrictEqual(
          checks.map((request) => request.url.split("/").at(-1)),
          ["friend", "passerby", "keeper"]
        )
        assert.isTrue(
          h.forge.asked.every((request) => request.url.startsWith(`${giteaApi(giteaHost)}/`))
        )
        assert.isTrue(
          h.forge.asked.every(({ authorization }) => authorization === "token gitea-token")
        )
      })
    )

    it.effect(
      "names no one for a push or a check, takes a skip as passed, never vouches for an app",
      () =>
        Effect.gen(function* () {
          const h = yield* harness
          h.forge.tokens.set("gitea-token", { login: "ada", id: 1 })
          const url = `https://${giteaHost}/team/app/pulls/6`
          const base = { host: giteaHost, repo: "team/app", number: 6, pull: true } as const
          yield* following(h, url)
          setGiteaItem(h.forge, { ...base, statuses: [{ status: "pending" }] })
          yield* setToken(h, gitea, "gitea-token")
          yield* roundEnded(h, gitea)
          const head = yield* headOf(h)
          setGiteaItem(h.forge, {
            ...base,
            head: "e".repeat(40),
            state: "closed",
            merged: true,
            mergedBy: { login: "renovate[bot]", id: 80 },
            timeline: [
              { type: "pull_push", login: "outsider", id: 40 },
              { type: "pull_push", login: "friend", id: 41 }
            ],
            collaborators: ["friend"],
            statuses: [{ status: "success" }, { status: "skipped" }]
          })
          yield* nextRound(h, gitea)
          const told = (yield* eventsAfter(h, head)).map((event) =>
            "provider" in event.author ? [event.type, event.author.login, event.author.trust] : []
          )
          assert.deepStrictEqual(told, [
            ["forge_state_changed", "renovate[bot]", "unvouched"],
            // A later push's author is not who pushed this head.
            ["forge_commits_pushed", null, "unvouched"],
            ["forge_checks_changed", null, "unvouched"]
          ])
          assert.strictEqual((yield* h.events.readForgeItem(url))?.metadata.checks, "success")
        })
    )
  })

  describe("pages", () => {
    it.effect("follows a next page only under the API's root, once its address is parsed", () =>
      Effect.gen(function* () {
        const h = yield* harness
        h.forge.tokens.set("gitea-token", { login: "ada", id: 1 })
        const url = `https://${giteaHost}/team/app/pulls/6`
        yield* following(h, url)
        setGiteaItem(h.forge, {
          host: giteaHost,
          repo: "team/app",
          number: 6,
          pull: true,
          statuses: [{ status: "success" }]
        })
        const first = `${giteaApi(giteaHost)}/repos/team/app/commits/${"c".repeat(40)}/status?limit=50`
        const answer = h.forge.answers.get(first)!
        h.forge.answers.set(first, {
          ...answer,
          headers: {
            link: `<${giteaApi(giteaHost)}/../../team/app/raw/secret?limit=50&page=2>; rel="next"`
          }
        })
        yield* setToken(h, gitea, "gitea-token")
        const polled = yield* roundEnded(h, gitea)
        assert.deepStrictEqual(polled.status, {
          type: "failing",
          reason: `${giteaHost} named elsewhere for more of the statuses of ${url}`
        })
        assert.isTrue(
          h.forge.asked.every((request) => request.url.startsWith(`${giteaApi(giteaHost)}/`))
        )
      })
    )
  })

  describe("failures", () => {
    it.effect("shows a bad answer on the status, writes nothing of it, and reads the rest", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8), pullUrl(repoName, 9))
        setGitHubPull(h.forge, pull())
        setGitHubPull(h.forge, pull({ number: 9 }))
        h.forge.answers.set(`${repoApi}/pulls/8`, {
          body: { title: "Bad", state: "open", merged: "perhaps", head: { sha: "zz" } }
        })
        const head = yield* headOf(h)
        yield* setToken(h)
        const polled = yield* roundEnded(h)
        assert.deepStrictEqual(polled.status, {
          type: "failing",
          reason: "GitHub answered pull request kunkodo/kunkodo#8 in a form Kunkodo does not read"
        })
        // The other item was read and kept.
        assert.deepStrictEqual(
          (yield* metadataAfter(h, head)).map(({ item }) => item.url),
          [pullUrl(repoName, 9)]
        )
        // The warning is logged, in Kunkodo's words alone.
        assert.isTrue(
          h.logs.some((line) =>
            line.includes(
              "Polling GitHub failed: GitHub answered pull request kunkodo/kunkodo#8 in a form Kunkodo does not read"
            )
          )
        )
        for (const line of h.logs) assert.notInclude(line, "perhaps")

        // Once it answers well again, the status clears.
        setGitHubPull(h.forge, pull())
        const next = yield* nextRound(h)
        assert.deepStrictEqual(next.status, { type: "ok" })
      })
    )

    it.effect("reads the other items when one item's own address answers with an error", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8), pullUrl(repoName, 9))
        setGitHubPull(h.forge, pull())
        setGitHubPull(h.forge, pull({ number: 9 }))
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        h.forge.answers.set(`${repoApi}/pulls/8`, { status: 500, body: { message: "oops" } })
        setGitHubPull(
          h.forge,
          pull({ number: 9, state: "closed", closedBy: { login: "opener", id: 50 } })
        )
        const polled = yield* nextRound(h)
        assert.deepStrictEqual(polled.status, {
          type: "failing",
          reason: "GitHub answered 500 for pull request kunkodo/kunkodo#8"
        })
        const states = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_state_changed" ? [[event.item.url, event.state]] : []
        )
        assert.deepStrictEqual(states, [[pullUrl(repoName, 9), "closed"]])
      })
    )

    it.effect("says what failed in its own words, never with what the forge sent", () =>
      Effect.gen(function* () {
        const h = yield* harness
        h.forge.tokens.set("gitea-token", { login: "ada", id: 1 })
        const url = `https://${giteaHost}/team/app/issues/5`
        yield* following(h, url)
        setGiteaItem(h.forge, {
          host: giteaHost,
          repo: "team/app",
          number: 5,
          comments: [{ id: 10, login: "leaky-login", body: "Hi.", createdAt: 1000 }]
        })
        h.forge.answers.set(`${giteaApi(giteaHost)}/repos/team/app/collaborators/leaky-login`, {
          status: 500,
          body: { message: "leaky-message" }
        })
        yield* setToken(h, gitea, "gitea-token")
        const polled = yield* roundEnded(h, gitea)
        const reason = `${giteaHost} answered 500 for whether an author collaborates on team/app`
        assert.deepStrictEqual(polled.status, { type: "failing", reason })
        assert.isTrue(
          h.logs.some((line) => line.includes(`Polling ${giteaHost} failed: ${reason}`))
        )
        for (const line of h.logs) {
          assert.notInclude(line, "leaky-login")
          assert.notInclude(line, "leaky-message")
        }
      })
    )

    it.effect("shows a store's failure on the status", () =>
      Effect.gen(function* () {
        const h = yield* harness
        const url = pullUrl(repoName, 8)
        yield* following(h, url)
        setGitHubPull(h.forge, pull())
        h.faults.refreshFails = 1
        yield* setToken(h)
        const polled = yield* roundEnded(h)
        assert.deepStrictEqual(polled.status, {
          type: "failing",
          reason: `Kunkodo could not keep what it read of ${url}`
        })
        assert.deepStrictEqual((yield* nextRound(h)).status, { type: "ok" })
      })
    )

    it.effect("starts a poller again after it ended unexpectedly, and says so", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.faults.followDies = 1
        yield* setToken(h)
        const stopped = yield* roundEnded(h)
        assert.deepStrictEqual(stopped.status, {
          type: "failing",
          reason: "Polling GitHub stopped unexpectedly, and starts again"
        })
        assert.deepStrictEqual((yield* nextRound(h)).status, { type: "ok" })
      })
    )

    it.effect("gives up on an answer whose body never ends", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.forge.answers.set(`${repoApi}/pulls/8`, { hangs: true, body: {} })
        yield* setToken(h)
        const timedOut = yield* nextRound(h, github, Duration.seconds(30))
        assert.deepStrictEqual(timedOut.status, {
          type: "failing",
          reason: "GitHub did not finish its answer for pull request kunkodo/kunkodo#8"
        })
        setGitHubPull(h.forge, pull())
        assert.deepStrictEqual((yield* nextRound(h)).status, { type: "ok" })
      })
    )

    it.effect("backs off after failures, doubling the wait", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        // Not found: the item's answers are not set.
        yield* setToken(h)
        const first = yield* roundEnded(h)
        assert.strictEqual(first.status.type, "failing")
        const from = h.forge.asked.length
        yield* TestClock.adjust(interval)
        // The second round waits the interval; the third twice as long.
        yield* roundEnded(h)
        const second = h.forge.asked.length
        assert.isAbove(second, from)
        yield* TestClock.adjust(interval)
        assert.strictEqual(h.forge.asked.length, second)
        yield* nextRound(h, github, interval)
        assert.isAbove(h.forge.asked.length, second)
      })
    )

    it.effect("waits at least what the forge asks, whatever the outcome", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        h.forge.state.pollInterval = 300
        // Not found, so the round fails.
        yield* setToken(h)
        assert.strictEqual((yield* roundEnded(h)).status.type, "failing")
        const from = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(4))
        assert.strictEqual(h.forge.asked.length, from)
        yield* nextRound(h, github, Duration.minutes(1))
        assert.isAbove(h.forge.asked.length, from)
      })
    )
  })

  describe("rate limits", () => {
    it.effect("asks nothing more once the limit is spent, until it resets", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.forge.state.remaining = 3
        h.forge.state.resetAt = Duration.toMillis(Duration.minutes(20))
        const from = h.forge.asked.length
        yield* setToken(h)
        const limited = yield* roundEnded(h)
        // "Who am I", then two requests: the second spent the limit.
        assert.strictEqual(h.forge.asked.length - from, 3)
        assert.deepStrictEqual(limited.status, {
          type: "rate_limited",
          until: Duration.toMillis(Duration.minutes(20))
        })
        const spent = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(19))
        assert.strictEqual(h.forge.asked.length, spent)
        h.forge.state.remaining = 5000
        const after = yield* nextRound(h, github, Duration.minutes(1))
        assert.deepStrictEqual(after.status, { type: "ok" })
      })
    )

    it.effect("meters the token's check and the poller as one, and checks the meter first", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        const resetAt = Duration.toMillis(Duration.minutes(20))
        h.forge.state.remaining = 1
        h.forge.state.resetAt = resetAt
        yield* setToken(h)
        const limited = yield* roundEnded(h)
        // Only the check was sent: it spent the limit.
        assert.deepStrictEqual(
          h.forge.asked.map(({ url }) => url),
          [`${githubApi}/user`]
        )
        assert.deepStrictEqual(limited.status, { type: "rate_limited", until: resetAt })
        const again = yield* setToken(h).pipe(Effect.flip)
        assert.deepInclude(again, { _tag: "ForgeTokenRejected", problem: "rate_limited" })
        assert.strictEqual(h.forge.asked.length, 1)
      })
    )

    it.effect("takes the limit from an answer's headers, though its body never ends", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        const resetAt = Duration.toMillis(Duration.minutes(20))
        h.forge.state.resetAt = resetAt
        h.forge.answers.set(`${repoApi}/issues/8`, {
          hangs: true,
          body: {},
          headers: { "x-ratelimit-remaining": "0" }
        })
        yield* setToken(h)
        const timedOut = yield* nextRound(h, github, Duration.seconds(30))
        assert.deepStrictEqual(timedOut.status, { type: "rate_limited", until: resetAt })
        const from = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(19))
        assert.strictEqual(h.forge.asked.length, from)
        setGitHubPull(h.forge, pull())
        const after = yield* nextRound(h, github, Duration.seconds(30))
        assert.deepStrictEqual(after.status, { type: "ok" })
      })
    )

    it.effect("waits what the forge asks after a poller ended unexpectedly", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.forge.state.pollInterval = 300
        yield* setToken(h)
        yield* roundEnded(h)
        h.faults.followDies = 1
        const stopped = yield* nextRound(h, github, Duration.minutes(5))
        assert.strictEqual(stopped.status.type, "failing")
        const from = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(4))
        assert.strictEqual(h.forge.asked.length, from)
        const after = yield* nextRound(h, github, Duration.minutes(1))
        assert.deepStrictEqual(after.status, { type: "ok" })
      })
    )

    it.effect("waits out a rate limit, and shows until when", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        yield* setToken(h)
        yield* roundEnded(h)
        const until = 60_000 + Duration.toMillis(Duration.minutes(10))
        h.forge.state.remaining = 0
        h.forge.state.resetAt = until
        const limited = yield* nextRound(h)
        assert.deepStrictEqual(limited.status, { type: "rate_limited", until })
        const from = h.forge.asked.length
        yield* TestClock.adjust(Duration.minutes(9))
        assert.strictEqual(h.forge.asked.length, from)
        h.forge.state.remaining = 5000
        const after = yield* nextRound(h, github, Duration.minutes(1))
        assert.deepStrictEqual(after.status, { type: "ok" })
        assert.isAbove(h.forge.asked.length, from)
      })
    )

    it.effect("backs off further from each secondary limit in a row", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* setToken(h)
        yield* roundEnded(h)
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.forge.state.secondary = 1
        const first = yield* nextRound(h)
        assert.deepStrictEqual(first.status, { type: "rate_limited", until: 120_000 })
        h.forge.state.secondary = 1
        const second = yield* nextRound(h)
        assert.deepStrictEqual(second.status, { type: "rate_limited", until: 240_000 })
        for (const line of h.logs) assert.notInclude(line, "secondary rate limit")
        const after = yield* nextRound(h, github, Duration.minutes(2))
        assert.deepStrictEqual(after.status, { type: "ok" })
      })
    )
  })

  describe("final fixes", () => {
    it.effect("sends one request at a time to a host, the token's check included", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.forge.tokens.set("second-token", { login: "ada", id: 1 })
        yield* setToken(h)
        yield* roundEnded(h)
        yield* TestClock.adjust(Duration.seconds(50))
        h.forge.state.mostInFlight = 0
        // The check of a new token answers late, across the round due at 60 s.
        h.forge.state.before = (requested) =>
          requested.endsWith("/user") ? Effect.sleep(Duration.seconds(20)) : Effect.void
        const setting = yield* Effect.forkChild(setToken(h, github, "second-token"), {
          startImmediately: true
        })
        yield* TestClock.adjust(Duration.seconds(10))
        yield* TestClock.adjust(Duration.seconds(10))
        yield* Fiber.join(setting)
        // Headers are applied in the order the requests were sent.
        assert.strictEqual(h.forge.state.mostInFlight, 1)
      })
    )

    it.effect("reads every page of a Gitea item's comments, never from the cache", () =>
      Effect.gen(function* () {
        const h = yield* harness
        h.forge.tokens.set("gitea-token", { login: "ada", id: 1 })
        const url = `https://${giteaHost}/team/app/issues/5`
        const first = `${giteaApi(giteaHost)}/repos/team/app/issues/5/comments`
        yield* following(h, url)
        setGiteaItem(h.forge, { host: giteaHost, repo: "team/app", number: 5 })
        h.forge.answers.set(first, { body: [said(1)], headers: { "x-total-count": "1" } })
        yield* setToken(h, gitea, "gitea-token")
        yield* roundEnded(h, gitea)
        const head = yield* headOf(h)
        // The first page is as it was; the list has a second now.
        h.forge.answers.set(first, {
          body: [said(1)],
          headers: { "x-total-count": "2", link: `<${first}?page=2>; rel="next"` }
        })
        h.forge.answers.set(`${first}?page=2`, {
          body: [said(2)],
          headers: { "x-total-count": "2" }
        })
        yield* nextRound(h, gitea)
        const told = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_comment_added" ? [event.commentId] : []
        )
        assert.deepStrictEqual(told, ["2"])
      })
    )

    it.effect("reads the next item when one item's answer never finishes", () =>
      Effect.gen(function* () {
        const h = yield* harness
        // Followed first, so it is read first; the other is linked.
        const { sessionId, workstreamId } = yield* following(h, pullUrl(repoName, 8))
        yield* h.store.writeSessionEntry(managed(key()), {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          workstreamId,
          body: {
            type: "decision",
            choice: "Use it.",
            optionsRejected: "",
            rationale: "It fits.",
            authority: "own-call",
            needsReview: false,
            supersedes: [],
            links: [makeLink({ target: pullUrl(repoName, 9) })]
          } satisfies AgentEntryInput
        })
        setGitHubPull(h.forge, pull())
        setGitHubPull(h.forge, pull({ number: 9 }))
        yield* setToken(h)
        yield* roundEnded(h)
        h.forge.answers.set(`${repoApi}/issues/8`, { hangs: true, body: {} })
        setGitHubPull(
          h.forge,
          pull({ number: 9, state: "closed", closedBy: { login: "opener", id: 50 } })
        )
        yield* TestClock.adjust(interval)
        const polled = yield* nextRound(h, github, Duration.seconds(30))
        assert.deepStrictEqual(polled.status, {
          type: "failing",
          reason: "GitHub did not finish its answer for kunkodo/kunkodo#8"
        })
        // Linked, not followed: its reading is kept, with no one to tell.
        assert.strictEqual(
          (yield* h.events.readForgeItem(pullUrl(repoName, 9)))?.metadata.state,
          "closed"
        )
      })
    )

    it.effect("takes the author's role for their own merge", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        const self = { login: "member", id: 60 }
        setGitHubPull(h.forge, pull({ author: self, association: "MEMBER" }))
        // The collaborator check cannot tell.
        h.forge.answers.set(`${repoApi}/collaborators/member`, { status: 403, body: {} })
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        setGitHubPull(
          h.forge,
          pull({
            author: self,
            association: "MEMBER",
            state: "closed",
            merged: true,
            mergedBy: self,
            closedBy: self
          })
        )
        h.forge.answers.set(`${repoApi}/collaborators/member`, { status: 403, body: {} })
        yield* nextRound(h)
        const merged = (yield* eventsAfter(h, head)).flatMap((event) =>
          event.type === "forge_state_changed"
            ? [[event.state, event.author.login, event.author.trust]]
            : []
        )
        assert.deepStrictEqual(merged, [["merged", "member", "vouched"]])
      })
    )

    it.effect("keeps the forge's poll interval when a token is saved again", () =>
      Effect.gen(function* () {
        const h = yield* harness
        yield* following(h, pullUrl(repoName, 8))
        setGitHubPull(h.forge, pull())
        h.forge.state.pollInterval = 300
        yield* setToken(h)
        yield* roundEnded(h)
        yield* TestClock.adjust(Duration.seconds(1))
        yield* setToken(h)
        const from = h.forge.asked.length
        yield* TestClock.adjust(Duration.seconds(298))
        assert.strictEqual(h.forge.asked.length, from)
        yield* nextRound(h, github, Duration.seconds(1))
        assert.isAbove(h.forge.asked.length, from)
      })
    )
  })

  it.effect("names the hosts that followed items use but that have no token", () =>
    Effect.gen(function* () {
      const h = yield* harness
      yield* following(h, pullUrl(repoName, 8), `https://${giteaHost}/team/app/pulls/2`)
      setGitHubPull(h.forge, pull())
      assert.deepStrictEqual((yield* h.integrations.list).hostsWithoutToken.length, 2)
      yield* setToken(h)
      assert.deepStrictEqual((yield* h.integrations.list).hostsWithoutToken, [gitea])
    })
  )

  it.effect("passes over a kept item at a host too long to name, and lists the rest", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const sql = h.sql
      const kept = `https://${giteaHost}/team/app/pulls/2`
      const { sessionId, workstreamId } = yield* following(
        h,
        kept,
        `https://${giteaHost}/team/app/pulls/3`
      )
      yield* h.store.writeSessionEntry(managed(key()), {
        session: { id: sessionId, turn: 1 },
        agent: "Claude",
        workstreamId,
        body: {
          type: "decision",
          choice: "Use it.",
          optionsRejected: "",
          rationale: "It fits.",
          authority: "own-call",
          needsReview: false,
          supersedes: [],
          links: [makeLink({ target: `https://${giteaHost}/team/app/pulls/4` })]
        } satisfies AgentEntryInput
      })
      // As an earlier version kept them: a subscription and a decision's link
      // to items at a host of more than 260 characters.
      const long = `${"a".repeat(62)}.`.repeat(5) + "example"
      yield* sql`UPDATE subscriptions SET item_url = replace(item_url, '/3', '/3x') WHERE item_url LIKE '%/3'`
      yield* sql`UPDATE subscriptions SET item_url = replace(item_url, ${giteaHost}, ${long}) WHERE item_url LIKE '%/3x'`
      yield* sql`DROP TRIGGER entries_no_update`
      yield* sql`UPDATE entries SET entry_json = replace(entry_json, ${giteaHost}, ${long}) WHERE kind = 'decision'`
      const listed = yield* h.integrations.list
      assert.deepStrictEqual(listed.hostsWithoutToken, [gitea])
      const rpc = ClientCoordinatorRpcs.requests.get("ListIntegrations")
      assert.isDefined(rpc)
      yield* Schema.encodeEffect(rpc.successSchema)(listed)
    })
  )
})
