import { readPrivateFile, writePrivateFile } from "@kunkodo/data-directory"
import {
  type ForgeAccount,
  ForgeAccountId,
  ForgeLogin,
  type ForgeTokenInput,
  ForgeTokenRejected,
  ForgeWriteAccount,
  type IntegrationKey,
  JiraCloudId,
  JiraEmail,
  maxForgeAccounts,
  providerFitsHost,
  StoreError
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, Redacted, Schema, Semaphore } from "effect"
import { join } from "node:path"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ForgeWriteHttp, type ForgeWriteRefused } from "./ForgeWriteHttp.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"

export const forgeWriteTokensFile = "forge-write-tokens.json"

const StoredSecret = Schema.RedactedFromValue(
  Schema.NonEmptyString.check(Schema.isMaxLength(1000), Schema.isPattern(/^[\x21-\x7e]+$/))
)
// The account's id, which a token saved before 0.11.0 is kept without.
const accountFields = {
  ...ForgeWriteAccount.fields,
  accountId: Schema.optionalKey(ForgeAccountId)
}
const StoredToken = Schema.Union([
  Schema.Struct({
    ...accountFields,
    provider: Schema.Literals(["github", "gitea"]),
    token: StoredSecret
  }).check(providerFitsHost),
  Schema.Struct({
    ...accountFields,
    provider: Schema.Literal("jira"),
    token: StoredSecret,
    email: JiraEmail,
    cloudId: JiraCloudId
  }).check(providerFitsHost)
])

const TokenFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    tokens: Schema.Array(StoredToken)
  })
)
export type StoredWriteToken = typeof StoredToken.Type

const Account = Schema.Struct({ login: ForgeLogin, id: Schema.Int })
const JiraAccount = Schema.Struct({
  displayName: Schema.optionalKey(Schema.String),
  accountId: ForgeAccountId
})

const publicAccount = ({
  provider,
  host,
  login
}: StoredWriteToken): typeof ForgeWriteAccount.Type => ({ provider, host, login })

type WriteHttp = ForgeWriteHttp["Service"]
type Credentials = Pick<ForgeTokenInput, "host" | "token"> & { provider: "github" | "gitea" }

export const forgeWriteApi = (
  http: WriteHttp,
  { host, provider, token }: Credentials,
  meter = true
) =>
  http.connect(
    { host, provider },
    {
      base:
        provider === "github" ? http.origin(host, "api.github.com") : `${http.origin(host)}/api/v1`,
      meter,
      authorization: `${provider === "github" ? "Bearer" : "token"} ${Redacted.value(token)}`
    }
  )

export const jiraWriteApi = (
  http: WriteHttp,
  {
    host,
    token,
    email,
    cloudId
  }: Pick<Extract<StoredWriteToken, { provider: "jira" }>, "host" | "token" | "email" | "cloudId">,
  meter = true
) =>
  http.connect(
    { host, provider: "jira" },
    {
      base: `${http.origin("api.atlassian.com")}/ex/jira/${encodeURIComponent(cloudId)}`,
      meter,
      authorization: `Basic ${Buffer.from(`${email}:${Redacted.value(token)}`).toString("base64")}`
    }
  )

const jiraWriteScopes = ["read:jira-user", "read:jira-work", "write:jira-work"]

/**
 * A Jira write token with the account it is for. The gateway takes a token for
 * whatever site its cloudId names, so the cloudId is the one that the site
 * itself gives: another tenant's issues have the same keys (workflows 0016).
 */
