import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { setImmediate } from "node:timers/promises"
import { joinListings, readLinux } from "./ProcessTable.ts"

describe("macOS", () => {
  const started = "Tue Dec 15 08:07:23 2026"
  const at = Date.UTC(2026, 11, 15, 8, 7, 23)
  const row = { pid: 5, parent: 1, state: "S", started, command: " node app MARK=1" }
  const other = { ...row, started: "Tue Dec 15 08:07:22 2026" }
  const full = { ...row, command: " node app MARK=1 A=b MARK=2 C=d" }
  const read = (first: object[], listed: object, last: object[], before = at + 5000) => {
    const [one, shown, two] = [first, [listed], last].map((list) =>
      list.map((some) => ({ ...row, ...some }))
    )
    return joinListings(["MARK"], before, one ?? [], shown ?? [], two ?? [])
  }
  const environment = (...args: Parameters<typeof read>) => read(...args)?.[0]?.environment

  it("tells the environment from the arguments", () => {
    assert.deepStrictEqual(environment([row], full, [row]), ["MARK=2"])
    // It does not show its environment.
    assert.deepStrictEqual(environment([row], row, [row]), [])
    // It has just started.
    assert.deepStrictEqual(environment([], full, [row]), ["MARK=2"])
    assert.deepStrictEqual(environment([other], full, [row]), ["MARK=2"])
  })

  it("is not misled by a process that becomes another program meanwhile", () => {
    const sh = { command: " sh" }
    const shorter = { command: " node" }
    assert.deepStrictEqual(environment([row], full, [sh]), ["MARK=2"])
    assert.deepStrictEqual(environment([sh], full, [row]), ["MARK=2"])
    // The longer arguments are the ones it had, or MARK=1 would be a mark.
    assert.deepStrictEqual(environment([shorter], full, [row]), ["MARK=2"])
    assert.deepStrictEqual(environment([row], full, [shorter]), ["MARK=2"])
    // No way to tell, which is not the same as no environment.
    assert.isUndefined(read([sh], full, [sh]))
    assert.isUndefined(read([], full, [{ command: " nod" }]))
  })

  it("leaves out what has ended", () => {
    const ended = { state: "Z+", command: " <defunct>" }
    assert.deepStrictEqual(read([row], ended, [ended]), [])
    assert.deepStrictEqual(read([row], { command: " (node)" }, [ended]), [])
    assert.deepStrictEqual(read([row], full, []), [])
    assert.deepStrictEqual(read([row], full, [other]), [])
  })

  it("knows when a start time can still be had by another process", () => {
    const recent = (before: number) => read([row], full, [row], before)?.[0]?.recent
    assert.isTrue(recent(at - 100))
    assert.isTrue(recent(at + 999))
    assert.isFalse(recent(at + 1000))
    const odd = { started: "gibberish" }
    assert.isTrue(read([odd], odd, [odd])?.[0]?.recent)
  })
})

const fail = (code: string): never => {
  throw Object.assign(new Error(), { code })
}
const stat = (parent: number, started: number, state = "S") =>
  `7 (a (b) c) ${state} ${parent} ${"0 ".repeat(17)}${started} 0 0`

/** A /proc with the files a test lists. `before` runs before each is read. */
const machine = (
  processes: Record<string, { stat: string; environ: string }>,
  before: (path: string, times: number) => void = () => {}
) => {
  const times = new Map<string, number>()
  const state = { open: 0, most: 0, processes }
  const proc = {
    list: async () => [...Object.keys(state.processes), "self", "uptime"],
    read: async (path: string) => {
      state.most = Math.max(state.most, ++state.open)
      try {
        await setImmediate()
        times.set(path, (times.get(path) ?? 0) + 1)
        before(path, times.get(path) ?? 0)
        if (path === "/proc/uptime") return "100.00 5.00"
        const [, , pid = "", file] = path.split("/")
        const text = state.processes[pid]?.[file === "stat" ? "stat" : "environ"]
        return text ?? fail("ENOENT")
      } finally {
        state.open--
      }
    }
  }
  return Object.assign(state, { proc })
}

describe("Linux", () => {
  const row = { parent: 1, started: "500", recent: false, environment: [] }

  it.effect("reads parents, start times and whole entries of the environment", () =>
    Effect.gen(function* () {
      const { proc } = machine({
        7: { stat: stat(1, 500), environ: "A=x MARK=1\0MARK=2\0MARKS=3\0" },
        8: { stat: stat(7, 9901), environ: "" },
        9: { stat: stat(7, 500, "Z"), environ: "" }
      })
      assert.deepStrictEqual(yield* readLinux(proc)(["MARK"]), [
        { ...row, pid: 7, environment: ["MARK=2"] },
        { ...row, pid: 8, parent: 7, started: "9901", recent: true }
      ])
    })
  )

  it.effect("takes nothing from a pid that changed hands while it was read", () =>
    Effect.gen(function* () {
      // Right before its second look, and before its third.
      for (const look of [2, 3]) {
        const m = machine(
          { 7: { stat: stat(1, 500), environ: "MARK=1" }, 8: { stat: stat(7, 500), environ: "" } },
          (path, times) => {
            if (path === "/proc/7/stat" && times === look)
              m.processes[7] = { stat: stat(1, 9950), environ: "" }
          }
        )
        assert.deepStrictEqual(yield* readLinux(m.proc)(["MARK"]), [{ ...row, pid: 8, parent: 7 }])
      }
    })
  )

  it.effect("tells a process that has gone, or hides, from one that cannot be read", () =>
    Effect.gen(function* () {
      for (const file of ["stat", "environ"]) {
        for (const [code, expected] of [
          ["ENOENT", []],
          ["ESRCH", []],
          ["EACCES", file === "stat" ? [] : [{ ...row, pid: 7 }]],
          ["EMFILE", undefined],
          ["EIO", undefined]
        ] as const) {
          const { proc } = machine({ 7: { stat: stat(1, 500), environ: "MARK=1" } }, (path) => {
            if (path === `/proc/7/${file}`) fail(code)
          })
          const rows = yield* readLinux(proc)(["MARK"]).pipe(Effect.orElseSucceed(() => undefined))
          assert.deepStrictEqual(rows, expected && [...expected], `${file} ${code}`)
        }
      }
      const broken = machine({}, () => fail("EMFILE"))
      const { message } = yield* Effect.flip(readLinux(broken.proc)([]))
      assert.strictEqual(message, "could not read the process table")
    })
  )

  it.effect("opens only so many files at once, over all readings", () =>
    Effect.gen(function* () {
      const m = machine(
        Object.fromEntries(
          Array.from({ length: 50 }, (_, pid) => [pid + 1, { stat: stat(1, 500), environ: "" }])
        )
      )
      const read = readLinux(m.proc, 8)
      const both = yield* Effect.all([read([]), read([])], { concurrency: "unbounded" })
      assert.deepStrictEqual(
        both.map((rows) => rows.length),
        [50, 50]
      )
      assert.strictEqual(m.most, 8)
    })
  )
})
