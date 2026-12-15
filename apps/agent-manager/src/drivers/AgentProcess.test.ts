import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { once } from "node:events"
import { agentEnvironment } from "./AgentEnvironment.ts"
import { endProcessTree, startAgentProcess } from "./AgentProcess.ts"
import { ProcessTableError, systemProcesses, type ProcessRow } from "./ProcessTable.ts"

interface FakeProcess extends ProcessRow {
  readonly environment?: string
  readonly survives?: ReadonlyArray<string>
}

const marked = " HOME=/home/me KUNKODO_AGENT_PROCESS=mark"

/** A machine with the CLI as pid 10, whose processes the test lists. */
function machine(...processes: FakeProcess[]) {
  const root = { pid: 10, exitCode: null as number | null, signalCode: null }
  const signals: string[] = []
  const state = { processes, root, signals, reads: 0, beforeRead: (_read: number) => {} }
  const exit = () => {
    root.exitCode = 0
    state.processes = state.processes
      .filter((p) => p.pid !== 10)
      .map((p) => (p.parent === 10 ? { ...p, parent: 1 } : p))
  }
  const end = endProcessTree(
    root,
    "mark",
    Effect.sync(() => exitWhenAsked && exit()),
    {
      keep: ["HOOK"],
      table: {
        rows: Effect.sync(() => {
          state.beforeRead(++state.reads)
          return state.processes
        }),
        environments: Effect.sync(
          () => new Map(state.processes.map((p) => [p.pid, p.environment ?? ""]))
        ),
        signal: (pid, name) =>
          Effect.sync(() => {
            signals.push(`${name} ${pid}`)
            state.processes = state.processes.filter(
              (p) => p.pid !== pid || p.survives?.includes(name)
            )
            if (pid === 10 && !state.processes.some((p) => p.pid === 10)) exit()
          })
      }
    }
  )
  let exitWhenAsked = true
  return Object.assign(state, {
    end,
    hang: () => {
      exitWhenAsked = false
    }
  })
}

const cli = { pid: 10, parent: 2, group: 10, started: "a", environment: marked }
const finish = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect, { startImmediately: true })
    yield* TestClock.adjust("20 seconds")
    return yield* Fiber.join(fiber)
  })

