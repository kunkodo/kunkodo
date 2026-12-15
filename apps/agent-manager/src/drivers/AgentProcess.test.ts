import { assert, describe, it } from "@effect/vitest"
import { SessionId } from "@kunkodo/protocol"
import { Effect, Fiber, Logger } from "effect"
import { TestClock } from "effect/testing"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { agentEnvironment } from "./AgentEnvironment.ts"
import { endLeftovers, endProcesses, startAgentProcess } from "./AgentProcess.ts"
import { ProcessTableError, systemProcesses, type ProcessRow } from "./ProcessTable.ts"

type FakeProcess = Pick<ProcessRow, "pid" | "parent" | "started"> &
  Partial<ProcessRow> & { readonly survives?: ReadonlyArray<string> }

const mark = "KUNKODO_AGENT_PROCESS=mark"
const environment = [mark]

/**
 * A machine with the processes the test lists. The CLI is pid 10, and exits
 * when it is asked to, unless `hangs`.
 */
function machine(...processes: FakeProcess[]) {
  const root = { pid: 10, exitCode: null as number | null, signalCode: null }
  const state = {
    processes,
    root,
    hangs: false,
    signals: [] as string[],
    logs: [] as string[],
    readings: 0,
    /** Runs before each reading, with its number. It can throw, so that it fails. */
    beforeRead: (_reading: number) => {}
  }
  const remove = (pid: number) => {
    if (pid === root.pid) root.exitCode = 0
    state.processes = state.processes
      .filter((p) => p.pid !== pid)
      .map((p) => (p.parent === pid ? { ...p, parent: 1 } : p))
  }
  const table = {
    read: () =>
      Effect.try({
        try: () => {
          state.beforeRead(++state.readings)
          return state.processes.map((p): ProcessRow => ({ recent: false, environment: [], ...p }))
        },
        catch: () => new ProcessTableError({ message: "too many open files" })
      }),
    signal: (pid: number, name: string) =>
      Effect.sync(() => {
        state.signals.push(`${name} ${pid}`)
        const process = state.processes.find((p) => p.pid === pid)
        if (!process?.survives?.includes(name)) remove(pid)
      })
  }
  const end = (withRoot = true) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        endProcesses(
          mark,
          { keep: ["HOOK"], table },
          withRoot ? root : undefined,
          Effect.sync(() => {
            if (!state.hangs) remove(10)
          })
        ),
        { startImmediately: true }
      )
      yield* TestClock.adjust("20 seconds")
      return yield* Fiber.join(fiber)
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            state.logs.push(`${logLevel}: ${String(message)}`)
          })
        ])
      )
    )
  return Object.assign(state, { end })
}

const cli = { pid: 10, parent: 2, started: "a", environment }