const identifyJira = Effect.fn("ForgeWriteTokens.identifyJira")(function* (
  http: WriteHttp,
  { host, token, email, cloudId }: ForgeTokenInput,
  meter: boolean
) {
  const rejected = (problem: "refused" | "cloud_id_unverified", message: string) =>
    new ForgeTokenRejected({ provider: "jira", host, problem, message })
  if (email === undefined)
    return yield* rejected("refused", "A Jira write token needs its account's email.")
  const { cloudId: id } = yield* http
    .connect({ host, provider: "jira" }, { base: http.origin(host), meter })
    .get("/_edge/tenant_info", Schema.Struct({ cloudId: JiraCloudId }))
    .pipe(
      Effect.catchTag("ForgeWriteRefused", (error) =>
        Effect.fail(
          error.limitedUntil === undefined
            ? rejected(
                "cloud_id_unverified",
                `${host} did not say which Jira site it is, so Kunkodo cannot tell where this token would write.`
              )
            : (error as ForgeWriteRefused | ForgeTokenRejected)
        )
      )
    )
  if (cloudId !== undefined && cloudId.toLowerCase() !== id.toLowerCase())
    return yield* rejected(
      "cloud_id_unverified",
      `The cloudId given is another Jira site's, not that of ${host}.`
    )
  const credentials = { host, email, token, cloudId: id }
  const { displayName, accountId } = yield* jiraWriteApi(http, credentials, meter)
    .get("/rest/api/3/myself", JiraAccount)
    .pipe(
      Effect.catchTag("ForgeWriteRefused", (error) =>
        error.status === 401 || error.status === 403
          ? Effect.fail(
              rejected(
                "refused",
                `Jira did not accept the write token's account check. Use its account's email and a token with ${jiraWriteScopes.join(", ")}.`
              )
            )
          : Effect.fail(error as ForgeWriteRefused | ForgeTokenRejected)
      )
    )
  const name = displayName?.trim()
  return {
    provider: "jira",
    ...credentials,
    login: Schema.is(ForgeLogin)(name) ? name : accountId,
    accountId
  } satisfies StoredWriteToken
})