describe("ending an agent's processes", () => {
  it.effect("signals nothing when the CLI exits and cleans up after itself", () =>
    Effect.gen(function* () {
      const m = machine(cli, { pid: 99, parent: 1, group: 99, started: "z" })
      yield* finish(m.end)
      assert.deepStrictEqual(m.signals, [])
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
        { pid: 13, parent: 12, group: 12, started: "d" },
        { pid: 12, parent: 10, group: 12, started: "c" },
        { pid: 11, parent: 10, group: 10, started: "b" },
        { pid: 14, parent: 1, group: 14, started: "e", environment: marked },
        {
          pid: 15,
          parent: 1,
          group: 15,
          started: "f",
          environment: " KUNKODO_AGENT_PROCESS=another"
        },
        { pid: process.pid, parent: 1, group: 1, started: "g", environment: marked }
      )
      yield* finish(m.end)
      assert.deepStrictEqual(m.signals.toSorted(), [
        "SIGTERM 11",
        "SIGTERM 12",
        "SIGTERM 13",
        "SIGTERM 14"
      ])
    })
  )

  it.effect("finds what a crashed CLI left behind, without its pid or its children", () =>
    Effect.gen(function* () {
      const m = machine(
        // Another process has the CLI's pid by now, with a child of its own.
        { pid: 10, parent: 1, group: 10, started: "later" },
        { pid: 20, parent: 10, group: 10, started: "later" },
        { pid: 14, parent: 1, group: 14, started: "e", environment: marked }
      )
      m.root.exitCode = 1
      yield* finish(m.end)
      assert.deepStrictEqual(m.signals, ["SIGTERM 14"])
    })
  )

  it.effect("ends the rest of a group whose leader is gone", () =>
    Effect.gen(function* () {
      const m = machine({ pid: 11, parent: 1, group: 10, started: "b" })
      m.root.exitCode = 1
      yield* finish(m.end)
      assert.deepStrictEqual(m.signals, ["SIGTERM 11"])
    })
  )

  it.effect("leaves the engineer's hook daemons running, but not extensions in the group", () =>
    Effect.gen(function* () {
      const hook = marked + " HOOK=1"
      const m = machine(
        cli,
        { pid: 11, parent: 10, group: 10, started: "b", environment: hook },
        { pid: 30, parent: 10, group: 30, started: "c", environment: hook },
        { pid: 31, parent: 30, group: 30, started: "d" }
      )
      yield* finish(m.end)
      assert.deepStrictEqual(m.signals, ["SIGTERM 11"])
    })
  )

  it.effect("forces a CLI that ignores the request and SIGTERM", () =>
    Effect.gen(function* () {
      const m = machine({ ...cli, survives: ["SIGTERM"] })
      m.hang()
      yield* finish(m.end)
      assert.deepStrictEqual(m.signals, ["SIGTERM 10", "SIGKILL 10"])
    })
  )

  it.effect("checks each start time again right before it signals", () =>
    Effect.gen(function* () {
      const m = machine({ pid: 14, parent: 1, group: 14, started: "e", environment: marked })
      m.root.exitCode = 1
      // It is found twice: before asking the CLI to exit, and after. It ends
      // just before the signal, and an unrelated process gets its pid.
      m.beforeRead = (read) => {
        if (read === 3) m.processes = [{ pid: 14, parent: 1, group: 14, started: "reused" }]
      }
      yield* finish(m.end)
      assert.isAbove(m.reads, 3)
      assert.deepStrictEqual(m.signals, [])
    })
  )

  it.effect("never signals a pid that was reused since it was found", () =>
    Effect.gen(function* () {
      const m = machine(cli, {
        pid: 12,
        parent: 10,
        group: 12,
        started: "c",
        survives: ["SIGTERM"]
      })
      const fiber = yield* Effect.forkChild(m.end, { startImmediately: true })
      // SIGTERM has been sent. The process ends late, and its pid is reused.
      yield* TestClock.adjust("500 millis")
      assert.deepStrictEqual(m.signals, ["SIGTERM 12"])
      m.processes = [{ pid: 12, parent: 1, group: 12, started: "reused" }]
      yield* TestClock.adjust("20 seconds")
      yield* Fiber.join(fiber)
      assert.deepStrictEqual(m.signals, ["SIGTERM 12"])
    })
  )

  it.effect("fails when something survives everything", () =>
    Effect.gen(function* () {
      const m = machine({ ...cli, survives: ["SIGTERM", "SIGKILL"] })
      m.hang()
      const error = yield* Effect.flip(finish(m.end))
      assert.instanceOf(error, ProcessTableError)
    })
  )
})

// The real process table, with a Node script in place of an agent CLI. It
// starts three idle processes and exits when its stdin closes.
const standIn = `
  const start = (options) =>
    require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
      ...options
    }).pid
  console.log(
    start({}),
    start({ detached: true }),
    start({ detached: true, env: { ...process.env, HOOK: "1" } })
  )
  process.stdin.resume().on("end", () => process.exit())
`

describe("with the system's processes", () => {
  it.live("ends a real tree and what detached itself from it, except a hook's daemon", () =>
    Effect.gen(function* () {
      const { child, end } = startAgentProcess(
        { command: process.execPath, args: ["-e", standIn], env: agentEnvironment() },
        { keep: ["HOOK"] }
      )
      const [printed] = yield* Effect.promise(() => once(child.stdout, "data"))
      const pids = [child.pid, ...String(printed).trim().split(" ").map(Number)]
      const alive = Effect.map(systemProcesses.rows, (rows) =>
        pids.map((pid) => rows.some((row) => row.pid === pid))
      )
      assert.deepStrictEqual(yield* alive, [true, true, true, true])
      yield* end()
      assert.deepStrictEqual(yield* alive, [false, false, false, true])
      yield* systemProcesses.signal(Number(pids[3]), "SIGKILL")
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
