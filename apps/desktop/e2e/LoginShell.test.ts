// Asking a login shell for its PATH (`src/main/LoginShellPath.ts`) with real
// shells and processes: the command in each shell that is here, without its
// profile, and stand-in login shells that misbehave. Never the engineer's own
// login shell or profile.
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  loginShellPath,
  pathIn,
  printPathCommand,
  runShellWith,
  ShellProcesses,
  type Spawn
} from "../src/main/LoginShellPath.ts"

const folder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "kunkodo-login-shell-")))),
  (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true }))
)

/** A stand-in shell: `body` runs as `/bin/sh`, with the arguments it was given. */
const script = (where: string, name: string, body: string) => {
  const path = join(where, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Waits up to `seconds` for the process to end; whether it did. */
const ends = (pid: number, seconds: number) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < seconds * 10 && alive(pid); tries++)
      yield* Effect.sleep("100 millis")
    return !alive(pid)
  })

/**
 * `spawn`, and the PID of each process it started. A stand-in shell is the
 * process spawned, so its PID is known even if it is killed before it runs a
 * line, as a slow start on a busy machine can make it.
 */
const recordingSpawn = () => {
  const pids: number[] = []
  const recording: Spawn = (command, args, options) => {
    const child = spawn(command, args, options)
    if (child.pid !== undefined) pids.push(child.pid)
    return child
  }
  return { spawn: recording, pids }
}

/** What is in `file`, or nothing while it is not there. */
const contentOf = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "")

/** The PID a process wrote to `file`, once it has written it. */
const pidWrittenTo = (file: string) =>
  Effect.gen(function* () {
    while (contentOf(file) === "") yield* Effect.sleep("100 millis")
    return Number(contentOf(file))
  })

describe("asking a login shell for its PATH", () => {
  const shells: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["/bin/sh", []],
    ["/bin/bash", ["--norc", "--noprofile"]],
    ["/bin/zsh", ["-f"]],
    ["/opt/homebrew/bin/fish", ["--no-config"]],
    ["/usr/bin/fish", ["--no-config"]]
  ]
  for (const [shell, flags] of shells)
    it.live.skipIf(!existsSync(shell))(`frames the PATH in ${shell}`, () =>
      Effect.gen(function* () {
        const output = yield* Effect.tryPromise(() =>
          runShellWith(spawn, new ShellProcesses())(
            shell,
            [...flags, "-c", printPathCommand],
            { PATH: "/one:/two", HOME: "/nonexistent" },
            new AbortController().signal,
            () => {}
          )
        )
        assert.deepStrictEqual(pathIn(output), Option.some("/one:/two"))
      })
    )

  it.live("runs it as a login, interactive shell, past what its profile prints and echoes", () =>
    Effect.gen(function* () {
      const where = yield* folder
      const shell = script(
        where,
        "login-shell",
        `[ "$1 $2 $3" = "-i -l -c" ] || exit 3\necho "profile says hi"\necho "+ $4"\nPATH="/from/profile:$PATH"\nexport PATH\nexec /bin/sh -c "$4"`
      )
      const path = yield* loginShellPath(
        runShellWith(spawn, new ShellProcesses()),
        shell,
        { PATH: "/usr/bin:/bin" },
        "10 seconds"
      )
      assert.deepStrictEqual(path, Option.some("/from/profile:/usr/bin:/bin"))
    })
  )

  it.live("takes no answer from a shell that prints one, then exits non-zero", () =>
    Effect.gen(function* () {
      const where = yield* folder
      const shell = script(where, "failing", `PATH=/bad-path\nexport PATH\n/bin/sh -c "$4"\nexit 9`)
      const none = yield* loginShellPath(
        runShellWith(spawn, new ShellProcesses()),
        shell,
        { PATH: "/usr/bin:/bin" },
        "10 seconds"
      )
      assert.isTrue(Option.isNone(none))
    })
  )

  it.live("kills a shell that ignores SIGTERM and never answers", () =>
    Effect.gen(function* () {
      const where = yield* folder
      const shell = script(where, "stubborn", `trap '' TERM\nwhile :; do sleep 1; done`)
      const spawned = recordingSpawn()
      const none = yield* loginShellPath(
        runShellWith(spawned.spawn, new ShellProcesses()),
        shell,
        { PATH: "/usr/bin:/bin" },
        "500 millis"
      )
      assert.isTrue(Option.isNone(none))
      assert.strictEqual(spawned.pids.length, 1)
      assert.isTrue(yield* ends(spawned.pids[0]!, 5))
    })
  )

  it.live("answers at once, and kills a shell that goes on after its answer", () =>
    Effect.gen(function* () {
      const where = yield* folder
      const shell = script(
        where,
        "lingering",
        `/bin/sh -c "$4"\ntrap '' TERM\nwhile :; do sleep 1; done`
      )
      const spawned = recordingSpawn()
      const started = Date.now()
      const path = yield* loginShellPath(
        runShellWith(spawned.spawn, new ShellProcesses(), 500),
        shell,
        { PATH: "/usr/bin:/bin" },
        "10 seconds"
      )
      assert.deepStrictEqual(path, Option.some("/usr/bin:/bin"))
      assert.isBelow(Date.now() - started, 5000)
      assert.strictEqual(spawned.pids.length, 1)
      assert.isTrue(yield* ends(spawned.pids[0]!, 5))
    })
  )

  it.live("lets go of stdout that a helper of the profile keeps writing to", () =>
    Effect.gen(function* () {
      const where = yield* folder
      const pidFile = join(where, "helper-pid")
      // The helper ignores SIGTERM and writes for ever; once the pipe is
      // closed, its next write ends it.
      const shell = script(
        where,
        "with-helper",
        `/bin/sh -c 'echo $$ > "${pidFile}"; trap "" TERM; while :; do echo chatter; sleep 0.1; done' &\nsleep 0.3\n/bin/sh -c "$4"\nexit 0`
      )
      const started = Date.now()
      const path = yield* loginShellPath(
        runShellWith(spawn, new ShellProcesses(), 500),
        shell,
        { PATH: "/usr/bin:/bin" },
        "10 seconds"
      )
      assert.deepStrictEqual(path, Option.some("/usr/bin:/bin"))
      assert.isBelow(Date.now() - started, 5000)
      // A helper in the background: it writes its PID when it runs, which
      // may be after the shell answered.
      assert.isTrue(yield* ends(yield* pidWrittenTo(pidFile), 5))
    })
  )
})
