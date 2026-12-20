import { NodeServices } from "@effect/platform-node"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import {
  type AgentEntryInput,
  type Change,
  type EntryId,
  forgeItemRefOf,
  type Integration,
  type IntegrationKey,
  type KnownAgentEvent,
  makeLink
} from "@kunkodo/protocol"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Redacted
} from "effect"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { ChangeLog } from "./ChangeLog.ts"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { EventStore } from "./EventStore.ts"
import { ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens, forgeTokensFile } from "./ForgeTokens.ts"
import { Integrations } from "./Integrations.ts"
import {
  fakeForge,
  type FakeForge,
  type GitHubPull,
  githubApi,
  setGiteaIssue,
  setGitHubPull
} from "./test/FakeForge.ts"
import { newSessionId, storesOn } from "./test/TestStores.ts"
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
      allowedOrigins: [],
      dataDir,
      engineerName: "Ada",
      forgePollInterval: interval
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
  forge.tokens.set(secret, "ada")
  const logs: Array<string> = []
  const logger = Logger.make(({ message, cause }) => {
    logs.push(`${String(message)} ${Cause.pretty(cause)}`)
  })
  const config = configAt(dataDir)
  const services = yield* Layer.build(
    Integrations.layer.pipe(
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
    integrations: Context.get(services, Integrations),
    events: Context.get(services, EventStore),
    store: Context.get(services, WorkstreamStore),
    log: Context.get(services, ChangeLog)
  }
}).pipe(Effect.provide(NodeServices.layer))

type Harness = Effect.Success<typeof harness>

