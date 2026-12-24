import { Schema } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { ForgeAccountId, ForgeLogin } from "./Forge.ts"
import {
  githubHost,
  integrationKeyOfHost,
  isAtlassianSite,
  type JiraSites,
  maxForgeHostLength,
  recogniseForgeItem
} from "./LinkRecognition.ts"
import { Timestamp } from "./Session.ts"
import { ForgeProvider } from "./Workstream.ts"

// The Coordinator's integrations (events-integrations 0004): a read-only token
// per provider and host, which the Coordinator keeps and never returns, and
// how polling the items followed at that host goes. A Jira site's token comes
// with its account's email and the site's cloudId (evidence-pointers-jira
// 0013, 0014).

/** The providers this version reads. */
export const KnownForgeProvider = Schema.Literals(["github", "gitea", "jira"])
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
 * Kunkodo's one spelling, GitHub at github.com only, and a host under
 * atlassian.net a Jira site's only. Any other host may be a Gitea or a Jira
 * site the engineer adds.
 */
export const providerFitsHost = Schema.makeFilter(
  ({ provider, host }: { readonly provider: string; readonly host: string }) => {
    const key = integrationKeyOfHost(host)
    if (key?.host !== host)
      return `Expected a host as Kunkodo spells it${key === undefined ? "" : `: ${key.host}`}`
    if (provider === "github") return key.provider === "github" || `GitHub's host is ${githubHost}`
    if (key.provider === "github") return "github.com is GitHub's"
    return (
      provider === "jira" || !isAtlassianSite(host) || "A host under atlassian.net is a Jira site's"
    )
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
export const integrationKeyOf = (
  address: string,
  sites?: JiraSites
): IntegrationKey | undefined => {
  const found = recogniseForgeItem(address, sites)
  return found === undefined ? undefined : integrationKeyOfHost(new URL(found.url).host, sites)
}

/** The email of the Atlassian account a Jira site's token belongs to. */
export const JiraEmail = Schema.NonEmptyString.check(
  Schema.isMaxLength(254),
  Schema.isPattern(/^[^\s@]+@[^\s@]+$/)
)

/**
 * A Jira Cloud site's id, which Atlassian's gateway reads it by
 * (`https://api.atlassian.com/ex/jira/{cloudId}`): read from the site's
 * `/_edge/tenant_info`, or given by the engineer when that fails.
 */
export const JiraCloudId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,100}$/))

/**
 * How polling at the host goes. `ok`: the last round read every item, or
 * none was polled yet since the token was checked. `failing`: why not, in
 * Kunkodo's words; with `catchingUp` when nothing failed in the round but
 * `items` that failed before are left for later rounds, read a few each round
 * (evidence-pointers-jira 0013), which a client shows as polling rather than
 * as a failure. `rate_limited`: the provider asked to wait until then. Open
 * when read: an older Coordinator sends no `catchingUp`.
 */
const KnownIntegrationStatus = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ok") }),
  Schema.Struct({
    type: Schema.Literal("failing"),
    reason: Schema.String,
    catchingUp: Schema.optionalKey(
      Schema.Struct({ items: Schema.Int.check(Schema.isGreaterThan(0)) })
    )
  }),
  Schema.Struct({ type: Schema.Literal("rate_limited"), until: Timestamp })
])
export const IntegrationStatus = Schema.Union([
  KnownIntegrationStatus,
  unknownType(KnownIntegrationStatus.members.map((status) => status.fields.type.literal))
])
export type IntegrationStatus = typeof IntegrationStatus.Type

