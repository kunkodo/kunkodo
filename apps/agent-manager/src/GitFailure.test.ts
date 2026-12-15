import { assert, describe, it } from "@effect/vitest"
import { Effect, References } from "effect"
import { execFileSync } from "node:child_process"
import { GitCommandFailed } from "./Git.ts"
import { explainGitError } from "./GitFailure.ts"

const explain = (stderr: string) =>
  explainGitError(
    new GitCommandFailed({ operation: "rev-parse", exitCode: 128, stderr }),
    "/repo/src"
  ).pipe(Effect.provideService(References.MinimumLogLevel, "None"))

const dubious = (folder: string) =>
  `fatal: detected dubious ownership in repository at '${folder}'\nTo add an exception, run:\n`

describe("explainGitError", () => {
  it.effect("says how to trust the folder that git names, not the one asked for", () =>
    Effect.gen(function* () {
      const message = yield* explain(dubious("/repo"))
      assert.isTrue(message.endsWith("git config --global --add safe.directory '/repo'"), message)
    })
  )

  it.effect("gives a command that a folder's name cannot add anything to", () =>
    Effect.gen(function* () {
      const folder = "/it's; echo pwned; '$(echo pwned)`echo pwned`"
      const message = yield* explain(dubious(folder))
      const argument = message.slice(message.indexOf("safe.directory ") + "safe.directory ".length)
      assert.strictEqual(
        execFileSync("/bin/sh", ["-c", `printf %s ${argument}`], { encoding: "utf8" }),
        folder
      )
    })
  )

  it.effect("gives no command when it cannot tell the folder", () =>
    Effect.gen(function* () {
      const message = yield* explain(dubious("/two\nlines"))
      assert.notInclude(message, "git config")
    })
  )
})
