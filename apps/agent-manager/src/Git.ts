import {
  Context,
  Effect,
  Fiber,
  Layer,
  type PlatformError,
  References,
  Schema,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { launchSettings } from "./drivers/AgentEnvironment.ts"

/** There is no `git` on the Agent Manager's PATH. */
export class GitNotInstalled extends Schema.TaggedError<
  GitNotInstalled,
  { readonly brand: unique symbol }
>()("GitNotInstalled", {}) {
  override get message() {
    return "git is not installed, or is not on the Agent Manager's PATH"
  }
}

/** A git command that could not be run, or that failed. */
export class GitCommandFailed extends Schema.TaggedError<
  GitCommandFailed,
  { readonly brand: unique symbol }
>()("GitCommandFailed", {
  /** The git subcommand, such as `worktree add`. */
  operation: Schema.String,
  /** Null when git did not exit by itself: it was killed, or never ran. */
  exitCode: Schema.NullOr(Schema.Int),
  /** The end of what git, and any hook it ran, wrote to stderr. */
  stderr: Schema.String
}) {
  override get message() {
    const why =
      this.stderr !== ""
        ? this.stderr
        : this.exitCode === null
          ? "it was killed"
          : `exit code ${this.exitCode}`
    return `git ${this.operation} failed: ${why}`
  }
}

export type GitError = GitNotInstalled | GitCommandFailed

/**
 * The environment git runs with, over the Agent Manager's own. An undefined
 * variable is removed.
 */
const gitEnvironment: Record<string, string | undefined> = {
  // What only started the Agent Manager: git's hooks start programs too.
  ...Object.fromEntries(launchSettings.map((name) => [name, undefined])),
  // Variables that point git at another repository than the one asked for, or
  // change its config. Git sets them for the hooks it runs, so they are there
  // if the Agent Manager was started from one. The list is git's own
  // (`git rev-parse --local-env-vars`), plus GIT_NAMESPACE.
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_CONFIG: undefined,
  GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_DIR: undefined,
  GIT_IMPLICIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_NAMESPACE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_PREFIX: undefined,
  GIT_REPLACE_REF_BASE: undefined,
  GIT_SHALLOW_FILE: undefined,
  GIT_WORK_TREE: undefined,
  // The history as it is. Replacements and grafts only make it look otherwise,
  // and a commit that seems to be on another branch may be nowhere else.
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "",
  // Messages in English, whatever the machine's language, and still UTF-8 for
  // the hooks git runs.
  LC_ALL: "C.UTF-8",
  LANGUAGE: undefined,
  // Nobody is there to answer. A checkout can need the network (a partial
  // clone, Git LFS), and so credentials: fail instead of asking for them.
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
  GIT_EDITOR: ":",
  GIT_SEQUENCE_EDITOR: ":"
}

const globalArgs = [
  "--no-pager",
  // Reading a repository must not take locks that the user's own git, or an
  // agent's, may want at the same time.
  "--no-optional-locks",
  "-c",
  "color.ui=false",
  // Ask the disk, not a file system monitor, and don't start one.
  "-c",
  "core.fsmonitor=false",
  // Compare files with what is committed, not with the user's wish to have
  // git assume that they did not change.
  "-c",
  "core.ignoreStat=false",
  // Untracked files count. `git worktree remove` runs a `git status` of its
  // own, which follows this setting.
  "-c",
  "status.showUntrackedFiles=normal",
  // A temporary index must not leave a part of itself in the repository.
  "-c",
  "core.splitIndex=false"
]

export interface GitOptions {
  /** The git folder to use, instead of the one `directory` leads to. */
  readonly gitDir?: string | undefined
  /** The index to use, instead of the checkout's own. */
  readonly indexFile?: string | undefined
  /** Config for this command alone (`-c name=value`), over the repository's. */
  readonly config?: Readonly<Record<string, string>> | undefined
}

/** How much of the end of stderr is kept. A hook can write any amount. */
const stderrLimit = 4096

/** `["worktree", "add", "--quiet", …]` is the operation `worktree add`. */
const operationOf = (args: ReadonlyArray<string>) => {
  const end = args.findIndex((arg) => arg.startsWith("-"))
  return (end === -1 ? args : args.slice(0, end)).join(" ")
}

const notRun =
  (operation: string) =>
  ({ reason }: PlatformError.PlatformError): GitError =>
    reason._tag === "NotFound"
      ? new GitNotInstalled()
      : new GitCommandFailed({ operation, exitCode: null, stderr: reason.message })

/**
 * The installed `git`, run as a child process: an argument array and no
 * shell, never a prompt, an editor or a pager, and output that does not
 * depend on the machine's language.
 *
 * Everything that reads git's output uses its plumbing or `--porcelain`
 * formats, which the user's config does not change.
 */
export class Git extends Context.Service<
  Git,
  {
    /**
     * Runs `git <args>` in `directory`, an absolute path, and returns its
     * stdout as written. The subcommand comes first, then its flags, then
     * their values. Interrupting it stops git and everything git started.
     */
    run(
      directory: string,
      args: ReadonlyArray<string>,
      options?: GitOptions
    ): Effect.Effect<string, GitError>
    /**
     * The same, keeping at most `limit` characters of stdout, and counting the
     * rest, which is read and dropped: never more than that in memory.
     */
    runLimited(
      directory: string,
      args: ReadonlyArray<string>,
      limit: number,
      options?: GitOptions
    ): Effect.Effect<{ readonly output: string; readonly dropped: number }, GitError>
  }
>()("kunkodo/agent-manager/Git") {
  /** With more environment variables, as if the Agent Manager had them. */
  static readonly layerWith = (env: Record<string, string | undefined>) =>
    Layer.effect(
      Git,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const runLimited = Effect.fn("Git.run")(function* (
          directory: string,
          args: ReadonlyArray<string>,
          limit: number,
          options?: GitOptions
        ) {
          const operation = operationOf(args)
          yield* Effect.annotateCurrentSpan({ operation })
          return yield* Effect.gen(function* () {
            const handle = yield* spawner
              .spawn(
                // `-C` rather than the process's own cwd: a missing directory is
                // then git's error, and NotFound only ever means a missing git.
                ChildProcess.make(
                  "git",
                  [
                    ...globalArgs,
                    ...Object.entries(options?.config ?? {}).flatMap(([name, value]) => [
                      "-c",
                      `${name}=${value}`
                    ]),
                    "-C",
                    directory,
                    ...args
                  ],
                  {
                    env: {
                      ...env,
                      ...gitEnvironment,
                      GIT_DIR: options?.gitDir,
                      GIT_INDEX_FILE: options?.indexFile
                    },
                    extendEnv: true,
                    stdin: "ignore",
                    // Time for git to remove what it was halfway through making,
                    // before anything that is still there is killed.
                    forceKillAfter: "5 seconds"
                  }
                )
              )
              .pipe(
                // Node throws away the output of a process that exits before
                // anything reads it, and the spawner starts reading a few steps
                // after the process starts. If the fiber gave way in between, git
                // could succeed with no output, which `git status` uses to say
                // that there is nothing to lose.
                Effect.provideService(References.PreventSchedulerYield, true)
              )
            let stderr = ""
            const readingStderr = yield* handle.stderr.pipe(
              Stream.decodeText(),
              Stream.runForEach((text) =>
                Effect.sync(() => {
                  stderr = (stderr + text).slice(-stderrLimit)
                })
              ),
              Effect.forkScoped
            )
            let output = ""
            let dropped = 0
            yield* handle.stdout.pipe(
              Stream.decodeText(),
              Stream.runForEach((text) =>
                Effect.sync(() => {
                  const room = limit - output.length
                  if (room >= text.length) output += text
                  else {
                    output += text.slice(0, Math.max(room, 0))
                    dropped += text.length - Math.max(room, 0)
                  }
                })
              )
            )
            const status = yield* handle.exitStatus
            if (status._tag === "Exited" && status.code === 0) return { output, dropped }
            // A process that a hook left running can hold stderr open after git
            // has exited, so don't wait for its end for long.
            yield* Fiber.join(readingStderr).pipe(Effect.timeoutOption("1 second"))
            return yield* new GitCommandFailed({
              operation,
              exitCode: status._tag === "Exited" ? status.code : null,
              stderr: stderr.trim()
            })
          }).pipe(
            Effect.scoped,
            Effect.catchTag("PlatformError", (e) => Effect.fail(notRun(operation)(e)))
          )
        })

        const run = (directory: string, args: ReadonlyArray<string>, options?: GitOptions) =>
          runLimited(directory, args, Number.POSITIVE_INFINITY, options).pipe(
            Effect.map(({ output }) => output)
          )

        return Git.of({ run, runLimited })
      })
    )

  static readonly layer = Git.layerWith({})
}
