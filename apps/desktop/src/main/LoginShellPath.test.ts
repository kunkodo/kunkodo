import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, vi } from "vitest"
import {
  agentManagerPath,
  commonFolders,
  loginShellOf,
  loginShellPath,
  mergePath,
  pathIn,
  type PathSources,
  printPathCommand,
  type RunShell,
  runShellWith,
  ShellProcesses,
  shellEnvironment
} from "./LoginShellPath.ts"

const marked = (path: string) => `\u0001KUNKODO_PATH\u0002${path}\u0003KUNKODO_PATH\u0004`

/** A shell that answers at once, and what it was asked. */
const answering = (output: string) => {
  const calls: Array<{ shell: string; args: ReadonlyArray<string>; env: Record<string, string> }> =
    []
  const run: RunShell = (shell, args, env) => {
    calls.push({ shell, args, env })
    return Promise.resolve(output)
  }
  return { run, calls }
}

/** A shell that never answers, and whether it was told to stop. */
const hanging = () => {
  const state = { aborted: false }
  const run: RunShell = (_shell, _args, _env, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        state.aborted = true
        reject(signal.reason)
      })
    })
  return { run, state }
}

/** A shell process that the test drives, and what was done to it. */
const fakeShell = () => {
  const stdout = new PassThrough()
  const killed: Array<NodeJS.Signals | number | undefined> = []
  const child = Object.assign(new EventEmitter(), {
    stdout,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: NodeJS.Signals | number) {
      killed.push(signal)
      child.signalCode = "SIGKILL"
      child.emit("exit", null, "SIGKILL")
      return true
    }
  })
  const exit = (code: number) => {
    child.exitCode = code
    child.emit("exit", code, null)
  }
  const processes = new ShellProcesses()
  const run = runShellWith(() => child as unknown as ChildProcess, processes, 1000)
  return { child, stdout, killed, exit, run, processes }
}