describe("ending an agent's processes", () => {
  it.effect("signals nothing when the CLI exits and cleans up after itself", () =>
    Effect.gen(function* () {
      const m = machine(cli, { pid: 99, parent: 1, started: "z" })
      yield* m.end()
      assert.deepStrictEqual(m.signals, [])
      assert.deepStrictEqual(m.logs, [])
      assert.deepStrictEqual(
        m.processes.map((p) => p.pid),
        [99]
      )
    })
  )

  it.effect("ends children, their children and detached commands, and nothing else", () =>
    Effect.gen(function* () {
      const m = machine(
        cli,
        { pid: 13, parent: 12, started: "d" },
        { pid: 12, parent: 10, started: "c" },
        { pid: 14, parent: 1, started: "e", environment },
        { pid: 15, parent: 1, started: "f", environment: ["KUNKODO_AGENT_PROCESS=mark2"] },
        { pid: 16, parent: 1, started: "f", environment: ["X_KUNKODO_AGENT_PROCESS=mark"] },
        { pid: process.pid, parent: 1, started: "g", environment }
      )
      yield* m.end()
      assert.deepStrictEqual(m.signals.toSorted(), ["SIGTERM 12", "SIGTERM 13", "SIGTERM 14"])
    })
  )

  it.effect("finds what a crashed CLI left behind, without its pid or its children", () =>
    Effect.gen(function* () {
      const m = machine(
        // Another process has the CLI's pid by now, with a child of its own.
        { pid: 10, parent: 1, started: "later" },
        { pid: 20, parent: 10, started: "later" },
        { pid: 14, parent: 1, started: "e", environment }
      )
      m.root.exitCode = 1
      yield* m.end()
      assert.deepStrictEqual(m.signals, ["SIGTERM 14"])
    })
  )

  it.effect("does not take a process for the one whose pid it has since it was found", () =>
    Effect.gen(function* () {
      const m = machine({ pid: 14, parent: 1, started: "e", environment })
      m.root.exitCode = 1
      // Right before the signal, so after the last look at everything.
      m.beforeRead = (reading) => {
        if (reading === 2) m.processes = [{ pid: 14, parent: 1, started: "reused" }]
      }
      yield* m.end()
      assert.deepStrictEqual(m.signals, [])
    })
  )

  it.effect("wants more than a start time that another process can have too", () =>
    Effect.gen(function* () {
      // Reused within the same second. Only the first of the two has the mark.
      const m = machine({ pid: 14, parent: 1, started: "e", recent: true, environment })
      m.root.exitCode = 1
      m.beforeRead = (reading) => {
        if (reading === 2) m.processes = [{ pid: 14, parent: 1, started: "e", recent: true }]
      }
      yield* m.end()
      assert.deepStrictEqual(m.signals, [])
      assert.deepStrictEqual(m.logs, [
        "Warn: Left processes running that may be an agent's, without proof: 14"
      ])
    })
  )

  it.effect("does not take a child for one whose parent it has seen before", () =>
    Effect.gen(function* () {
      const parent = { pid: 20, parent: 1, started: "e", recent: true }
      const child = { pid: 21, parent: 20, started: "e", recent: true }
      const m = machine({ ...parent, environment }, child)
      m.root.exitCode = 1
      // Both pids are somebody else's by now, with the same start time.
      m.beforeRead = (reading) => {
        if (reading === 2) m.processes = [parent, child]
      }
      yield* m.end()
      assert.deepStrictEqual(m.signals, [])
      assert.deepStrictEqual(m.logs, [
        "Warn: Left processes running that may be an agent's, without proof: 20, 21"
      ])
    })
  )

  it.effect("spares a hook that shows itself as one only right before the signal", () =>
    Effect.gen(function* () {
      const m = machine(cli, { pid: 11, parent: 10, started: "b" })
      m.hangs = true
      m.beforeRead = (reading) => {
        if (reading === 3)
          m.processes = [cli, { pid: 11, parent: 10, started: "b", environment: [mark, "HOOK=1"] }]
      }
      yield* m.end()
      assert.deepStrictEqual(m.signals, ["SIGTERM 10"])
    })
  )

  it.effect("tries again when the processes cannot be read, and fails if they never can", () =>
    Effect.gen(function* () {
      for (const [failures, ends] of [
        [2, true],
        [1000, false]
      ] as const) {
        const m = machine({ pid: 14, parent: 1, started: "e", environment })
        m.beforeRead = (reading) => {
          if (reading <= failures) throw new Error()
        }
        const exit = yield* Effect.exit(m.end(false))
        assert.strictEqual(exit._tag, ends ? "Success" : "Failure")
        assert.deepStrictEqual(m.signals, ends ? ["SIGTERM 14"] : [])
        assert.deepStrictEqual(
          m.logs,
          ends
            ? []
            : ["Error: Could not confirm that an agent's processes have ended: too many open files"]
        )
      }
    })
  )

  it.effect("remembers a descent it has seen, once the start time tells it apart", () =>
    Effect.gen(function* () {
      for (const [recent, signals] of [
        [false, ["SIGTERM 11"]],
        [true, []]
      ] as const) {
        // On macOS some programs do not show their environment.
        const m = machine(cli, { pid: 11, parent: 10, started: "b", recent })
        yield* m.end()
        assert.deepStrictEqual(m.signals, [...signals])
        assert.lengthOf(m.logs, recent ? 1 : 0)
      }
    })
  )

  it.effect("never signals a process that has a hook's variable, whoever its parent is", () =>
    Effect.gen(function* () {
      const hook = [mark, "HOOK=1"]
      const m = machine(
        cli,
        { pid: 11, parent: 10, started: "b", environment: hook },
        { pid: 12, parent: 11, started: "c" },
        { pid: 30, parent: 1, started: "d", environment: hook }
      )
      yield* m.end()
      assert.deepStrictEqual(m.signals, [])
      assert.deepStrictEqual(m.logs, ["Info: Left the engineer's hooks running: 11, 30"])
    })
  )

  it.effect("forces a CLI that ignores the request and SIGTERM", () =>
    Effect.gen(function* () {
      const m = machine({ ...cli, survives: ["SIGTERM"] })
      m.hangs = true
      yield* m.end()
      assert.deepStrictEqual(m.signals, ["SIGTERM 10", "SIGKILL 10"])
    })
  )

  it.effect("ends the CLI itself even when it has a hook's variable", () =>
    Effect.gen(function* () {
      const m = machine({ ...cli, environment: [mark, "HOOK=1"] })
      m.hangs = true
      yield* m.end()
      assert.deepStrictEqual(m.signals, ["SIGTERM 10"])
    })
  )

  it.effect("fails when something survives everything", () =>
    Effect.gen(function* () {
      const m = machine({ ...cli, survives: ["SIGTERM", "SIGKILL"] })
      m.hangs = true
      assert.instanceOf(yield* Effect.flip(m.end()), ProcessTableError)
      assert.deepStrictEqual(m.logs, [
        "Error: Could not confirm that an agent's processes have ended: still running: 10"
      ])
    })
  )

  it.effect("ends what has the mark when there is no CLI of ours to start from", () =>
    Effect.gen(function* () {
      const m = machine(
        { pid: 40, parent: 1, started: "a", environment },
        { pid: 41, parent: 40, started: "b" },
        // Has the pid that the last test's CLI had.
        { pid: 10, parent: 1, started: "c" }
      )
      yield* m.end(false)
      assert.deepStrictEqual(m.signals, ["SIGTERM 41", "SIGTERM 40"])
    })
  )
})

