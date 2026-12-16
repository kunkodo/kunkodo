import { assert, it } from "@effect/vitest"
import { ConfigProvider, Effect } from "effect"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { candidates } from "./AgentCli.ts"
import { claudeCli, status, supported, findTranscripts } from "./ClaudeCli.ts"

it("honours the explicit path, prefers PATH, and handles a minimal desktop PATH", () => {
  assert.deepStrictEqual(candidates(claudeCli, "/bin/custom", "/first", "/home/me"), [
    "/bin/custom"
  ])
  const minimal = candidates(claudeCli, "", "/first:.:/usr/bin::/first", "/home/me")
  assert.deepStrictEqual(minimal.slice(0, 3), [
    "/first/claude",
    "/usr/bin/claude",
    "/home/me/.local/bin/claude"
  ])
  assert.include(minimal, "/opt/homebrew/bin/claude")
  assert.include(minimal, "/usr/local/bin/claude")
  assert.notInclude(minimal, "claude")
})

it("compares numeric version components at the pinned SDK minimum", () => {
  for (const version of ["1.99.999", "2.0.999", "2.1.99", "2.1.325"])
    assert.isFalse(supported(version))
  for (const version of ["2.1.326", "2.1.1000", "2.2.0", "3.0.0"]) assert.isTrue(supported(version))
})

// Shell scripts in place of the CLI. The last folder always has one that works,
// so that the search never reaches a real installation.
const found = Effect.fn("found")(function* (...scripts: string[]) {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "kunkodo-cli-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true }))
  )
  const folders = scripts.map((script, index) => {
    const folder = join(root, String(index))
    mkdirSync(folder)
    writeFileSync(join(folder, "claude"), "#!/bin/sh\n" + script)
    chmodSync(join(folder, "claude"), 0o755)
    return folder
  })
  const env = { PATH: folders.join(":") }
  const result = yield* status.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
  )
  return { result, folders }
})
const cli = (version: string, answer: string, code = 0) =>
  `if [ "$1" = --version ]; then echo "${version} (Claude Code)"; else echo '${answer}'; exit ${code}; fi`

it.effect("reports the plan and nothing else about the account", () =>
  Effect.gen(function* () {
    const account = { email: "me@example.com", orgId: "org", subscriptionType: "max" }
    const { result, folders } = yield* found(
      // A version manager's shim for a tool it has no version of.
      "echo 'no version is set' >&2; exit 1",
      cli("2.1.400", JSON.stringify({ loggedIn: true, ...account }))
    )
    assert.deepStrictEqual(result, {
      found: true,
      path: join(folders[1] ?? "", "claude"),
      version: "2.1.400",
      requiredVersion: "2.1.326",
      loggedIn: true,
      plan: "max"
    })
  })
)

it.effect("tells logged out from failed, and does not ask an old version", () =>
  Effect.gen(function* () {
    const out = yield* found(cli("2.1.400", JSON.stringify({ loggedIn: false }), 1))
    assert.isFalse(out.result.loggedIn)
    const error = yield* Effect.flip(found(cli("2.1.400", "unexpected me@example.com", 1)))
    assert.strictEqual(error.message, "Could not determine Claude Code login status.")
    const old = yield* found(cli("2.1.1", JSON.stringify({ loggedIn: true })))
    assert.include(old.result, { found: true, version: "2.1.1", loggedIn: false })
  })
)

it.effect("counts a conversation's transcripts, or says that it cannot", () =>
  Effect.gen(function* () {
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "kunkodo-home-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true }))
    )
    const cwd = join(home, "checkout")
    const transcripts = findTranscripts("id", cwd, home)
    // Without the folder, nobody can say where a relative path leads.
    assert.isUndefined(yield* transcripts)
    mkdirSync(cwd)
    assert.isUndefined(yield* transcripts)
    const project = join(home, "projects/repo")
    // What the conversation's subagents keep is no transcript of it.
    mkdirSync(join(project, "id"), { recursive: true })
    writeFileSync(join(project, "another.jsonl"), "")
    assert.strictEqual(yield* transcripts, 0)
    const transcript = join(project, "id.jsonl")
    writeFileSync(transcript, "")
    assert.strictEqual(yield* transcripts, 1)
    const copy = join(home, "projects/copy")
    mkdirSync(copy)
    writeFileSync(join(copy, "id.jsonl"), "")
    assert.strictEqual(yield* transcripts, 2)
    // Relative to the session's folder, also when that is a link.
    symlinkSync(cwd, join(home, "projects/link"))
    assert.strictEqual(yield* findTranscripts("id", cwd, ".."), 2)
    assert.strictEqual(yield* findTranscripts("id", join(home, "projects/link"), ".."), 2)
    assert.isUndefined(yield* findTranscripts("id", cwd, "elsewhere"))
    rmSync(join(home, "projects/link"))
    // Root can read everything, whatever the mode says.
    if (process.getuid?.() === 0) return
    for (const path of [transcript, project]) {
      chmodSync(path, 0)
      assert.isUndefined(yield* transcripts)
      chmodSync(path, 0o700)
    }
  })
)