const make = Effect.gen(function* () {
  const { dataDir } = yield* AgentManagerConfig
  const fs = yield* FileSystem.FileSystem
  const http = yield* ForgeWriteHttp
  const signals = yield* WorkflowSignals
  const lock = yield* Semaphore.make(1)
  const text = yield* readPrivateFile(join(dataDir, forgeWriteTokensFile)).pipe(
    Effect.catchTag("PrivateFileError", () =>
      Effect.logError("Kunkodo could not read the write tokens file.").pipe(Effect.as(undefined))
    )
  )
  const initial =
    text === undefined
      ? undefined
      : yield* Schema.decodeEffect(TokenFile)(text).pipe(
          // A decoding issue can quote credentials.
          Effect.catchTag("SchemaError", () =>
            Effect.logError("The write tokens file does not hold Kunkodo's write tokens.").pipe(
              Effect.as(undefined)
            )
          )
        )
  let tokens = new Map(initial?.tokens.map((entry) => [entry.host, entry]))

  const change = Effect.fn("ForgeWriteTokens.change")(
    function* (apply: (staged: Map<string, StoredWriteToken>) => void) {
      const staged = new Map(tokens)
      apply(staged)
      const encoded = yield* Schema.encodeEffect(TokenFile)({
        version: 1,
        tokens: [...staged.values()]
      })
      yield* writePrivateFile(dataDir, forgeWriteTokensFile, `${encoded}\n`).pipe(
        Effect.provideService(FileSystem.FileSystem, fs)
      )
      tokens = staged
    },
    Effect.catchTags({
      SchemaError: () =>
        Effect.fail(new StoreError({ message: "Kunkodo could not encode the write tokens." })),
      PrivateFileError: () =>
        Effect.fail(new StoreError({ message: "Kunkodo could not save the write tokens." }))
    }),
    Effect.uninterruptible
  )

  // The Coordinator is told of whatever was kept, though the caller is gone.
  const changeAccounts = (apply: Parameters<typeof change>[0]) =>
    Effect.uninterruptible(Effect.andThen(change(apply), signals.accounts.open))

  // The engineer's own request is made whatever the host's limit, and changes
  // nothing of it. `meter` has a limit kept and waited out, as a write's is.
  const identify = Effect.fn("ForgeWriteTokens.identify")(function* (
    input: ForgeTokenInput,
    meter = false
  ) {
    const { provider, host, token } = input
    if (provider === "jira") return yield* identifyJira(http, input, meter)
    const credentials = { provider, host, token }
    const { login, id } = yield* forgeWriteApi(http, credentials, meter).get("/user", Account)
    return { ...credentials, login, accountId: String(id) } satisfies StoredWriteToken
  })

  const set = Effect.fn("ForgeWriteTokens.set")(function* (input: ForgeTokenInput) {
    const { provider, host } = input
    const token = yield* identify(input).pipe(
      Effect.catchTag("ForgeWriteRefused", ({ status, message, limitedUntil }) =>
        Effect.fail(
          new ForgeTokenRejected({
            provider,
            host,
            message,
            problem:
              limitedUntil !== undefined
                ? "rate_limited"
                : status === 401 || status === 403
                  ? "refused"
                  : status === undefined
                    ? "unreachable"
                    : "unexpected"
          })
        )
      )
    )
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const prior = tokens.get(host)
        if (prior !== undefined && prior.provider !== provider)
          return yield* new ForgeTokenRejected({
            provider,
            host,
            problem: "other_provider",
            message: `Remove the existing write token for ${host} before changing its provider.`
          })
        // Each is an account that the Coordinator is told of, in one report.
        if (prior === undefined && tokens.size >= maxForgeAccounts)
          return yield* new ForgeTokenRejected({
            provider,
            host,
            problem: "too_many_hosts",
            message: `This machine keeps write tokens for at most ${maxForgeAccounts} hosts. Remove one that is not used any more, then add ${host}.`
          })
        yield* changeAccounts((staged) => staged.set(host, token))
        return publicAccount(token)
      })
    )
  })
  const remove = Effect.fn("ForgeWriteTokens.remove")(function* ({
    provider,
    host
  }: IntegrationKey) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (tokens.get(host)?.provider !== provider) return
        yield* changeAccounts((staged) => staged.delete(host))
      })
    )
  })

  /**
   * The accounts that the tokens kept now are for, those whose ids are known. A
   * file from before there was a limit can hold more hosts than a report takes.
   * Those saved first are reported then, and the log says so.
   */
  const accounts = Effect.gen(function* () {
    if (tokens.size > maxForgeAccounts)
      yield* Effect.logWarning(
        `This machine has write tokens for ${tokens.size} hosts. The Coordinator is told of the first ${maxForgeAccounts} alone, and knows nobody by the others: remove those not used any more.`
      )
    return [...tokens.values()]
      .slice(0, maxForgeAccounts)
      .flatMap(({ provider, host, login, accountId }): ReadonlyArray<ForgeAccount> =>
        accountId === undefined ? [] : [{ provider, host, login, accountId }]
      )
  }).pipe(lock.withPermits(1), Effect.withSpan("ForgeWriteTokens.accounts"))

  /**
   * Asks the provider which account a token saved without the id is for, and
   * keeps the answer with that very token: not once it was removed or set again
   * meanwhile. In the host's turn, as a write is, so that both go by one limit.
   */
  const discoverOne = Effect.fn("ForgeWriteTokens.discoverOne")(function* (
    stored: StoredWriteToken
  ) {
    const { host } = stored
    // The turn can be long in coming, and the token removed or set again by then.
    const found = yield* http.serialized(
      host,
      Effect.suspend(() =>
        tokens.get(host) === stored ? identify(stored, true) : Effect.undefined
      )
    )
    if (found === undefined) return
    const { login, accountId } = found
    yield* lock.withPermits(1)(
      Effect.suspend(() =>
        tokens.get(host) === stored
          ? changeAccounts((staged) => staged.set(host, { ...stored, login, accountId }))
          : Effect.void
      )
    )
  })

  // Another token for the host is another object.
  const refusedTokens = new WeakSet<StoredWriteToken>()
  const giveUp = (stored: StoredWriteToken) =>
    Effect.sync(() => {
      refusedTokens.add(stored)
      return undefined
    })

  /**
   * Finds out the ids that the tokens lack. Answers with when to ask again for
   * one that could not be had now: when the provider's rate limit ends, or 0 for
   * as soon as is reasonable; none when nothing is left to ask. A token that is
   * refused is not asked about again, for as long as it is kept: it writes as no
   * one.
   */
  const discover = Effect.fn("ForgeWriteTokens.discover")(function* () {
    const lacking = [...tokens.values()].filter(
      (stored) => stored.accountId === undefined && !refusedTokens.has(stored)
    )
    const again = yield* Effect.forEach(
      lacking,
      (stored) =>
        discoverOne(stored).pipe(
          Effect.as(undefined),
          Effect.catchTags({
            ForgeTokenRejected: ({ problem }) =>
              problem === "refused" ? giveUp(stored) : Effect.succeed(0),
            ForgeWriteRefused: ({ status, limitedUntil }) =>
              limitedUntil === undefined && (status === 401 || status === 403)
                ? giveUp(stored)
                : Effect.succeed(limitedUntil ?? 0),
            StoreError: () => Effect.succeed(0)
          })
        ),
      { concurrency: 8 }
    )
    const due = again.filter((at) => at !== undefined)
    return due.length === 0 ? undefined : Math.min(...due)
  })

  return {
    set,
    remove,
    accounts,
    discover,
    list: Effect.sync(() => [...tokens.values()].map(publicAccount)),
    find: (host: string) => Effect.sync(() => tokens.get(host))
  }
})

export class ForgeWriteTokens extends Context.Service<
  ForgeWriteTokens,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/ForgeWriteTokens") {
  static readonly layer = Layer.effect(this, make)
}
