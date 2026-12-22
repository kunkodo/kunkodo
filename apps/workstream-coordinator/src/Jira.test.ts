import { NodeServices } from "@effect/platform-node"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import {
  type Change,
  forgeItemRefOf,
  type IntegrationKey,
  type KnownAgentEvent,
  makeLink,
  maxTextLength
} from "@kunkodo/protocol"
import { Clock, Context, Duration, Effect, FileSystem, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { ChangeLog } from "./ChangeLog.ts"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { EventStore } from "./EventStore.ts"
import { ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens, forgeTokensFile } from "./ForgeTokens.ts"
import { Integrations } from "./Integrations.ts"
import { documentText, maxNarrowing, searchBatch } from "./Jira.ts"
import { JiraSites } from "./JiraSites.ts"
import {
  credentials,
  fakeJira,
  type FakeJira,
  jiraCloudId,
  type JiraIssueSpec,
  type JiraUser
} from "./test/FakeJira.ts"
import { newSessionId, storesOn } from "./test/TestStores.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

const engineer = { type: "person", name: "Ada" } as const
const site = "team.atlassian.net"
const cloud: IntegrationKey = { provider: "jira", host: site }
const addedHost = "jira.example.test"
const added: IntegrationKey = { provider: "jira", host: addedHost }
const email = "ada@example.test"
const secret = "ATATT-the-engineers-token"
const interval = Duration.seconds(60)

const ada: JiraUser = { accountId: "557058:ada", displayName: "Ada", accountType: "atlassian" }
const lead: JiraUser = { accountId: "557058:lead", displayName: "Lead", accountType: "atlassian" }
const visitor: JiraUser = {
  accountId: "557058:visitor",
  displayName: "Visitor",
  accountType: "atlassian"
}
const app: JiraUser = { accountId: "557058:app", displayName: "Automation", accountType: "app" }
const customer: JiraUser = {
  accountId: "qm:customer",
  displayName: "Customer",
  accountType: "customer"
}

let keys = 0
const key = () => `key-${++keys}`

const browse = (host: string, issueKey: string) => `https://${host}/browse/${issueKey}`

const configAt = (dataDir: string, loopback: Readonly<Record<string, string>> = {}) =>
  Layer.succeed(
    CoordinatorConfig,
    CoordinatorConfig.of({
      port: 0,
      allowedOrigins: [],
      dataDir,
      engineerName: "Ada",
      forgePollInterval: interval,
      forgeLoopbackOrigins: loopback
    })
  )

/** The Coordinator's stores and integrations over a fake Jira site. */
const harness = (loopback?: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dataDir = join(yield* fs.makeTempDirectoryScoped(), "workstream-coordinator")
    const jira = fakeJira()
    jira.accounts.set(credentials(email, secret), ada)
    const services = yield* Layer.build(
      Integrations.layer.pipe(
        Layer.provideMerge(ForgeTokens.layer),
        Layer.provideMerge(ForgeProvider.layer.pipe(Layer.provide(jira.layer))),
        Layer.provideMerge(storesOn(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provideMerge(configAt(dataDir, loopback))
      )
    )
    return {
      jira,
      dataDir,
      integrations: Context.get(services, Integrations),
      events: Context.get(services, EventStore),
      store: Context.get(services, WorkstreamStore),
      log: Context.get(services, ChangeLog),
      sites: Context.get(services, JiraSites)
    }
  }).pipe(Effect.provide(NodeServices.layer))

type Harness = Effect.Success<ReturnType<typeof harness>>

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

const integrationOf = (h: Harness, of: IntegrationKey = cloud) =>
  Effect.map(h.integrations.list, ({ integrations }) =>
    integrations.find(({ provider, host }) => provider === of.provider && host === of.host)
  )

const roundEnded = Effect.fnUntraced(function* (h: Harness, of: IntegrationKey = cloud) {
  const now = yield* Clock.currentTimeMillis
  for (let turn = 0; turn < 100_000; turn++) {
    const found = yield* integrationOf(h, of)
    if (found?.lastPolledAt === now) return found
    yield* Effect.yieldNow
  }
  return assert.fail("The round never ended")
})

const nextRound = (h: Harness, of: IntegrationKey = cloud, by: Duration.Input = interval) =>
  TestClock.adjust(by).pipe(Effect.andThen(roundEnded(h, of)))

const headOf = (h: Harness) => Effect.map(h.log.readPage({ limit: 1 }), (page) => page.headCursor)

const eventsAfter = (h: Harness, cursor: number) =>
  Effect.map(h.log.read({ afterCursor: cursor, limit: 1000 }), (changes) =>
    changes.flatMap(({ change }: { change: Change }): Array<KnownAgentEvent> =>
      change.type === "event" ? [change.record.event as KnownAgentEvent] : []
    )
  )

const setToken = (h: Harness, of: IntegrationKey = cloud, cloudId?: string, token = secret) =>
  h.integrations.setToken(of, Redacted.make(token), { email, cloudId })

const searches = (jira: FakeJira, from = 0) =>
  jira.asked
    .slice(from)
    .filter(({ url }) => url.endsWith("/search/jql"))
    .map(({ body }) => (body as { jql: string }).jql)

const toDo = { id: "10000", name: "To Do", category: "new" }
const inReview = { id: "10001", name: "In Review", category: "indeterminate" }
const done = { id: "10002", name: "Done", category: "done" }

const issue = (issueKey: string, over: Partial<JiraIssueSpec> = {}): JiraIssueSpec => ({
  id: String(10_000 + Number(issueKey.split("-")[1])),
  key: issueKey,
  summary: `Issue ${issueKey}`,
  status: toDo,
  comments: [],
  updatedAt: 0,
  history: [],
  ...over
})

const author = (login: string | null, trust: "engineer" | "vouched" | "unvouched") => ({
  provider: "jira",
  login,
  trust
})

describe("Jira", () => {
  describe("tokens", () => {
    it.effect("reads the cloudId from the site with no credentials, and keeps the account", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const integration = yield* setToken(h)
        assert.deepInclude(integration, {
          provider: "jira",
          host: site,
          login: "Ada",
          status: { type: "ok" }
        })
        // Kept with the token only: never answered.
        for (const answer of [integration, yield* h.integrations.list]) {
          assert.notInclude(JSON.stringify(answer), email)
          assert.notInclude(JSON.stringify(answer), jiraCloudId)
        }
        const [tenant, myself] = h.jira.asked
        assert.strictEqual(tenant?.url, `https://${site}/_edge/tenant_info`)
        assert.isUndefined(tenant?.authorization)
        assert.strictEqual(
          myself?.url,
          `https://api.atlassian.com/ex/jira/${jiraCloudId}/rest/api/3/myself`
        )
        assert.strictEqual(
          myself?.authorization,
          `Basic ${Buffer.from(`${email}:${secret}`).toString("base64")}`
        )
        const fs = yield* FileSystem.FileSystem
        const file = join(h.dataDir, forgeTokensFile)
        assert.strictEqual(((yield* fs.stat(file)).mode & 0o777).toString(8), "600")
        const text = yield* fs.readFileString(file)
        assert.include(text, '"accountId":"557058:ada"')
        assert.include(text, `"cloudId":"${jiraCloudId}"`)
        // Only the file holds the token; no answer does.
        assert.notInclude(JSON.stringify(yield* h.integrations.list), secret)
        // Read again on start, and the site added.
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
        assert.deepInclude(kept, {
          type: "jira",
          key: cloud,
          login: "Ada",
          accountId: ada.accountId,
          email,
          cloudId: jiraCloudId
        })
      }).pipe(Effect.provide(NodeServices.layer))
    )

    it.effect("asks for the cloudId when the site does not say, and takes one given", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.state.tenantInfoFails = true
        const needed = yield* setToken(h, added).pipe(Effect.flip)
        assert.deepInclude(needed, {
          _tag: "ForgeTokenRejected",
          problem: "cloud_id_needed",
          host: addedHost
        })
        assert.deepStrictEqual((yield* h.integrations.list).integrations, [])
        const from = h.jira.asked.length
        const integration = yield* setToken(h, added, jiraCloudId)
        assert.deepInclude(integration, { provider: "jira", host: addedHost })
        // A cloudId given is not asked of the site.
        assert.notInclude(
          h.jira.asked.slice(from).map(({ url }) => url),
          `https://${addedHost}/_edge/tenant_info`
        )
        assert.isTrue((yield* h.sites.current).has(addedHost))
      })
    )

    it.effect("refuses a token Jira does not take, and a host another provider has", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const refused = yield* setToken(h, cloud, undefined, "not-a-token").pipe(Effect.flip)
        assert.deepInclude(refused, {
          problem: "refused",
          message: `${site} did not accept the token`
        })
        const wrongCloud = yield* setToken(h, cloud, "00000000-0000-4000-8000-000000000000").pipe(
          Effect.flip
        )
        assert.deepInclude(wrongCloud, { problem: "refused" })
        yield* setToken(h, added, jiraCloudId)
        const gitea = yield* h.integrations
          .setToken({ provider: "gitea", host: addedHost }, Redacted.make("gitea-token"))
          .pipe(Effect.flip)
        assert.deepInclude(gitea, { problem: "other_provider", host: addedHost })
        yield* h.integrations.removeToken(added)
        assert.isFalse((yield* h.sites.current).has(addedHost))
      })
    )
  })

  describe("polling", () => {
    it.effect("searches a site's issues together, then only those updated since", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.setIssue(issue("OPS-1"))
        h.jira.setIssue(issue("OPS-2"))
        const { workstreamId } = yield* following(
          h,
          browse(site, "OPS-1"),
          `https://${site}/jira/software/projects/OPS/boards/1?selectedIssue=OPS-2`
        )
        yield* setToken(h)
        yield* roundEnded(h)
        assert.deepStrictEqual(searches(h.jira), ['(key in ("OPS-1", "OPS-2"))'])
        const search = h.jira.asked.find(({ url }) => url.endsWith("/search/jql"))
        assert.deepStrictEqual((search?.body as { fields: unknown } | undefined)?.fields, [
          "summary",
          "status",
          "comment"
        ])
        const kept = yield* h.events.readForgeItem(browse(site, "OPS-1"))
        assert.deepInclude(kept?.metadata, { title: "Issue OPS-1", state: "open", status: "To Do" })

        // A minute on: only what was updated since the last search, a minute before.
        const head = yield* headOf(h)
        const from = h.jira.asked.length
        const now = yield* Clock.currentTimeMillis
        h.jira.setIssue(
          issue("OPS-1", {
            status: inReview,
            updatedAt: now + 30_000,
            history: [{ at: now + 30_000, to: inReview.id, author: lead }],
            comments: [{ id: "100", author: visitor, text: "Looks good", createdAt: now + 30_000 }]
          })
        )
        h.jira.editors.add(`OPS ${lead.accountId}`)
        yield* nextRound(h)
        assert.deepStrictEqual(searches(h.jira, from), [
          '(key in ("OPS-1", "OPS-2") AND updated >= "-2m")'
        ])
        const item = forgeItemRefOf(browse(site, "OPS-1"))!
        assert.deepStrictEqual(yield* eventsAfter(h, head), [
          {
            type: "forge_comment_added",
            workstreamId,
            item,
            author: author("Visitor", "unvouched"),
            commentId: "100",
            commentUrl: `${item.url}?focusedCommentId=100`,
            body: "Looks good"
          },
          {
            type: "forge_state_changed",
            workstreamId,
            item,
            author: author("Lead", "vouched"),
            state: "open",
            status: "In Review"
          }
        ])
        // Read again in the minute's overlap: nothing new is recorded.
        const quiet = yield* headOf(h)
        yield* nextRound(h)
        assert.strictEqual(yield* headOf(h), quiet)
        // Nothing updated since: one search, nothing handed to the store.
        const before = h.jira.asked.length
        yield* nextRound(h)
        assert.deepStrictEqual(
          h.jira.asked.slice(before).map(({ url }) => new URL(url).pathname.split("/").pop()),
          ["jql"]
        )
        assert.strictEqual(yield* headOf(h), quiet)
      })
    )

    it.effect("closes an issue by its status's category, and reads every comment", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const comments = [1, 2, 3, 4, 5].map((n) => ({
          id: String(200 + n),
          author: ada,
          text: `Comment ${n}`,
          createdAt: 0
        }))
        h.jira.setIssue(issue("OPS-3", { status: done, comments }))
        yield* following(h, browse(site, "OPS-3"))
        yield* setToken(h)
        yield* roundEnded(h)
        const kept = yield* h.events.readForgeItem(browse(site, "OPS-3"))
        assert.deepInclude(kept?.metadata, { state: "closed", status: "Done" })
        assert.deepStrictEqual(
          h.jira.asked
            .filter(({ url }) => url.includes("/comment?"))
            .map(({ url }) => new URL(url).searchParams.get("startAt")),
          // On from where the search's own page of comments ended.
          ["2", "4"]
        )
      })
    )

    it.effect(
      "vouches only for a person who may edit issues; never an app, a customer or no one",
      () =>
        Effect.gen(function* () {
          const h = yield* harness()
          h.jira.editors.add(`OPS ${lead.accountId}`)
          // An app's account may edit issues too: it is still unvouched.
          h.jira.editors.add(`OPS ${app.accountId}`)
          yield* following(h, browse(site, "OPS-4"))
          h.jira.setIssue(issue("OPS-4"))
          yield* setToken(h)
          yield* roundEnded(h)
          const head = yield* headOf(h)
          const now = yield* Clock.currentTimeMillis
          const said = (id: string, who: JiraUser | undefined) => ({
            id,
            ...(who === undefined ? {} : { author: who }),
            text: `By ${id}`,
            createdAt: now + 1
          })
          h.jira.setIssue(
            issue("OPS-4", {
              updatedAt: now + 1,
              comments: [
                said("1", ada),
                said("2", lead),
                said("3", visitor),
                said("4", app),
                said("5", customer),
                said("6", undefined)
              ]
            })
          )
          yield* nextRound(h)
          const trust = (yield* eventsAfter(h, head)).flatMap((event) =>
            event.type === "forge_comment_added" ? [[event.author.login, event.author.trust]] : []
          )
          assert.deepStrictEqual(trust, [
            ["Ada", "engineer"],
            ["Lead", "vouched"],
            ["Visitor", "unvouched"],
            ["Automation", "unvouched"],
            ["Customer", "unvouched"],
            [null, "unvouched"]
          ])
          // Asked once a round for each person: never for the engineer, an app or a customer.
          const asked = h.jira.asked
            .filter(({ url }) => url.includes("/permission/search"))
            .map(({ url }) => new URL(url).searchParams.get("accountId"))
          assert.deepStrictEqual(asked, [lead.accountId, visitor.accountId])
        })
    )

    it.effect("affirms nothing when the token may not search permissions", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.state.permissionForbidden = true
        h.jira.editors.add(`OPS ${lead.accountId}`)
        yield* following(h, browse(site, "OPS-5"))
        h.jira.setIssue(issue("OPS-5"))
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        const now = yield* Clock.currentTimeMillis
        h.jira.setIssue(
          issue("OPS-5", {
            updatedAt: now,
            comments: [{ id: "7", author: lead, text: "Hi", createdAt: now }]
          })
        )
        const integration = yield* nextRound(h)
        assert.deepStrictEqual(integration.status, { type: "ok" })
        const [event] = yield* eventsAfter(h, head)
        assert.deepInclude(event, { author: author("Lead", "unvouched") })
      })
    )

    it.effect("asks again of each issue alone when Jira cannot find one, and reads the rest", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.setIssue(issue("OPS-6"))
        yield* following(h, browse(site, "OPS-6"), browse(site, "GONE-1"))
        yield* setToken(h)
        const integration = yield* roundEnded(h)
        const [together, ...alone] = searches(h.jira)
        assert.sameMembers(/\(key in \((.*)\)\)/.exec(together ?? "")?.[1]?.split(", ") ?? [], [
          '"OPS-6"',
          '"GONE-1"'
        ])
        assert.sameMembers(alone, ['(key in ("OPS-6"))', '(key in ("GONE-1"))'])
        assert.isNotNull(yield* h.events.readForgeItem(browse(site, "OPS-6")))
        assert.deepStrictEqual(integration.status, {
          type: "failing",
          reason: `${browse(site, "GONE-1")} was not found, or the token cannot read it`
        })
      })
    )

    it.effect("searches in batches, each page by its token", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.state.issuesPerPage = 40
        const keysOf = Array.from({ length: searchBatch + 5 }, (_, n) => `OPS-${n + 1}`)
        for (const issueKey of keysOf) h.jira.setIssue(issue(issueKey))
        yield* following(h, ...keysOf.map((issueKey) => browse(site, issueKey)))
        yield* setToken(h)
        yield* roundEnded(h)
        const sent = h.jira.asked
          .filter(({ url }) => url.endsWith("/search/jql"))
          .map(({ body }) => body as { jql: string; nextPageToken?: string })
        assert.deepStrictEqual(
          sent.map(({ jql, nextPageToken }) => [jql.split(",").length, nextPageToken]),
          [
            [searchBatch, undefined],
            [searchBatch, "40"],
            [searchBatch, "80"],
            [5, undefined]
          ]
        )
        for (const issueKey of keysOf) {
          assert.isNotNull(yield* h.events.readForgeItem(browse(site, issueKey)), issueKey)
        }
      })
    )

    it.effect("waits out a 429 for what Retry-After asks, through the host's meter", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.setIssue(issue("OPS-8"))
        yield* following(h, browse(site, "OPS-8"))
        yield* setToken(h)
        yield* roundEnded(h)
        h.jira.state.limited = 1
        h.jira.state.retryAfter = 600
        const limited = yield* nextRound(h)
        const now = yield* Clock.currentTimeMillis
        assert.deepStrictEqual(limited.status, { type: "rate_limited", until: now + 600_000 })
        const asked = h.jira.asked.length
        yield* TestClock.adjust(Duration.seconds(300))
        assert.strictEqual(h.jira.asked.length, asked)
        const after = yield* nextRound(h, cloud, Duration.seconds(300))
        assert.deepStrictEqual(after.status, { type: "ok" })
      })
    )

    it.effect("polls an added site's issues once its token adds it, through loopback origins", () =>
      Effect.gen(function* () {
        const h = yield* harness({
          [addedHost]: "http://127.0.0.1:9101",
          "api.atlassian.com": "http://127.0.0.1:9102"
        })
        h.jira.setIssue(issue("OPS-9"))
        yield* setToken(h, added)
        const { sessionId, workstreamId } = yield* following(h, browse(addedHost, "OPS-9"))
        yield* h.store.writeSessionEntry(key(), {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          workstreamId,
          body: {
            type: "decision",
            choice: "Track it.",
            optionsRejected: "",
            rationale: "It is upstream.",
            authority: "own-call",
            needsReview: false,
            supersedes: [],
            links: [makeLink({ target: browse(addedHost, "OPS-9"), kind: "issue" })]
          }
        })
        yield* nextRound(h, added)
        assert.deepStrictEqual(
          [...new Set(h.jira.asked.map(({ url }) => new URL(url).origin))],
          ["http://127.0.0.1:9101", "http://127.0.0.1:9102"]
        )
        assert.isNotNull(yield* h.events.readForgeItem(browse(addedHost, "OPS-9")))
      })
    )
  })

  describe("review round 1", () => {
    it.effect("reads the status's actor from a changelog with numeric times", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.state.numericChangelogTimes = true
        h.jira.editors.add(`OPS ${lead.accountId}`)
        const { workstreamId } = yield* following(h, browse(site, "OPS-1"))
        h.jira.setIssue(issue("OPS-1"))
        yield* setToken(h)
        yield* roundEnded(h)
        const head = yield* headOf(h)
        const now = yield* Clock.currentTimeMillis
        h.jira.setIssue(
          issue("OPS-1", {
            status: done,
            updatedAt: now,
            history: [
              { at: now - 120_000, to: inReview.id, author: visitor },
              { at: now, to: done.id, author: lead }
            ],
            comments: [{ id: "9", author: ada, text: "Done.", createdAt: now }]
          })
        )
        const integration = yield* nextRound(h)
        assert.deepStrictEqual(integration.status, { type: "ok" })
        const item = forgeItemRefOf(browse(site, "OPS-1"))!
        assert.deepStrictEqual(yield* eventsAfter(h, head), [
          {
            type: "forge_comment_added",
            workstreamId,
            item,
            author: author("Ada", "engineer"),
            commentId: "9",
            commentUrl: `${item.url}?focusedCommentId=9`,
            body: "Done."
          },
          {
            type: "forge_state_changed",
            workstreamId,
            item,
            author: author("Lead", "vouched"),
            state: "closed",
            status: "Done"
          }
        ])
      })
    )

    it.effect("searches a batch once when it keeps failing, within the round's narrowing", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const keysOf = Array.from({ length: searchBatch }, (_, n) => `OPS-${n + 1}`)
        for (const issueKey of keysOf) {
          h.jira.setIssue(issue(issueKey))
          h.jira.state.failingKeys.set(issueKey, 500)
        }
        yield* following(h, ...keysOf.map((issueKey) => browse(site, issueKey)))
        yield* setToken(h)
        const integration = yield* roundEnded(h)
        const sent = searches(h.jira)
        assert.strictEqual(sent.length, 1 + maxNarrowing)
        // Every key once, and once more in each narrowing level, at most.
        const named = sent.reduce((sum, jql) => sum + jql.split(",").length, 0)
        assert.isAtMost(named, searchBatch * 5)
        assert.strictEqual(integration.status.type, "failing")
      })
    )

    it.effect(
      "keeps the readings a narrowed batch found, and fails only the issues that failed",
      () =>
        Effect.gen(function* () {
          const h = yield* harness()
          for (const issueKey of ["OPS-1", "OPS-3", "OPS-4"]) h.jira.setIssue(issue(issueKey))
          h.jira.state.failingKeys.set("OPS-3", 500)
          const urls = ["OPS-1", "GONE-2", "OPS-3", "OPS-4"].map((issueKey) =>
            browse(site, issueKey)
          )
          yield* following(h, ...urls)
          yield* setToken(h)
          yield* roundEnded(h)
          for (const [url, kept] of urls.map(
            (address, n) => [address, n === 0 || n === 3] as const
          )) {
            assert.strictEqual((yield* h.events.readForgeItem(url)) !== null, kept, url)
          }
          // The key Jira cannot find is searched alone from then on.
          const from = h.jira.asked.length
          h.jira.state.failingKeys.clear()
          yield* nextRound(h)
          const again = searches(h.jira, from)
          assert.include(again, '(key in ("GONE-2"))')
          assert.isTrue(
            again.every((jql) => jql === '(key in ("GONE-2"))' || !jql.includes("GONE"))
          )
          assert.isNotNull(yield* h.events.readForgeItem(browse(site, "OPS-3")))
        })
    )

    it.effect("reads an issue's http: and https: addresses as one", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.setIssue(issue("OPS-1"))
        yield* following(h, browse(site, "OPS-1"), `http://${site}/browse/ops-1`)
        yield* setToken(h)
        const integration = yield* roundEnded(h)
        assert.deepStrictEqual(searches(h.jira), ['(key in ("OPS-1"))'])
        assert.deepStrictEqual(integration.status, { type: "ok" })
      })
    )

    it.effect("never takes a search or comment list that contradicts itself as whole", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.state.issuesPerPage = 1
        h.jira.setIssue(issue("OPS-1"))
        h.jira.setIssue(issue("OPS-2"))
        yield* following(h, browse(site, "OPS-1"), browse(site, "OPS-2"))
        yield* setToken(h)
        yield* roundEnded(h)
        const now = yield* Clock.currentTimeMillis
        h.jira.setIssue(issue("OPS-1", { summary: "Renamed", updatedAt: now }))
        h.jira.setIssue(issue("OPS-2", { status: done, updatedAt: now }))
        const head = yield* headOf(h)
        // More said to follow, and no next page named, even of each issue
        // alone: nothing is taken as unchanged, and nothing is kept.
        h.jira.state.searchEndsEarly = true
        h.jira.state.issuesPerPage = 0
        const broken = yield* nextRound(h)
        assert.deepStrictEqual(broken.status, {
          type: "failing",
          reason: `${browse(site, "OPS-1")} named no next page`
        })
        assert.strictEqual(yield* headOf(h), head)
        // Read again, from the search before the one that failed.
        h.jira.state.searchEndsEarly = false
        h.jira.state.issuesPerPage = 1
        const from = h.jira.asked.length
        yield* nextRound(h)
        // Two pages of one search.
        assert.deepStrictEqual(searches(h.jira, from), [
          '(key in ("OPS-1", "OPS-2") AND updated >= "-3m")',
          '(key in ("OPS-1", "OPS-2") AND updated >= "-3m")'
        ])
        assert.deepInclude((yield* h.events.readForgeItem(browse(site, "OPS-2")))?.metadata, {
          state: "closed"
        })
        // A comment list that answers its first page again.
        h.jira.state.commentsRepeat = true
        const later = yield* Clock.currentTimeMillis
        h.jira.setIssue(
          issue("OPS-1", {
            updatedAt: later,
            comments: [1, 2, 3, 4].map((n) => ({
              id: String(n),
              author: ada,
              text: `${n}`,
              createdAt: later
            }))
          })
        )
        const repeated = yield* nextRound(h)
        assert.deepStrictEqual(repeated.status, {
          type: "failing",
          reason: `The comments on ${browse(site, "OPS-1")} changed while they were read`
        })
      })
    )

    it.effect("lists an added site its followed issues need once its token is removed", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.setIssue(issue("OPS-9"))
        yield* setToken(h, added, jiraCloudId)
        yield* following(h, browse(addedHost, "OPS-9"), browse(site, "OPS-9"))
        yield* h.integrations.removeToken(added)
        const { hostsWithoutToken } = yield* h.integrations.list
        assert.sameDeepMembers([...hostsWithoutToken], [added, cloud])
      })
    )

    it.effect("waits until a 429's reset, as a date, with no count of what remains", () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.jira.setIssue(issue("OPS-8"))
        yield* following(h, browse(site, "OPS-8"))
        yield* setToken(h)
        yield* roundEnded(h)
        const now = yield* Clock.currentTimeMillis
        const reset = now + interval.pipe(Duration.toMillis) + 600_000
        h.jira.state.limited = 1
        h.jira.state.limitedHeaders = { "x-ratelimit-reset": new Date(reset).toISOString() }
        const limited = yield* nextRound(h)
        assert.deepStrictEqual(limited.status, { type: "rate_limited", until: reset })
        const asked = h.jira.asked.length
        yield* TestClock.adjust(Duration.seconds(590))
        assert.strictEqual(h.jira.asked.length, asked)
        const after = yield* nextRound(h, cloud, Duration.seconds(10))
        assert.deepStrictEqual(after.status, { type: "ok" })
      })
    )
  })

  it("reads a comment's Atlassian Document Format as text", () => {
    assert.strictEqual(
      documentText({
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Hi " },
              { type: "mention", attrs: { id: "x", text: "@Lead" } },
              { type: "hardBreak" },
              { type: "text", text: "see", marks: [{ type: "strong" }] },
              { type: "inlineCard", attrs: { url: "https://example.test/x" } }
            ]
          },
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }]
              }
            ]
          },
          { type: "paragraph", content: [{ type: "emoji", attrs: { shortName: ":tada:" } }] }
        ]
      }),
      "Hi @Lead\nseehttps://example.test/x\none\n\n:tada:"
    )
    assert.strictEqual(documentText(undefined), "")
    // Whitespace costs time in proportion to its length, and the text is bounded.
    const spaces = " ".repeat(20_000)
    const started = performance.now()
    const text = documentText({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: `${spaces}x${spaces}\n${spaces}` }] },
        ...Array.from({ length: 100 }, () => ({
          type: "paragraph",
          content: [{ type: "text", text: "y".repeat(10_000) }]
        }))
      ]
    })
    assert.isBelow(performance.now() - started, 200)
    assert.strictEqual(text.length, maxTextLength)
    assert.isTrue(text.startsWith("x\n\ny"))
    assert.strictEqual(
      documentText({ type: "paragraph", content: [{ type: "text", text: "a \t\n\n\n\nb" }] }),
      "a\n\nb"
    )
    assert.strictEqual(documentText("plain"), "plain")
  })
})
