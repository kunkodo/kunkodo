import { readPrivateFile, writePrivateFile } from "@kunkodo/data-directory"
import {
  ForgeLogin,
  type ForgeTokenInput,
  ForgeTokenRejected,
  ForgeWriteAccount,
  type IntegrationKey,
  JiraCloudId,
  JiraEmail,
  providerFitsHost,
  StoreError
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, Redacted, Schema, Semaphore } from "effect"
import { join } from "node:path"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ForgeWriteHttp, type ForgeWriteRefused } from "./ForgeWriteHttp.ts"

export const forgeWriteTokensFile = "forge-write-tokens.json"

const StoredSecret = Schema.RedactedFromValue(
  Schema.NonEmptyString.check(Schema.isMaxLength(1000), Schema.isPattern(/^[\x21-\x7e]+$/))
)
const StoredToken = Schema.Union([
  Schema.Struct({
    ...ForgeWriteAccount.fields,
    provider: Schema.Literals(["github", "gitea"]),
    token: StoredSecret
  }).check(providerFitsHost),
  Schema.Struct({
    ...ForgeWriteAccount.fields,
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

const Account = Schema.Struct({ login: ForgeLogin })
const JiraAccount = Schema.Struct({
  displayName: Schema.optionalKey(Schema.String),
  accountId: ForgeLogin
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
  { host, token, email, cloudId }: ForgeTokenInput
) {
  const rejected = (problem: "refused" | "cloud_id_unverified", message: string) =>
    new ForgeTokenRejected({ provider: "jira", host, problem, message })
  if (email === undefined)
    return yield* rejected("refused", "A Jira write token needs its account's email.")
  const { cloudId: id } = yield* http
    .connect({ host, provider: "jira" }, { base: http.origin(host), meter: false })
    .get("/_edge/tenant_info", Schema.Struct({ cloudId: JiraCloudId }))
    .pipe(
      Effect.catchTag("ForgeWriteRefused", () =>
        Effect.fail(
          rejected(
            "cloud_id_unverified",
            `${host} did not say which Jira site it is, so Kunkodo cannot tell where this token would write.`
          )
        )
      )
    )
  if (cloudId !== undefined && cloudId.toLowerCase() !== id.toLowerCase())
    return yield* rejected(
      "cloud_id_unverified",
      `The cloudId given is another Jira site's, not that of ${host}.`
    )
  const credentials = { host, email, token, cloudId: id }
  const { displayName, accountId } = yield* jiraWriteApi(http, credentials, false)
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
    login: Schema.is(ForgeLogin)(name) ? name : accountId
  } satisfies StoredWriteToken
})

const make = Effect.gen(function* () {
  const { dataDir } = yield* AgentManagerConfig
  const fs = yield* FileSystem.FileSystem
  const http = yield* ForgeWriteHttp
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

  const identify = Effect.fn("ForgeWriteTokens.identify")(function* (input: ForgeTokenInput) {
    const { provider, host, token } = input
    if (provider === "jira") return yield* identifyJira(http, input)
    const credentials = { provider, host, token }
    const { login } = yield* forgeWriteApi(http, credentials, false).get("/user", Account)
    return { ...credentials, login } satisfies StoredWriteToken
  })

  const set = Effect.fn("ForgeWriteTokens.set")(function* (input: ForgeTokenInput) {
    const { provider, host } = input
    const token = yield* identify(input).pipe(
      Effect.catchTag("ForgeWriteRefused", ({ status, message }) =>
        Effect.fail(
          new ForgeTokenRejected({
            provider,
            host,
            message,
            problem:
              status === 401 || status === 403
                ? "refused"
                : status === 429
                  ? "rate_limited"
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
        yield* change((staged) => staged.set(host, token))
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
        if (tokens.get(host)?.provider === provider) yield* change((staged) => staged.delete(host))
      })
    )
  })

  return {
    set,
    remove,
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
