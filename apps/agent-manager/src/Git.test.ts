import { assert, layer } from "@effect/vitest"
import { Effect, Fiber, FileSystem, Path } from "effect"
import { Git, GitCommandFailed, GitNotInstalled } from "./Git.ts"
import { seedRepository, tempFolder, testGit, waitForFile } from "./test/TestGit.ts"
import { interleaved } from "./test/TestStores.ts"

/** Runs a shell script as a child of git, through an alias, as a hook would be. */
const runScript = (git: Git["Service"], directory: string, script: string) =>
  git.run(directory, ["-c", `alias.script=!${script}`, "script"])

const hostile = {
  LANG: "de_DE.UTF-8",
  LANGUAGE: "de",
  LC_ALL: "de_DE.UTF-8",
  GIT_DIR: "/nowhere",
  GIT_WORK_TREE: "/nowhere",
  GIT_INDEX_FILE: "/nowhere/index",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.bare",
  GIT_CONFIG_VALUE_0: "true",
  GIT_EDITOR: "vi",
  GIT_PAGER: "less",
  GIT_TERMINAL_PROMPT: "1",
  ELECTRON_RUN_AS_NODE: "1",
  KUNKODO_DATA_DIR: "/data",
  KUNKODO_AGENT_MANAGER_PORT: "7420",
  KUNKODO_COORDINATOR_PORT: "7430",
  KUNKODO_FORGE_LOOPBACK_ORIGINS: '{"github.com":"http://127.0.0.1:8888"}',
  KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
}

layer(testGit())("Git", (it) => {
  it.effect("passes each argument as it is, without a shell", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const repository = yield* seedRepository
      const args = ["a  b", "$(touch pwned)", "; exit 3", "'\"*"]
      const output = yield* git.run(repository, ["rev-parse", "--sq-quote", ...args])
      assert.strictEqual(output, ` 'a  b' '$(touch pwned)' '; exit 3' ''\\''"*'\n`)
    })
  )

  it.effect("says which command failed, how, and what git said", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const folder = yield* tempFolder
      const error = yield* git.run(folder, ["worktree", "list", "--porcelain"]).pipe(Effect.flip)
      assert.instanceOf(error, GitCommandFailed)
      assert.strictEqual(error.operation, "worktree list")
      assert.strictEqual(error.exitCode, 128)
      assert.match(error.message, /^git worktree list failed: fatal: not a git repository/)
    })
  )

  it.effect("says so when git failed without a message", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const repository = yield* seedRepository
      const error = yield* git
        .run(repository, ["rev-parse", "--verify", "--quiet", "nothing"])
        .pipe(Effect.flip)
      assert.strictEqual(error.message, "git rev-parse failed: exit code 1")
    })
  )

  it.effect("returns the output of every one of many commands at once", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const folder = yield* tempFolder
      const outputs = yield* interleaved(
        Array.from({ length: 40 }, () => git.run(folder, ["version"]))
      )
      for (const output of outputs) assert.match(output, /^git version /)
    })
  )

  it.effect("reads all of stdout while a lot is written to stderr, and keeps its end", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const folder = yield* tempFolder
      const fill =
        "i=0; while [ $i -lt 20000 ]; do echo line $i; echo line $i >&2; i=$((i+1)); done"
      const output = yield* runScript(git, folder, fill)
      assert.strictEqual(output.split("\n").length, 20_001)
      const error = yield* runScript(git, folder, `${fill}; exit 3`).pipe(Effect.flip)
      assert.instanceOf(error, GitCommandFailed)
      assert.strictEqual(error.exitCode, 3)
      assert.isAtMost(error.stderr.length, 4096)
      assert.match(error.stderr, /line 19999$/)
    })
  )
})

layer(testGit(hostile))("Git, with variables for git in its own environment", (it) => {
  it.effect("uses the repository it was asked for, and English", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const repository = yield* seedRepository
      const top = yield* git.run(repository, ["rev-parse", "--show-toplevel"])
      assert.strictEqual(top, `${repository}\n`)
      const error = yield* git.run(yield* tempFolder, ["status"]).pipe(Effect.flip)
      assert.match(error.message, /not a git repository/)
    })
  )

  it.effect("never opens an editor or a pager, or asks for credentials", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const folder = yield* tempFolder
      assert.strictEqual(yield* git.run(folder, ["var", "GIT_EDITOR"]), ":\n")
      assert.strictEqual(yield* git.run(folder, ["var", "GIT_PAGER"]), "cat\n")
      const output = yield* runScript(
        git,
        folder,
        'echo "$GIT_TERMINAL_PROMPT|$GIT_ASKPASS|$SSH_ASKPASS_REQUIRE"; cat'
      )
      assert.strictEqual(output, "0||never\n")
    })
  )

  it.effect("passes on none of what only started the Agent Manager, to git or its hooks", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const output = yield* runScript(
        git,
        yield* tempFolder,
        'echo "$ELECTRON_RUN_AS_NODE|$KUNKODO_DATA_DIR|$KUNKODO_AGENT_MANAGER_PORT|$KUNKODO_COORDINATOR_PORT|$KUNKODO_FORGE_LOOPBACK_ORIGINS|$KUNKODO_FORGE_POLL_INTERVAL"; cat'
      )
      assert.strictEqual(output, "|||||\n")
    })
  )
})

layer(testGit({ PATH: "/nowhere" }))("Git, when it is not installed", (it) => {
  it.effect("says so", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const error = yield* git.run("/", ["version"]).pipe(Effect.flip)
      assert.instanceOf(error, GitNotInstalled)
      assert.match(error.message, /not installed/)
    })
  )
})

layer(testGit(), { excludeTestServices: true })("Git, in real time", (it) => {
  it.effect("stops git and what git started when it is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const path = yield* Path.Path
      const folder = yield* tempFolder
      const pidFile = path.join(folder, "pid")
      const running = yield* runScript(
        git,
        folder,
        "echo $$ > pid.tmp; mv pid.tmp pid; exec sleep 60"
      ).pipe(Effect.forkChild)
      yield* waitForFile(pidFile)
      const pid = Number(yield* fs.readFileString(pidFile))
      assert.strictEqual(process.kill(pid, 0), true)
      yield* Fiber.interrupt(running)
      assert.throws(() => process.kill(pid, 0), /ESRCH/)
    })
  )
})