// The real process table, with Node scripts in place of an agent CLI and what
// it starts: a hook's daemon, a child, and a command that detached itself.
const idle = ["-e", "setTimeout(() => {}, 60000)"]
const standIn = `
  const start = (options) =>
    require("node:child_process").spawn(process.execPath, ${JSON.stringify(idle)}, {
      stdio: "ignore",
      ...options
    }).pid
  console.log(
    start({ detached: true, env: { ...process.env, HOOK: "1" } }),
    start({}),
    start({ detached: true })
  )
  process.stdin.resume().on("end", () => process.exit())
`
// New each time: the same tests may run in another checkout on this machine, and
// would end these processes.
const newSessionId = () =>
  SessionId.make(
    randomUUID().replace(/^(.{14})4(....)./, (_, start, middle) => `${start}7${middle}8`)
  )
const sessionId = newSessionId()
const keep = ["HOOK"]
// A process anywhere on the machine can be in between two states.
const readAll = (names: ReadonlyArray<string>) =>
  systemProcesses.read(names).pipe(Effect.retry({ times: 5 }))

/** Runs the stand-in, and kills what is left of it when the test ends. */
const started = Effect.acquireRelease(
  Effect.gen(function* () {
    const agent = startAgentProcess(
      { command: process.execPath, args: ["-e", standIn], env: agentEnvironment() },
      sessionId,
      { keep }
    )
    const [printed] = yield* Effect.promise(() => once(agent.child.stdout, "data"))
    // Somebody else's, that mentions the marks in its arguments.
    const marks = Object.entries(agent.marks).map((entry) => entry.join("="))
    const lookalike = spawn(process.execPath, [...idle, ...marks], { stdio: "ignore" })
    // From here on, their start times tell them all apart.
    yield* Effect.sleep(1100)
    const pids = [
      Number(lookalike.pid),
      ...String(printed).trim().split(" ").map(Number),
      Number(agent.child.pid)
    ]
    const alive = Effect.map(readAll([]), (rows) =>
      pids.map((pid) => rows.some((row) => row.pid === pid))
    )
    return { ...agent, pids, alive }
  }),
  ({ pids, alive }) =>
    alive.pipe(
      Effect.flatMap((still) =>
        Effect.forEach(pids, (pid, i) =>
          still[i] ? systemProcesses.signal(pid, "SIGKILL") : Effect.void
        )
      ),
      Effect.ignore
    )
)

