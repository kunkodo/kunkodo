import { assert, describe, it } from "@effect/vitest"
import { Effect, Redacted, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  ClientCoordinatorRpcs,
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