const sources = (run: RunShell): PathSources => ({
  run,
  environment: { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin", ELECTRON_RUN_AS_NODE: "1" },
  accountShell: "/bin/bash",
  home: "/Users/e",
  platform: "darwin",
  timeout: "5 seconds"
})

describe("LoginShellPath", () => {
  it("finds the PATH in the first framed answer, whatever the profile printed", () => {
    assert.deepStrictEqual(
      pathIn(`Welcome!\n${marked("/opt/homebrew/bin:/usr/bin")}\nbye`),
      Option.some("/opt/homebrew/bin:/usr/bin")
    )
    // A profile that echoes commands prints the command's text first, which
    // holds no frame: only what printf made counts.
    assert.deepStrictEqual(
      pathIn(`+ ${printPathCommand}\n${marked("/a:/b")}${marked("/later")}`),
      Option.some("/a:/b")
    )
    assert.notInclude(printPathCommand, "\u0001")
    // Echoed by an `echo` that turns escapes into the frame: `%s` is no PATH.
    assert.deepStrictEqual(pathIn(`${marked("%s")}\n${marked("/a:/b")}`), Option.some("/a:/b"))
    assert.isTrue(Option.isNone(pathIn(`+ ${printPathCommand}\n`)))
    assert.isTrue(Option.isNone(pathIn("/usr/bin:/bin")))
    assert.isTrue(Option.isNone(pathIn("\u0001KUNKODO_PATH\u0002/a:/b")))
    assert.isTrue(Option.isNone(pathIn(marked(""))))
    // Control characters, NUL among them, make the whole answer worthless.
    assert.isTrue(Option.isNone(pathIn(marked("/a\n/b"))))
    assert.isTrue(Option.isNone(pathIn(marked("/a\u0000:/b"))))
    // Relative folders would resolve against wherever a command runs.
    assert.deepStrictEqual(pathIn(marked(".:/a:bin::/b")), Option.some("/a:/b"))
    assert.isTrue(Option.isNone(pathIn(marked(".:bin"))))
  })

  it("takes $SHELL, else the account's shell, and only an absolute path", () => {
    assert.strictEqual(loginShellOf({ SHELL: "/bin/zsh" }, "/bin/bash"), "/bin/zsh")
    assert.strictEqual(loginShellOf({ SHELL: "zsh" }, "/bin/bash"), "/bin/bash")
    assert.strictEqual(loginShellOf({ SHELL: "" }, "/bin/bash"), "/bin/bash")
    assert.strictEqual(loginShellOf({}, undefined), undefined)
    assert.strictEqual(loginShellOf({}, "bash"), undefined)
  })

  it("runs the shell without Electron's settings, and marked as resolving", () => {
    assert.deepStrictEqual(
      shellEnvironment({ HOME: "/h", ELECTRON_RUN_AS_NODE: "1", GONE: undefined }),
      { HOME: "/h", KUNKODO_RESOLVING_ENVIRONMENT: "1" }
    )
  })

  it("puts the login shell's folders first, then the app's, then the common ones, each once", () => {
    assert.strictEqual(
      mergePath("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin::/x", ["/usr/local/bin", "/bin"]),
      "/opt/homebrew/bin:/usr/bin:/bin:/x:/usr/local/bin"
    )
    assert.strictEqual(mergePath(undefined, undefined, ["/usr/bin"]), "/usr/bin")
    // Relative folders, from wherever they come, are dropped.
    assert.strictEqual(mergePath("/one", ".:bin:/two", ["/usr/bin"]), "/one:/two:/usr/bin")
    assert.strictEqual(mergePath("rel:/a", undefined, ["~/x", "/b"]), "/a:/b")
  })

  it("knows where Homebrew and the CLIs' own installers put them", () => {
    const mac = commonFolders("/Users/e", "darwin")
    assert.includeMembers([...mac], ["/opt/homebrew/bin", "/usr/local/bin", "/Users/e/.local/bin"])
    const linux = commonFolders("/home/e", "linux")
    assert.includeMembers([...linux], ["/usr/local/bin", "/home/e/.local/bin", "/usr/bin"])
    assert.notInclude([...linux], "/opt/homebrew/bin")
  })

  it.effect("asks the shell as a login, interactive one, with the fixed command only", () =>
    Effect.gen(function* () {
      const { run, calls } = answering(`noise ${marked("/opt/homebrew/bin:/usr/bin")}`)
      const path = yield* loginShellPath(run, "/bin/zsh", { HOME: "/h" }, "5 seconds")
      assert.deepStrictEqual(path, Option.some("/opt/homebrew/bin:/usr/bin"))
      assert.deepStrictEqual(calls, [
        { shell: "/bin/zsh", args: ["-i", "-l", "-c", printPathCommand], env: { HOME: "/h" } }
      ])
    })
  )

  it.effect("stops a shell that does not answer in time, and gives no PATH", () =>
    Effect.gen(function* () {
      const { run, state } = hanging()
      const fiber = yield* Effect.forkChild(loginShellPath(run, "/bin/zsh", {}, "5 seconds"), {
        startImmediately: true
      })
      yield* TestClock.adjust("5 seconds")
      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)))
      assert.isTrue(state.aborted)
    })
  )

  it.effect("gives a shell that framed its PATH in time its grace to exit, past the deadline", () =>
    Effect.gen(function* () {
      const { stdout, exit, killed, run } = fakeShell()
      let aborted = false
      const fiber = yield* Effect.forkChild(
        loginShellPath(
          (shell, args, env, signal, framed) => {
            signal.addEventListener("abort", () => (aborted = true))
            return run(shell, args, env, signal, framed)
          },
          "/bin/zsh",
          {},
          "5 seconds"
        ),
        { startImmediately: true }
      )
      yield* TestClock.adjust("4400 millis")
      stdout.write(marked("/opt/homebrew/bin:/usr/bin"))
      // Past the deadline, and within the grace: the shell lingers.
      yield* TestClock.adjust("1 second")
      assert.isFalse(aborted)
      assert.deepStrictEqual(killed, [])
      exit(0)
      assert.deepStrictEqual(yield* Fiber.join(fiber), Option.some("/opt/homebrew/bin:/usr/bin"))
    })
  )

  it.effect("fails with the shell's name when it cannot run", () =>
    Effect.gen(function* () {
      const error = yield* loginShellPath(
        () => Promise.reject(new Error("ENOENT")),
        "/bin/nosh",
        {},
        "5 seconds"
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "LoginShellFailed")
      assert.strictEqual(error.shell, "/bin/nosh")
    })
  )

  it.effect(
    "gives the Agent Manager the login shell's PATH, then the app's and the common folders",
    () =>
      Effect.gen(function* () {
        const { run, calls } = answering(marked("/opt/homebrew/bin:/Users/e/.local/bin:/usr/bin"))
        const path = yield* agentManagerPath(sources(run))
        assert.strictEqual(
          path,
          "/opt/homebrew/bin:/Users/e/.local/bin:/usr/bin:/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/sbin:/sbin"
        )
        assert.strictEqual(calls[0]?.shell, "/bin/zsh")
        assert.isUndefined(calls[0]?.env["ELECTRON_RUN_AS_NODE"])
        assert.strictEqual(calls[0]?.env["KUNKODO_RESOLVING_ENVIRONMENT"], "1")
      })
  )

  it.effect("falls back to the app's PATH and the common folders when the shell fails", () =>
    Effect.gen(function* () {
      const path = yield* agentManagerPath(sources(() => Promise.reject(new Error("exit 1"))))
      assert.strictEqual(
        path,
        "/usr/bin:/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/Users/e/.local/bin:/usr/sbin:/sbin"
      )
    })
  )

  it.effect("falls back when the shell hangs", () =>
    Effect.gen(function* () {
      const { run, state } = hanging()
      const fiber = yield* Effect.forkChild(agentManagerPath(sources(run)), {
        startImmediately: true
      })
      yield* TestClock.adjust("5 seconds")
      const path = yield* Fiber.join(fiber)
      assert.isTrue(path.startsWith("/usr/bin:/bin:/opt/homebrew/bin"))
      assert.isTrue(state.aborted)
    })
  )

  it.effect("falls back without asking when there is no shell", () =>
    Effect.gen(function* () {
      const { run, calls } = answering(marked("/never"))
      const path = yield* agentManagerPath({
        ...sources(run),
        environment: { PATH: "/usr/bin" },
        accountShell: undefined
      })
      assert.strictEqual(calls.length, 0)
      assert.isTrue(path.startsWith("/usr/bin:/opt/homebrew/bin"))
    })
  )

  describe("runShellWith", () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("stops reading at the frame, and answers by killing a shell that goes on", async () => {
      const { stdout, killed, run } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.write(`noise ${marked("/a:/b")}`)
      assert.isTrue(stdout.destroyed)
      assert.strictEqual(stdout.listenerCount("data"), 0)
      await vi.advanceTimersByTimeAsync(999)
      assert.deepStrictEqual(killed, [])
      await vi.advanceTimersByTimeAsync(1)
      assert.deepStrictEqual(killed, ["SIGKILL"])
      assert.deepStrictEqual(pathIn(await answer), Option.some("/a:/b"))
    })

    it("leaves alone a shell that exits after its answer", async () => {
      const { stdout, killed, exit, run } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.write(marked("/a"))
      exit(0)
      assert.deepStrictEqual(pathIn(await answer), Option.some("/a"))
      await vi.advanceTimersByTimeAsync(5000)
      assert.deepStrictEqual(killed, [])
      assert.strictEqual(vi.getTimerCount(), 0)
    })

    it("answers when the shell exits, though a helper it left holds stdout", async () => {
      const { stdout, exit, run } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.write("no frame here")
      exit(0)
      // The pipe never closes: its other writer lives on.
      await vi.advanceTimersByTimeAsync(1000)
      assert.strictEqual(await answer, "no frame here")
      assert.isTrue(stdout.destroyed)
      assert.strictEqual(stdout.listenerCount("data"), 0)
    })

    it("takes no answer from a shell that exits non-zero after printing one", async () => {
      const { stdout, exit, run } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.write(marked("/bad-path"))
      exit(9)
      assert.isTrue(Option.isNone(pathIn(await answer)))
    })

    it("takes no answer after a failed exit, though a helper prints one", async () => {
      const { stdout, exit, run } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.write("partial")
      exit(1)
      assert.strictEqual(await answer, "")
      assert.isTrue(stdout.destroyed)
      // Too late: no longer read.
      assert.isFalse(stdout.write(marked("/from/helper")))
      assert.isTrue(Option.isNone(pathIn(await answer)))
    })

    it("ends a shell that is still going when the app quits", async () => {
      const { stdout, killed, run, processes } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.write(marked("/a"))
      assert.strictEqual(processes.size, 1)
      // Quitting within the grace period.
      await vi.advanceTimersByTimeAsync(180)
      processes.killAll()
      assert.deepStrictEqual(killed, ["SIGKILL"])
      assert.strictEqual(processes.size, 0)
      // Not its own exit: no answer.
      assert.strictEqual(await answer, "")
    })

    it("answers at once when the shell exits and its pipe closes, and keeps no timer", async () => {
      const { stdout, exit, run, processes } = fakeShell()
      const answer = run("/bin/zsh", [], {}, new AbortController().signal, () => {})
      stdout.end("bye")
      exit(0)
      await vi.advanceTimersByTimeAsync(0)
      assert.strictEqual(await answer, "bye")
      assert.strictEqual(vi.getTimerCount(), 0)
      assert.strictEqual(processes.size, 0)
    })

    it("fails when the shell cannot start", async () => {
      const { child, run } = fakeShell()
      const answer = run("/bin/nosh", [], {}, new AbortController().signal, () => {})
      child.emit("error", new Error("ENOENT"))
      const failure = await answer.then(
        () => undefined,
        (error: unknown) => error
      )
      assert.instanceOf(failure, Error)
    })
  })
})