describe("with the system's processes", () => {
  it.live("ends a real tree and what detached itself, not a hook or a lookalike", () =>
    Effect.gen(function* () {
      const { alive, end } = yield* started
      assert.deepStrictEqual(yield* alive, [true, true, true, true, true])
      yield* end()
      assert.deepStrictEqual(yield* alive, [true, true, false, false, false])
    })
  )

  it.live("ends the leftovers of a session, and of no other", () =>
    Effect.gen(function* () {
      const { alive, child, pids } = yield* started
      yield* endLeftovers(newSessionId(), { keep })
      assert.deepStrictEqual(yield* alive, [true, true, true, true, true])
      // The CLI dies, and its child is an orphan.
      child.kill("SIGKILL")
      yield* Effect.promise(() => once(child, "exit"))
      yield* endLeftovers(sessionId, { keep })
      assert.deepStrictEqual(yield* alive, [true, true, false, false, false])
      assert.lengthOf(pids, 5)
    })
  )

  it.live("reads the named variables only, and drops what has ended", () =>
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "IN_ARGS=1\nA=2"], {
            env: { IN_ENV: "a b", SECRET: "s", IN_ENV_2: "x" },
            stdio: "ignore"
          })
        ),
        (spawned) => Effect.sync(() => spawned.kill("SIGKILL"))
      )
      yield* Effect.sleep(1500)
      const names = ["IN_ARGS", "IN_ENV", "A"]
      const read = Effect.map(readAll(names), (rows) => rows.filter((row) => row.pid === child.pid))
      const one = yield* read
      assert.lengthOf(one, 1)
      assert.strictEqual(one[0]?.parent, process.pid)
      assert.isFalse(one[0]?.recent)
      assert.deepStrictEqual(
        one[0]?.environment,
        // macOS does not say where an entry ends.
        [process.platform === "linux" ? "IN_ENV=a b" : "IN_ENV=a"]
      )
      child.kill("SIGKILL")
      yield* Effect.promise(() => once(child, "exit"))
      assert.deepStrictEqual(yield* read, [])
    })
  )

  it.live("a command that cannot start ends at once and crashes nothing", () =>
    Effect.gen(function* () {
      const { child, end } = startAgentProcess({ command: "/no/such/agent", args: [], env: {} })
      child.stdin.write("hello")
      yield* end()
      assert.isUndefined(child.pid)
    })
  )
})

describe("the agent's environment", () => {
  it("drops the marks of another agent session and keeps the engineer's settings", () => {
    const own = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/c", ANTHROPIC_API_KEY: "k", CODEX_HOME: "/h" }
    assert.deepStrictEqual(
      agentEnvironment({
        ...own,
        CLAUDECODE: "1",
        CLAUDE_CODE_CHILD_SESSION: "1",
        CLAUDE_CODE_MESSAGING_SOCKET: "/s",
        CLAUDE_CODE_TASK_LIST_ID: "t",
        CLAUDE_PROJECT_DIR: "/p",
        CODEX_THREAD_ID: "x"
      }),
      own
    )
  })
})
