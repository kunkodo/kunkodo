import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { atLeast, candidates } from "./AgentCli.ts"
import { codexCli, requiredVersion, rulesFolders, threadsReadable } from "./CodexCli.ts"

it("searches for codex where Claude Code's own folder is not", () => {
  const found = candidates(codexCli, "", "/first:relative", "/home/me")
  assert.strictEqual(found[0], "/first/codex")
  assert.include(found, "/opt/homebrew/bin/codex")
  assert.isFalse(found.some((path) => path.includes(".claude") || !path.startsWith("/")))
  assert.deepStrictEqual(candidates(codexCli, "/my/codex", "/first", "/home/me"), ["/my/codex"])
})

it("reads the version that Codex prints, and knows the minimum", () => {
  for (const [printed, version] of [
    ["codex-cli 0.177.4\n", "0.177.4"],
    ["WARNING: proceeding\ncodex-cli 0.178.0-alpha.1\n", "0.178.0"],
    ["codex 1.2.3", undefined]
  ] as const)
    assert.strictEqual(codexCli.version.exec(printed)?.[1], version)
  assert.isFalse(atLeast("0.177.3", requiredVersion))
  assert.isTrue(atLeast("0.177.4", requiredVersion))
  assert.isTrue(atLeast("1.0.0", requiredVersion))
})

it.effect("tells threads that are gone from ones that are out of reach", () =>
  Effect.gen(function* () {
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "kunkodo-codex-home-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true }))
    )
    const readable = threadsReadable(home)
    assert.isFalse(yield* readable)
    const day = join(home, "sessions/2026/12/14")
    mkdirSync(day, { recursive: true })
    writeFileSync(join(day, "rollout.jsonl"), "")
    assert.isTrue(yield* readable)
    // Root can read everything, whatever the mode says.
    if (process.getuid?.() === 0) return
    for (const path of [join(day, "rollout.jsonl"), day]) {
      chmodSync(path, 0)
      assert.isFalse(yield* readable)
      chmodSync(path, 0o700)
    }
  })
)

it.effect("finds which folders have execpolicy rules", () =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "rules-"))
    const some = join(root, "some")
    const none = join(root, "none")
    const unreadable = join(root, "unreadable")
    try {
      for (const folder of [some, none, unreadable]) mkdirSync(folder)
      writeFileSync(join(none, "notes.txt"), "")
      writeFileSync(join(some, "default.rules"), "")
      chmodSync(unreadable, 0o000)
      // One that is missing has none; one that cannot be read counts.
      assert.deepStrictEqual(yield* rulesFolders([some, none, join(root, "missing"), unreadable]), [
        some,
        unreadable
      ])
    } finally {
      // Readable again first, so that a failed assertion is not hidden by the clean-up.
      chmodSync(unreadable, 0o755)
      rmSync(root, { recursive: true, force: true })
    }
  })
)
