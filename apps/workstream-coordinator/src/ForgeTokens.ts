import { readPrivateFile, writePrivateFile } from "@kunkodo/data-directory"
import {
  ForgeHost,
  ForgeLogin,
  type IntegrationKey,
  JiraCloudId,
  JiraEmail,
  StoreError
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, type Redacted, Schema, Semaphore } from "effect"
import { join } from "node:path"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { JiraSites } from "./JiraSites.ts"

/** In the Coordinator's data directory: `<root>/workstream-coordinator/forge-tokens.json`. */
export const forgeTokensFile = "forge-tokens.json"

/** A GitHub or Gitea host's token, and the account it belongs to: its login and stable id. */
export interface ForgeHostToken {
  readonly type: "forge"
  readonly key: IntegrationKey
  readonly login: string
  readonly userId: number
  readonly token: Redacted.Redacted<string>
}

/**
 * A Jira site's token (evidence-pointers-jira 0013, 0014): the account's
 * display name and its account id, which Atlassian never gives another
 * account; the email Basic auth pairs with the token; and the site's
 * cloudId, which the gateway reads it by.
 */
export interface JiraSiteToken {
  readonly type: "jira"
  readonly key: IntegrationKey
  readonly login: string
  readonly accountId: string
  readonly email: string
  readonly cloudId: string
  readonly token: Redacted.Redacted<string>
}

/** A host's token, and the account it belongs to. */
export type StoredForgeToken = ForgeHostToken | JiraSiteToken

/** An Atlassian account id, as Jira gives it. */
export const JiraAccountId = Schema.NonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[\x21-\x7e]+$/)
)

const TokenFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    tokens: Schema.Array(
      Schema.Union([
        Schema.Struct({
          provider: Schema.Literals(["github", "gitea"]),
          host: ForgeHost,
          login: ForgeLogin,
          userId: Schema.Int,
          token: Schema.RedactedFromValue(Schema.NonEmptyString)
        }),
        Schema.Struct({
          provider: Schema.Literal("jira"),
          host: ForgeHost,
          login: ForgeLogin,
          accountId: JiraAccountId,
          email: JiraEmail,
          cloudId: JiraCloudId,
          token: Schema.RedactedFromValue(Schema.NonEmptyString)
        })
      ])
    )
  })
)

type FileEntry = (typeof TokenFile.Type)["tokens"][number]

const fromFile = (entry: FileEntry): StoredForgeToken => {
  const key = { provider: entry.provider, host: entry.host }
  if (entry.provider !== "jira") {
    const { login, userId, token } = entry
    return { type: "forge", key, login, userId, token }
  }
  const { login, accountId, email, cloudId, token } = entry
  return { type: "jira", key, login, accountId, email, cloudId, token }
}

const toFile = (stored: StoredForgeToken): FileEntry => {
  const { host } = stored.key
  if (stored.type === "jira") {
    const { login, accountId, email, cloudId, token } = stored
    return { provider: "jira", host, login, accountId, email, cloudId, token }
  }
  const { login, userId, token } = stored
  const provider = stored.key.provider === "github" ? "github" : "gitea"
  return { provider, host, login, userId, token }
}

/** The Jira sites a set of tokens adds: the hosts of its Jira tokens. */
export const jiraSitesOf = (tokens: Iterable<StoredForgeToken>) =>
  [...tokens].flatMap((stored) => (stored.type === "jira" ? [stored.key.host] : []))

const keyOf = ({ provider, host }: IntegrationKey) => `${provider} ${host}`

/**
 * The engineer's tokens for GitHub, Gitea and Jira sites, one per provider
 * and host (events-integrations 0004, evidence-pointers-jira 0014): kept in a
 * file of the Coordinator's private
 * data directory that only the engineer's user can read (mode 0600), and
 * never logged. A file that cannot be read is left alone, logged without
 * what it holds, and the Coordinator starts with no token. A change is
 * written first and seen after: `list` never shows one that is not on disk.
 * Each runs whole, once started, even if interrupted. The hosts of its Jira
 * tokens are published to `JiraSites` as each change is seen. The file is read
 * once, so only one process may change it (`SingleProcess`).
 */
export class ForgeTokens extends Context.Service<
  ForgeTokens,
  {
    readonly list: Effect.Effect<ReadonlyArray<StoredForgeToken>>
    set(token: StoredForgeToken): Effect.Effect<void, StoreError>
    remove(key: IntegrationKey): Effect.Effect<void, StoreError>
  }
>()("kunkodo/workstream-coordinator/ForgeTokens") {
  static readonly layer = Layer.effect(
    ForgeTokens,
    Effect.gen(function* () {
      const { dataDir } = yield* CoordinatorConfig
      const fs = yield* FileSystem.FileSystem
      const sites = yield* JiraSites
      const path = join(dataDir, forgeTokensFile)
      let tokens: ReadonlyMap<string, StoredForgeToken> = new Map()
      const writes = yield* Semaphore.make(1)

      const text = yield* readPrivateFile(path).pipe(
        Effect.catchTag("PrivateFileError", (error) =>
          Effect.logError(error.message).pipe(Effect.as(undefined))
        )
      )
      if (text !== undefined) {
        const read = yield* Schema.decodeEffect(TokenFile)(text).pipe(
          // The issue would quote the file: its tokens.
          Effect.catchTag("SchemaError", () =>
            Effect.logError(
              `${path} does not hold Kunkodo's forge tokens. It is replaced when a token is set.`
            ).pipe(Effect.as(undefined))
          )
        )
        tokens = new Map(
          (read?.tokens ?? []).map((entry) => {
            const stored = fromFile(entry)
            return [keyOf(stored.key), stored]
          })
        )
      }
      yield* sites.publish(jiraSitesOf(tokens.values()))

      const save = (staged: ReadonlyMap<string, StoredForgeToken>) =>
        Effect.gen(function* () {
          const encoded = yield* Schema.encodeEffect(TokenFile)({
            version: 1,
            tokens: [...staged.values()].map(toFile)
          })
          yield* writePrivateFile(dataDir, forgeTokensFile, `${encoded}\n`)
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.catchTags({
            SchemaError: () => Effect.fail(new StoreError({ message: "ForgeTokens: not encoded" })),
            PrivateFileError: (error) =>
              Effect.logError(error.message).pipe(
                Effect.andThen(
                  Effect.fail(new StoreError({ message: "ForgeTokens: the file was not written" }))
                )
              )
          })
        )

      /**
       * Stages a change, writes it, and only then publishes it: one at a
       * time, and whole once begun. Nothing changes if it is not written.
       */
      const change = (apply: (staged: Map<string, StoredForgeToken>) => void) =>
        writes
          .withPermits(1)(
            Effect.gen(function* () {
              const staged = new Map(tokens)
              apply(staged)
              yield* save(staged)
              tokens = staged
              yield* sites.publish(jiraSitesOf(staged.values()))
            })
          )
          .pipe(Effect.uninterruptible)

      return ForgeTokens.of({
        list: Effect.sync(() => [...tokens.values()]),
        set: Effect.fn("ForgeTokens.set")(function* (token: StoredForgeToken) {
          yield* change((staged) => staged.set(keyOf(token.key), token))
        }),
        remove: Effect.fn("ForgeTokens.remove")(function* (key: IntegrationKey) {
          if (!tokens.has(keyOf(key))) return
          yield* change((staged) => staged.delete(keyOf(key)))
        })
      })
    })
  )
}

export const integrationKeyString = keyOf
