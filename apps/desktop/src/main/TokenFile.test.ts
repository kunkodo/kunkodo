import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ensureClientToken } from "@kunkodo/data-directory"
import { ConfigProvider, Effect, Layer, Redacted, References } from "effect"
import { SecureRandom } from "effect/crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { temporaryFolder } from "../test/TempFolder.ts"
import { DesktopConfig } from "./DesktopConfig.ts"
import { TokenFile } from "./TokenFile.ts"

const readingIn = (dataRoot: string) =>
  TokenFile.layer.pipe(
    Layer.provide(DesktopConfig.layer({ packaged: true, program: "main.js", bundledVersion: "1" })),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KUNKODO_DATA_DIR: dataRoot } }))
    )
  )

describe("TokenFile", () => {
  it.effect("reads the token that the Agent Manager wrote, each time anew", () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      const directory = join(folder, "agent-manager")
      const tokens = yield* TokenFile.pipe(Effect.provide(readingIn(folder)))

      assert.include((yield* Effect.flip(tokens.read)).message, "There is no client token")
      const written = yield* ensureClientToken(directory).pipe(
        Effect.provide([NodeServices.layer, SecureRandom.layerWebCrypto]),
        Effect.provideService(References.MinimumLogLevel, "None")
      )
      assert.strictEqual(Redacted.value(yield* tokens.read), Redacted.value(written))

      // Not from a file that others can read.
      chmodSync(join(directory, "client-token"), 0o644)
      assert.include(
        (yield* Effect.flip(tokens.read)).message,
        "Other users of this machine can read"
      )
    })
  )
})
