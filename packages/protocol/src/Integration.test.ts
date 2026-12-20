import { assert, describe, it } from "@effect/vitest"
import { Effect, Redacted, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  ClientCoordinatorRpcs,
  ForgeTokenRejected,
  Integration,
  integrationKeyOf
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