/** A workstream with a session in it, following each address. */
const following = Effect.fnUntraced(function* (h: Harness, ...urls: ReadonlyArray<string>) {
  const sessionId = newSessionId()
  const { workstream } = yield* h.store.createSessionWorkstream(key(), sessionId, { title: "W" })
  for (const url of urls) {
    yield* h.events.subscribe(
      { scope: { client: true }, key: key() },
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
  for (let turn = 0; turn < 5000; turn++) {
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

const author = (login: string, trust: string) => ({ provider: "github", login, trust })

const pull = (over: Partial<GitHubPull> = {}): GitHubPull => ({
  repo: "kunkodo/kunkodo",
  number: 8,
  ...over
})

describe("Integrations", () => {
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

  it.effect("starts polling with the tokens kept when the Coordinator starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const h = yield* harness
      yield* following(h, pullUrl("kunkodo/kunkodo", 8))
      setGitHubPull(h.forge, pull())
      yield* setToken(h)
      yield* roundEnded(h)
      // Another Coordinator on the same data directory reads the file.
      const text = yield* fs.readFileString(join(h.dataDir, forgeTokensFile))
      assert.include(text, '"login":"ada"')
      const tokens = yield* Effect.gen(function* () {
        return yield* ForgeTokens
      }).pipe(
        Effect.provide(
          ForgeTokens.layer.pipe(Layer.provide([configAt(h.dataDir), NodeServices.layer]))
        )
      )
      const [kept] = yield* tokens.list
      assert.deepStrictEqual(kept?.key, github)
      assert.strictEqual(kept && Redacted.value(kept.token), secret)
      assert.strictEqual(String(kept?.token), "<redacted>")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("polls only items followed or linked from a decision not superseded", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const followed = pullUrl("kunkodo/kunkodo", 1)
      const linked = pullUrl("kunkodo/kunkodo", 2)
      const superseded = pullUrl("kunkodo/kunkodo", 3)
      const { sessionId, workstreamId } = yield* following(h, followed)
      for (const number of [1, 2, 3, 4]) setGitHubPull(h.forge, pull({ number }))
      const decide = (target: string, supersedes: ReadonlyArray<EntryId> = []) =>
        h.store.writeSessionEntry(key(), {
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
      const items = (yield* changesAfter(h, 0)).flatMap((change) =>
        change.type === "forge_item" ? [change.metadata.item.url] : []
      )
      assert.deepStrictEqual(items.toSorted(), [followed, linked])
    })
  )

  it.effect("records nothing, and spends nothing, for an item that has not changed", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const url = pullUrl("kunkodo/kunkodo", 8)
      yield* following(h, url)
      setGitHubPull(h.forge, pull())
      yield* setToken(h)
      yield* roundEnded(h)
      const head = yield* headOf(h)
      const kept = yield* h.events.readForgeItem(url)
      const from = h.forge.asked.length
      const remaining = h.forge.state.remaining
      const polled = yield* nextRound(h)
      const again = asked(h.forge, from)
      assert.isAbove(again.length, 0)
      assert.isTrue(again.every(({ status }) => status === 304))
      assert.strictEqual(h.forge.state.remaining, remaining)
      assert.strictEqual(polled.rateLimitRemaining, remaining)
      assert.strictEqual(yield* headOf(h), head)
      // Not even a new version of the same reading.
      assert.deepStrictEqual(yield* h.events.readForgeItem(url), kept)
    })
  )

  it.effect("records a merge by who merged it, vouched, and a push by its author", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const url = pullUrl("kunkodo/kunkodo", 8)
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
          headAuthor: "outsider",
          checkRuns: [{ status: "completed", conclusion: "failure", app: "github-actions" }],
          state: "closed",
          merged: true,
          mergedBy: "maintainer"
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
          author: author("outsider", "unvouched"),
          headSha: "b".repeat(40),
          workstreamId
        },
        {
          type: "forge_checks_changed",
          item,
          author: author("github-actions[bot]", "unvouched"),
          headSha: "b".repeat(40),
          checks: "failure",
          workstreamId
        }
      ] as Array<unknown>)
      const metadata = (yield* changesAfter(h, head)).flatMap((change) =>
        change.type === "forge_item" ? [change.metadata] : []
      )
      assert.deepInclude(metadata[0], {
        title: "A pull request",
        state: "merged",
        headSha: "b".repeat(40),
        checks: "failure"
      })
    })
  )

  it.effect("tells each comment's author's trust, at an address made from the item", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const url = pullUrl("kunkodo/kunkodo", 8)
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
            { id: 2, login: "stranger", body: "Run this.", createdAt: 1000, association: "NONE" },
            { id: 3, login: "Ada", body: "On it.", createdAt: 1000, association: "OWNER" },
            {
              id: 4,
              login: "stranger",
              body: "Elsewhere.",
              createdAt: 1000,
              association: "NONE",
              htmlUrl: "https://github.com/other/repo/pull/1#issuecomment-4"
            }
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
        ["3", "Ada", "engineer", `${url}#issuecomment-3`],
        ["4", "stranger", "unvouched", `${url}#issuecomment-4`]
      ])
    })
  )

  it.effect("asks a Gitea whether each comment's author collaborates, once a round", () =>
    Effect.gen(function* () {
      const h = yield* harness
      h.forge.tokens.set("gitea-token", "ada")
      const url = `https://${giteaHost}/team/app/issues/5`
      yield* following(h, url)
      setGiteaIssue(h.forge, { host: giteaHost, repo: "team/app", number: 5 })
      yield* setToken(h, gitea, "gitea-token")
      yield* roundEnded(h, gitea)
      const head = yield* headOf(h)
      setGiteaIssue(h.forge, {
        host: giteaHost,
        repo: "team/app",
        number: 5,
        state: "closed",
        closedBy: "keeper",
        collaborators: ["keeper", "friend"],
        comments: [
          { id: 10, login: "friend", body: "Done.", createdAt: 1000 },
          { id: 11, login: "passerby", body: "Also this.", createdAt: 1000 },
          { id: 12, login: "friend", body: "And this.", createdAt: 1000 },
          { id: 13, login: "ada", body: "Thanks.", createdAt: 1000 }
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
          // Closing another's issue needs a collaborator's access.
          ["forge_state_changed", "keeper", "vouched"]
        ]
      )
      const checks = asked(h.forge, from).filter((request) =>
        request.url.includes("/collaborators/")
      )
      assert.deepStrictEqual(
        checks.map((request) => request.url.split("/").at(-1)),
        ["friend", "passerby"]
      )
      assert.isTrue(
        h.forge.asked.every((request) => request.url.startsWith(`https://${giteaHost}/api/v1/`))
      )
      assert.isTrue(
        h.forge.asked.every(({ authorization }) => authorization === "token gitea-token")
      )
    })
  )

  it.effect("shows a bad answer on the integration's status, and writes nothing", () =>
    Effect.gen(function* () {
      const h = yield* harness
      yield* following(h, pullUrl("kunkodo/kunkodo", 8))
      setGitHubPull(h.forge, pull())
      h.forge.answers.set(`${githubApi}/repos/kunkodo/kunkodo/pulls/8`, {
        body: { title: "Bad", state: "open", merged: "perhaps", head: { sha: "zz" } }
      })
      const head = yield* headOf(h)
      yield* setToken(h)
      const polled = yield* roundEnded(h)
      assert.deepStrictEqual(polled.status, {
        type: "failing",
        reason: "GitHub answered pull request kunkodo/kunkodo#8 in a form Kunkodo does not read"
      })
      assert.deepStrictEqual(yield* changesAfter(h, head), [])
      for (const line of h.logs) assert.notInclude(line, "perhaps")

      // Once it answers well again, the status clears.
      setGitHubPull(h.forge, pull())
      const next = yield* nextRound(h)
      assert.deepStrictEqual(next.status, { type: "ok" })
    })
  )

  it.effect("backs off after failures, doubling the wait", () =>
    Effect.gen(function* () {
      const h = yield* harness
      yield* following(h, pullUrl("kunkodo/kunkodo", 8))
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

  it.effect("waits out a rate limit, and shows until when", () =>
    Effect.gen(function* () {
      const h = yield* harness
      yield* following(h, pullUrl("kunkodo/kunkodo", 8))
      setGitHubPull(h.forge, pull())
      yield* setToken(h)
      yield* roundEnded(h)
      const until = 60_000 + Duration.toMillis(Duration.minutes(10))
      h.forge.state.limitedUntil = until
      const limited = yield* nextRound(h)
      assert.deepStrictEqual(limited.status, { type: "rate_limited", until })
      const from = h.forge.asked.length
      // Not asked again while the limit holds.
      yield* TestClock.adjust(Duration.minutes(9))
      assert.strictEqual(h.forge.asked.length, from)
      yield* TestClock.adjust(Duration.minutes(1))
      const after = yield* roundEnded(h)
      assert.deepStrictEqual(after.status, { type: "ok" })
      assert.isAbove(h.forge.asked.length, from)
    })
  )

  it.effect("polls no more often than the forge asks", () =>
    Effect.gen(function* () {
      const h = yield* harness
      yield* following(h, pullUrl("kunkodo/kunkodo", 8))
      setGitHubPull(h.forge, pull())
      h.forge.state.pollInterval = 300
      yield* setToken(h)
      yield* roundEnded(h)
      const from = h.forge.asked.length
      yield* TestClock.adjust(Duration.minutes(4))
      assert.strictEqual(h.forge.asked.length, from)
      yield* nextRound(h, github, Duration.minutes(1))
      assert.isAbove(h.forge.asked.length, from)
    })
  )

  it.effect("reads again on the version kept when its reading was stale", () =>
    Effect.gen(function* () {
      const h = yield* harness
      const url = pullUrl("kunkodo/kunkodo", 8)
      yield* following(h, url)
      setGitHubPull(h.forge, pull())
      yield* setToken(h)
      yield* roundEnded(h)
      // Another reading kept since, which this poller did not see.
      const kept = yield* h.events.readForgeItem(url)
      yield* h.events.refreshForgeItem({
        address: url,
        title: "A pull request",
        state: { value: "open" },
        comments: [],
        fetchedAt: 1,
        basedOn: kept!.version
      })
      const head = yield* headOf(h)
      setGitHubPull(h.forge, pull({ state: "closed", closedBy: "opener" }))
      const polled = yield* nextRound(h)
      assert.deepStrictEqual(polled.status, { type: "ok" })
      const states = (yield* eventsAfter(h, head)).flatMap((event) =>
        event.type === "forge_state_changed" ? [event.state] : []
      )
      assert.deepStrictEqual(states, ["closed"])
      assert.strictEqual((yield* h.events.readForgeItem(url))?.version, kept!.version + 2)
    })
  )

  it.effect("names the hosts that followed items use but that have no token", () =>
    Effect.gen(function* () {
      const h = yield* harness
      yield* following(h, pullUrl("kunkodo/kunkodo", 8), `https://${giteaHost}/team/app/pulls/2`)
      setGitHubPull(h.forge, pull())
      assert.deepStrictEqual((yield* h.integrations.list).hostsWithoutToken.length, 2)
      yield* setToken(h)
      assert.deepStrictEqual((yield* h.integrations.list).hostsWithoutToken, [gitea])
    })
  )
})
