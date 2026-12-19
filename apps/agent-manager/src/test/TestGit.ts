// Test support for git: the real `git`, on repositories in temporary
// directories, without the user's or the machine's git config. Only the tests
// import this.
import { NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Layer, Path } from "effect"
import { AgentManagerConfig } from "../AgentManagerConfig.ts"
import { Git } from "../Git.ts"
import { Repositories } from "../Repositories.ts"
import { Worktrees } from "../Worktrees.ts"

/**
 * No config files but the repository's own, so no commit signing, no global
 * hooks and no aliases, and a fixed author.
 */
export const isolatedGit = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com"
}

/** A data directory called `name`, in a temporary folder. */
const configWith = (name: string) =>
  Layer.effect(
    AgentManagerConfig,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmp = yield* fs.makeTempDirectoryScoped()
      return AgentManagerConfig.of({
        port: 0,
        allowedOrigins: [],
        dataDir: path.join(tmp, name)
      })
    })
  )

/** A data directory with a space in its path, as it has on macOS. */
export const TestConfig = configWith("app data")

/**
 * What else happens while a service is at work: `run` is run once, right
 * before or after the next git command that starts with `command`.
 */
export const interference: {
  next:
    | {
        readonly when: "before" | "after"
        readonly command: string
        readonly run: Effect.Effect<unknown, unknown>
      }
    | undefined
} = { next: undefined }

/** The real git, with `interference`. */
const InterruptedGit = (env: Record<string, string>) =>
  Layer.effect(
    Git,
    Effect.gen(function* () {
      const git = yield* Git
      return Git.of({
        runLimited: git.runLimited,
        run: (directory, args, options) =>
          Effect.suspend(() => {
            const command = git.run(directory, args, options)
            const { next } = interference
            if (next === undefined || !args.join(" ").startsWith(next.command)) return command
            interference.next = undefined
            const run = Effect.orDie(next.run)
            return next.when === "before"
              ? Effect.andThen(run, command)
              : Effect.tap(command, () => run)
          })
      })
    })
  ).pipe(Layer.provide(Git.layerWith({ ...isolatedGit, ...env })))

/** The git services, with more environment variables if a test needs them. */
export const testGit = (env: Record<string, string> = {}, Config: typeof TestConfig = TestConfig) =>
  Worktrees.layerNoDeps.pipe(
    Layer.provideMerge(Repositories.layerNoDeps),
    Layer.provideMerge(InterruptedGit(env)),
    Layer.provideMerge(Config),
    Layer.provideMerge(NodeServices.layer)
  )

/** The same, with a data directory whose name has a line break in it. */
export const testGitWithLineBreak = testGit({}, configWith("app\ndata"))

/** A temporary folder's real path, removed when the test ends. */
export const tempFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
})

/** Writes a file, with any folders it needs, and commits everything. */
export const commitFile = Effect.fn("commitFile")(function* (
  repository: string,
  name: string,
  content: string = name
) {
  const git = yield* Git
  yield* writeFile(repository, name, content)
  yield* git.run(repository, ["add", "--all"])
  yield* git.run(repository, ["commit", "--quiet", "--message", `Add ${name}`])
  return (yield* git.run(repository, ["rev-parse", "HEAD"])).trim()
})

export const writeFile = Effect.fn("writeFile")(function* (
  folder: string,
  name: string,
  content: string = name
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(folder, name)
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFileString(file, content)
  return file
})

/** An empty repository on `main`, in a folder with a space in its name. */
export const emptyRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const git = yield* Git
  const path = yield* Path.Path
  const repository = path.join(yield* tempFolder, "my project")
  yield* fs.makeDirectory(repository)
  yield* git.run(repository, ["init", "--quiet", "--template=", "--initial-branch=main"])
  return repository
})

/** The same, with one commit. */
export const seedRepository = Effect.gen(function* () {
  const repository = yield* emptyRepository
  yield* commitFile(repository, "README.md")
  return repository
})

/** Installs a `post-checkout` hook: the body of a shell script. */
export const installHook = Effect.fn("installHook")(function* (repository: string, body: string) {
  const fs = yield* FileSystem.FileSystem
  const hook = yield* writeFile(repository, ".git/hooks/post-checkout", `#!/bin/sh\n${body}\n`)
  yield* fs.chmod(hook, 0o755)
})

/**
 * Waits, in real time, for a file that another process writes. A script that
 * is then interrupted should `exec` what it does next: a process that a shell
 * starts at the moment of the interruption can miss the signal, and is only
 * killed five seconds later.
 */
export const waitForFile = Effect.fn("waitForFile")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  while (!(yield* fs.exists(file))) yield* Effect.sleep("10 millis")
})
