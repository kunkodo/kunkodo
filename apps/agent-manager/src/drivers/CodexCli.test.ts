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

it.effect("finds the execpolicy rules Codex would load, in its home and above the folder", () =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "rules-"))
    try {
      const home = join(root, "home")
      const project = join(root, "project")
      const cwd = join(project, "src")
      mkdirSync(join(home, "rules"), { recursive: true })
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(home, "rules", "notes.txt"), "")
      assert.deepStrictEqual(yield* rulesFolders(home, cwd), [])
      writeFileSync(join(home, "rules", "default.rules"), "")
      mkdirSync(join(project, ".codex", "rules"), { recursive: true })
      writeFileSync(join(project, ".codex", "rules", "project.rules"), "")
      assert.deepStrictEqual(yield* rulesFolders(home, cwd), [
        join(home, "rules"),
        join(project, ".codex", "rules")
      ])
      // One that cannot be read counts.
      chmodSync(join(project, ".codex", "rules"), 0o000)
      rmSync(join(home, "rules", "default.rules"))
      assert.deepStrictEqual(yield* rulesFolders(home, cwd), [join(project, ".codex", "rules")])
      chmodSync(join(project, ".codex", "rules"), 0o755)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
)
