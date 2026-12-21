import { Schema } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { ForgeLogin } from "./Forge.ts"
import {
  githubHost,
  integrationKeyOfHost,
  maxForgeHostLength,
  recogniseForgeItem
} from "./LinkRecognition.ts"
import { Timestamp } from "./Session.ts"
import { ForgeProvider } from "./Workstream.ts"

// The Coordinator's integrations (events-integrations 0004): a read-only token
// per provider and host, which the Coordinator keeps and never returns, and
// how polling the items followed at that host goes.

/** The providers this version reads. */
export const KnownForgeProvider = Schema.Literals(["github", "gitea"])
export type KnownForgeProvider = typeof KnownForgeProvider.Type

/**
 * A forge's host, as `integrationKeyOfHost` spells it: lower case, with a
 * port only when it is not HTTPS's, and no final dot.
 */
export const ForgeHost = Schema.String.check(
  Schema.isMaxLength(maxForgeHostLength),
  Schema.isPattern(
    /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::[0-9]{1,5})?$/
  )
)

/**
 * The provider and host are those `integrationKeyOfHost` names: the host in
 * Kunkodo's one spelling, and GitHub at github.com only.
 */
export const providerFitsHost = Schema.makeFilter(
  ({ provider, host }: { readonly provider: string; readonly host: string }) => {
    const key = integrationKeyOfHost(host)
    if (key?.host !== host)
      return `Expected a host as Kunkodo spells it${key === undefined ? "" : `: ${key.host}`}`
    return provider === "github"
      ? key.provider === "github" || `GitHub's host is ${githubHost}`
      : key.provider !== "github" || "github.com is GitHub's"
  }
)

/** Which integration: a provider at a host. */
export const IntegrationKey = Schema.Struct({
  provider: KnownForgeProvider,
  host: ForgeHost
}).check(providerFitsHost)
export type IntegrationKey = typeof IntegrationKey.Type

/**
 * The integration that reads the item at an address: its provider and its
 * host as `integrationKeyOfHost` spells it. None when the address is not a
 * forge item's.
 */
export const integrationKeyOf = (address: string): IntegrationKey | undefined => {
  const found = recogniseForgeItem(address)
  return found === undefined ? undefined : integrationKeyOfHost(new URL(found.url).host)
}

/**
 * How polling at the host goes. `ok`: the last round read every item, or
 * none was polled yet since the token was checked. `failing`: why not, in
 * Kunkodo's words. `rate_limited`: the provider asked to wait until then.
 * Open when read.
 */
const KnownIntegrationStatus = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ok") }),
  Schema.Struct({ type: Schema.Literal("failing"), reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("rate_limited"), until: Timestamp })
])
export const IntegrationStatus = Schema.Union([
  KnownIntegrationStatus,
  unknownType(KnownIntegrationStatus.members.map((status) => status.fields.type.literal))
])
export type IntegrationStatus = typeof IntegrationStatus.Type

/**
 * An integration as a client sees it: never its token. `login` is the token's
 * own user, the engineer at that forge. `lastPolledAt` is when its last round
 * of polling ended, or null before the first; `rateLimitRemaining` is what
 * the provider said is left, or null when it said nothing.
 */
export const Integration = Schema.Struct({
  provider: ForgeProvider,
  host: ForgeHost,
  login: ForgeLogin,
  status: IntegrationStatus,
  lastPolledAt: Schema.NullOr(Timestamp),
  rateLimitRemaining: Schema.NullOr(Schema.Int)
})
export type Integration = typeof Integration.Type

/** A host whose followed or linked items are polled once it has a token. */
export const HostWithoutToken = Schema.Struct({ provider: ForgeProvider, host: ForgeHost })
export type HostWithoutToken = typeof HostWithoutToken.Type

/** A token as a client sends it once: redacted, and never sent back. */
export const ForgeToken = Schema.Redacted(
  Schema.NonEmptyString.check(Schema.isMaxLength(1000), Schema.isPattern(/^[\x21-\x7e]+$/))
)

/**
 * The provider would not take the token, or could not be asked: `refused`,
 * the token was not accepted; `unreachable`, no answer; `unexpected`, an
 * answer Kunkodo does not read; `rate_limited`, asked to wait. `message` is
 * Kunkodo's own words, never the provider's. Nothing was kept.
 */
export class ForgeTokenRejected extends Schema.TaggedError<
  ForgeTokenRejected,
  { readonly brand: unique symbol }
>()("ForgeTokenRejected", {
  provider: openEnum(KnownForgeProvider.literals),
  host: Schema.String,
  problem: openEnum(["refused", "unreachable", "unexpected", "rate_limited"]),
  message: Schema.String
}) {}
