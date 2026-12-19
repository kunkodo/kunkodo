import { NodeFileSystem } from "@effect/platform-node"
import {
  type ClientTokenError,
  type DataDirectoryNotOurs,
  readClientToken
} from "@kunkodo/data-directory"
import { Context, Effect, FileSystem, Layer, type Redacted } from "effect"
import { DesktopConfig } from "./DesktopConfig.ts"

/**
 * The client token in the Agent Manager's data directory, read as any client
 * reads it (`readClientToken`): never through a link, never from a file that
 * others can read. It is read again each time, since it changes when the
 * Agent Manager starts with a missing or exposed one.
 */
export class TokenFile extends Context.Service<
  TokenFile,
  {
    readonly read: Effect.Effect<Redacted.Redacted<string>, ClientTokenError | DataDirectoryNotOurs>
  }
>()("kunkodo/desktop/TokenFile") {
  static readonly layerNoDeps = Layer.effect(
    TokenFile,
    Effect.gen(function* () {
      const { agentManagerDir } = yield* DesktopConfig
      const fs = yield* FileSystem.FileSystem
      return TokenFile.of({
        read: readClientToken(agentManagerDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs)
        )
      })
    })
  )

  static readonly layer = TokenFile.layerNoDeps.pipe(Layer.provide(NodeFileSystem.layer))
}