/**
 * An integration as a client sees it: never its token. `login` is the token's
 * own user, the engineer at that forge (at a Jira site, the account's display
 * name). `lastPolledAt` is when its last round of polling ended, or null
 * before the first; `rateLimitRemaining` is what the provider said is left,
 * or null when it said nothing. A Jira site's email and cloudId are kept
 * with its token, and never answered, as the token is not
 * (evidence-pointers-jira 0013).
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
 * A token as `SetForgeToken` takes it: a provider at its host and the token;
 * for a Jira site, also the account's email, which Basic auth needs, and the
 * site's cloudId when the engineer gives it (evidence-pointers-jira 0013).
 * Email and cloudId are a Jira site's only.
 */
export const ForgeTokenInput = Schema.Struct({
  ...IntegrationKey.fields,
  token: ForgeToken,
  email: Schema.optionalKey(JiraEmail),
  cloudId: Schema.optionalKey(JiraCloudId)
}).check(
  providerFitsHost,
  Schema.makeFilter(({ provider, email, cloudId }) =>
    provider === "jira"
      ? email !== undefined || { path: ["email"], issue: "A Jira site's token needs its email" }
      : (email === undefined && cloudId === undefined) ||
        "Only a Jira site's token has an email and a cloudId"
  )
)
export type ForgeTokenInput = typeof ForgeTokenInput.Type

/**
 * The provider would not take the token, or could not be asked: `refused`,
 * the token was not accepted; `unreachable`, no answer; `unexpected`, an
 * answer Kunkodo does not read; `rate_limited`, asked to wait;
 * `cloud_id_needed`, a Jira site whose cloudId could not be read, which the
 * engineer gives; `cloud_id_unverified`, a Jira site that did not confirm the
 * cloudId as its own, which a write token needs (workflows 0016);
 * `other_provider`, the host is another provider's integration already;
 * `too_many_hosts`, this machine keeps no more write tokens
 * (`maxForgeAccounts`). `message` is Kunkodo's own words, never the
 * provider's. Nothing was kept.
 */
export class ForgeTokenRejected extends Schema.TaggedError<
  ForgeTokenRejected,
  { readonly brand: unique symbol }
>()("ForgeTokenRejected", {
  provider: openEnum(KnownForgeProvider.literals),
  host: Schema.String,
  problem: openEnum([
    "refused",
    "unreachable",
    "unexpected",
    "rate_limited",
    "cloud_id_needed",
    "cloud_id_unverified",
    "other_provider",
    "too_many_hosts"
  ]),
  message: Schema.String
}) {}

const LoopbackOrigin = Schema.String.check(
  Schema.makeFilter((value: string) => {
    if (URL.canParse(value)) {
      const url = new URL(value)
      if (
        value === url.origin &&
        url.protocol === "http:" &&
        (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
      )
        return true
    }
    return "expected a loopback HTTP origin such as http://127.0.0.1:8888"
  })
)

// Every key is checked: a record of a key schema would drop a key that does
// not match, and that host's requests would go to the real forge (0016).
export const ForgeLoopbackOrigins = Schema.Record(Schema.String, LoopbackOrigin).check(
  Schema.makeFilter((origins: Readonly<Record<string, string>>) => {
    const wrong = Object.keys(origins).find((host) => integrationKeyOfHost(host)?.host !== host)
    return (
      wrong === undefined ||
      `expected a forge host as Kunkodo spells it, such as github.com or git.example:3000, not ${JSON.stringify(wrong)}`
    )
  })
)

/** A write token as the engineer sees it. Its credentials stay on the Agent Manager. */
export const ForgeWriteAccount = Schema.Struct({ ...IntegrationKey.fields, login: ForgeLogin })

/**
 * An account that one of a machine's write tokens is for, as its Agent Manager
 * reports it: what its member writes as at that host (team-coordinator 0007).
 */
export const ForgeAccount = Schema.Struct({
  ...ForgeWriteAccount.fields,
  accountId: ForgeAccountId
}).check(providerFitsHost)
export type ForgeAccount = typeof ForgeAccount.Type

/**
 * The most accounts one machine reports, and so the most hosts it keeps a write
 * token for (team-coordinator 0023).
 */
export const maxForgeAccounts = 200
