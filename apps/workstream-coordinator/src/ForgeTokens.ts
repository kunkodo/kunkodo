import { readPrivateFile, writePrivateFile } from "@kunkodo/data-directory"
import {
  ForgeHost,
  ForgeLogin,
  type IntegrationKey,
  KnownForgeProvider,
  StoreError
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, type Redacted, Schema, Semaphore } from "effect"
import { join } from "node:path"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"

/** In the Coordinator's data directory: `<root>/workstream-coordinator/forge-tokens.json`. */
export const forgeTokensFile = "forge-tokens.json"

/** A host's token, and the login it belongs to. */
export interface StoredForgeToken {
  readonly key: IntegrationKey
  readonly login: string
  readonly token: Redacted.Redacted<string>
}

const TokenFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    tokens: Schema.Array(
      Schema.Struct({
        provider: KnownForgeProvider,
        host: ForgeHost,
        login: ForgeLogin,
        token: Schema.RedactedFromValue(Schema.NonEmptyString)
      })
    )
  })
)

const keyOf = ({ provider, host }: IntegrationKey) => `${provider} ${host}`

/**
 * The engineer's tokens for GitHub and Gitea, one per provider and host
 * (events-integrations 0004): kept in a file of the Coordinator's private
 * data directory that only the engineer's user can read (mode 0600), and
 * never logged. A file that cannot be read is left alone, logged without
 * what it holds, and the Coordinator starts with no token.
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
      const path = join(dataDir, forgeTokensFile)
      const tokens = new Map<string, StoredForgeToken>()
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
        for (const { provider, host, login, token } of read?.tokens ?? []) {
          tokens.set(keyOf({ provider, host }), { key: { provider, host }, login, token })
        }
      }

      const save = Effect.gen(function* () {
        const encoded = yield* Schema.encodeEffect(TokenFile)({
          version: 1,
          tokens: [...tokens.values()].map(({ key, login, token }) => ({ ...key, login, token }))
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

      /** Changes the tokens and writes them, one change at a time; undone if not written. */
      const change = (apply: () => void) =>
        writes.withPermits(1)(
          Effect.gen(function* () {
            const before = new Map(tokens)
            apply()
            yield* save.pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  tokens.clear()
                  for (const [key, value] of before) tokens.set(key, value)
                })
              )
            )
          })
        )

      return ForgeTokens.of({
        list: Effect.sync(() => [...tokens.values()]),
        set: Effect.fn("ForgeTokens.set")(function* (token: StoredForgeToken) {
          yield* change(() => tokens.set(keyOf(token.key), token))
        }),
        remove: Effect.fn("ForgeTokens.remove")(function* (key: IntegrationKey) {
          if (!tokens.has(keyOf(key))) return
          yield* change(() => tokens.delete(keyOf(key)))
        })
      })
    })
  )
}

export const integrationKeyString = keyOf
