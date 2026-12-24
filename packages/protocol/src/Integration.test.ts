import { assert, describe, it } from "@effect/vitest"
import { Effect, Redacted, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  ClientCoordinatorRpcs,
  ForgeAccount,
  ForgeTokenRejected,
  Integration,
  forgeItemRefOf,
  integrationKeyOf,
  integrationKeyOfHost,
  recogniseLink,
  SubscriptionTargetInput
} from "./index.ts"

describe("Integration", () => {
  it("names the integration that reads an item's address", () => {
    assert.deepStrictEqual(integrationKeyOf("https://www.github.com/a/b/pull/1"), {
      provider: "github",
      host: "github.com"
    })
    assert.deepStrictEqual(integrationKeyOf("http://Gitea.Example:3000/a/b/issues/2#x"), {
      provider: "gitea",
      host: "gitea.example:3000"
    })
    assert.isUndefined(integrationKeyOf("https://example.com/readme"))
  })

  it("names one integration for a host however it is written, as polling does", () => {
    const github = { provider: "github", host: "github.com" }
    const gitea = { provider: "gitea", host: "git.example.test" }
    for (const typed of ["github.com", "GitHub.com", "www.github.com", "github.com:443"]) {
      assert.deepStrictEqual(integrationKeyOfHost(typed), github, typed)
    }
    assert.deepStrictEqual(integrationKeyOfHost("git.example.test:443"), gitea)
    assert.deepStrictEqual(integrationKeyOfHost("git.example.test."), gitea)
    assert.deepStrictEqual(integrationKeyOfHost("git.example.test:3000"), {
      ...gitea,
      host: "git.example.test:3000"
    })
    for (const address of [
      "https://www.github.com/a/b/pull/1",
      "https://github.com:443/a/b/pull/1",
      "http://github.com:443/a/b/pull/1"
    ]) {
      assert.deepStrictEqual(integrationKeyOf(address), github, address)
    }
    assert.deepStrictEqual(integrationKeyOf("https://git.example.test:443/a/b/pulls/1"), gitea)
    assert.deepStrictEqual(integrationKeyOf("http://git.example.test:443/a/b/pulls/1"), gitea)
    assert.deepStrictEqual(integrationKeyOf("https://git.example.test:3000/a/b/pulls/1"), {
      ...gitea,
      host: "git.example.test:3000"
    })
    for (const wrong of ["", "git.example.test:0", "git.example.test:70000", "a b", "x/y"]) {
      assert.isUndefined(integrationKeyOfHost(wrong), wrong)
    }
  })

  it.effect("recognises no item at a host an integration cannot name", () =>
    Effect.gen(function* () {
      const long = `${"a".repeat(62)}.`.repeat(5) + "example"
      assert.isAbove(long.length, 260)
      const address = `https://${long}/team/repo/pulls/1`
      assert.isUndefined(integrationKeyOfHost(long))
      assert.isUndefined(integrationKeyOf(address))
      assert.isUndefined(forgeItemRefOf(address))
      assert.deepStrictEqual(recogniseLink(address), { kind: "url" })
      yield* assertRejected(SubscriptionTargetInput, {
        type: "forge_item",
        workstreamId: "01a28d6d-51b4-7691-9683-0000000000cc",
        url: address
      })
    })
  )

  it.effect("sends a token once, redacted, for a provider at its own host", () =>
    Effect.gen(function* () {
      const rpc = ClientCoordinatorRpcs.requests.get("SetForgeToken")
      assert.isDefined(rpc)
      const codec = Schema.fromJsonString(Schema.toCodecJson(rpc.payloadSchema))
      const decoded = yield* Schema.decodeUnknownEffect(codec)(
        JSON.stringify({ provider: "gitea", host: "gitea.example", token: "secret" })
      )
      const token = typeof decoded === "object" && "token" in decoded ? decoded.token : undefined
      assert.isTrue(Redacted.isRedacted(token))
      assert.notInclude(String(token), "secret")
      for (const wrong of [
        { provider: "github", host: "gitea.example", token: "secret" },
        { provider: "gitea", host: "github.com", token: "secret" },
        { provider: "gitea", host: "Gitea.Example", token: "secret" },
        { provider: "gitea", host: "www.github.com", token: "secret" },
        { provider: "gitea", host: "gitea.example:443", token: "secret" },
        { provider: "gitea", host: "gitea.example.", token: "secret" },
        { provider: "gitea", host: "gitea.example", token: "with space" }
      ]) {
        const refused = yield* Schema.decodeUnknownEffect(codec)(JSON.stringify(wrong)).pipe(
          Effect.flip
        )
        assert.strictEqual(refused._tag, "SchemaError")
      }
    })
  )

  it.effect("reads an account a machine reports only at its provider's host, by a plain id", () =>
    Effect.gen(function* () {
      const account = {
        provider: "github",
        host: "github.com",
        login: "ada",
        accountId: "77"
      } as const
      const jira = {
        provider: "jira",
        host: "team.atlassian.net",
        login: "Ada L.",
        accountId: "712020:0a1b-2c"
      } as const
      for (const right of [account, jira]) {
        yield* assertRoundTrip(ForgeAccount, right)
      }
      for (const wrong of [
        { ...account, host: "git.example.test" },
        { ...jira, provider: "gitea" },
        { ...account, accountId: "" },
        { ...account, accountId: "7 7" },
        { ...account, accountId: "7".repeat(129) }
      ]) {
        yield* assertRejected(ForgeAccount, wrong)
      }
    })
  )

  it.effect("takes a Jira site's token with its email, and a cloudId if given", () =>
    Effect.gen(function* () {
      const rpc = ClientCoordinatorRpcs.requests.get("SetForgeToken")
      assert.isDefined(rpc)
      const codec = Schema.fromJsonString(Schema.toCodecJson(rpc.payloadSchema))
      const jira = {
        provider: "jira",
        host: "team.atlassian.net",
        email: "ada@example.test",
        token: "ATATT-secret"
      }
      for (const right of [
        jira,
        { ...jira, cloudId: "11111111-2222-4333-8444-555555555555" },
        { ...jira, host: "jira.example.test" }
      ]) {
        yield* Schema.decodeUnknownEffect(codec)(JSON.stringify(right))
      }
      for (const wrong of [
        { ...jira, email: undefined },
        { ...jira, email: "not an email" },
        { ...jira, cloudId: "../other" },
        { ...jira, host: "github.com" },
        { provider: "gitea", host: "team.atlassian.net", token: "secret" },
        { provider: "gitea", host: "gitea.example", token: "secret", email: "a@b.test" },
        { provider: "github", host: "github.com", token: "secret", cloudId: "abc" }
      ]) {
        const refused = yield* Schema.decodeUnknownEffect(codec)(JSON.stringify(wrong)).pipe(
          Effect.flip
        )
        assert.strictEqual(refused._tag, "SchemaError", JSON.stringify(wrong))
      }
      assert.deepStrictEqual(integrationKeyOf("https://team.atlassian.net/browse/OPS-1"), {
        provider: "jira",
        host: "team.atlassian.net"
      })
      assert.deepStrictEqual(
        integrationKeyOf("https://jira.example.test/browse/OPS-1", new Set(["jira.example.test"])),
        { provider: "jira", host: "jira.example.test" }
      )
    })
  )

  it.effect("says a site catching up as data, which an older Coordinator leaves out", () =>
    Effect.gen(function* () {
      const site = {
        provider: "jira",
        host: "team.atlassian.net",
        login: "Ada",
        lastPolledAt: null,
        rateLimitRemaining: null
      } as const
      const reason = "Catching up: 2 items at team.atlassian.net that failed before"
      yield* assertRoundTrip(Integration, {
        ...site,
        status: { type: "failing", reason, catchingUp: { items: 2 } }
      })
      yield* assertRoundTrip(Integration, { ...site, status: { type: "failing", reason } })
      yield* assertRejected(Integration, {
        ...site,
        status: { type: "failing", reason, catchingUp: { items: 0 } }
      })
    })
  )

  it.effect("shows a Jira site with neither its email nor its cloudId", () =>
    Effect.gen(function* () {
      const jira = {
        provider: "jira",
        host: "team.atlassian.net",
        login: "Ada",
        status: { type: "ok" },
        lastPolledAt: null,
        rateLimitRemaining: null
      } as const
      yield* assertRoundTrip(Integration, jira)
      // Nothing the token was given with is ever part of what is answered.
      const encoded = yield* Schema.encodeEffect(Integration)({
        ...jira,
        email: "ada@example.test",
        cloudId: "11111111-2222-4333-8444-555555555555"
      } as typeof Integration.Type)
      assert.notProperty(encoded, "email")
      assert.notProperty(encoded, "cloudId")
      const rpc = ClientCoordinatorRpcs.requests.get("SetForgeToken")
      assert.isDefined(rpc)
      yield* assertRoundTrip(
        rpc.errorSchema,
        new ForgeTokenRejected({
          provider: "jira",
          host: "team.atlassian.net",
          problem: "cloud_id_needed",
          message: "The cloudId of team.atlassian.net could not be read: give it with the token"
        })
      )
      // A Jira issue may be followed at a host only the Coordinator knows as a site.
      yield* Schema.decodeUnknownEffect(SubscriptionTargetInput)({
        type: "forge_item",
        workstreamId: "01a28d6d-51b4-7691-9683-0000000000cc",
        url: "https://jira.example.test/browse/OPS-7"
      })
    })
  )

  it.effect("reads a status a later version adds, and never a token", () =>
    Effect.gen(function* () {
      const integration = {
        provider: "github",
        host: "github.com",
        login: "ada",
        status: { type: "rate_limited", until: 5 },
        lastPolledAt: 1,
        rateLimitRemaining: 0
      } as const
      yield* assertRoundTrip(Integration, integration)
      const later = yield* Schema.decodeUnknownEffect(Integration)({
        ...integration,
        status: { type: "paused", why: "later" }
      })
      assert.strictEqual(later.status.type, "unknown")
      yield* assertRejected(Integration, { ...integration, login: "" })
      const rpc = ClientCoordinatorRpcs.requests.get("SetForgeToken")
      assert.isDefined(rpc)
      yield* assertRoundTrip(
        rpc.errorSchema,
        new ForgeTokenRejected({
          provider: "github",
          host: "github.com",
          problem: "refused",
          message: "GitHub did not accept the token"
        })
      )
    })
  )
})
