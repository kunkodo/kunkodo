import { assert, it } from "@effect/vitest"
import { joinListings } from "./ProcessTable.ts"

const started = "Tue Dec 15 08:07:23 2026"
const at = Date.UTC(2026, 11, 15, 8, 7, 23)
const row = { pid: 5, parent: 1, state: "S", started, command: " node app MARK=1" }
const read = (plain: object, full: object, before = at + 5000) =>
  joinListings(["MARK"], before, [{ ...row, ...plain }], [{ ...row, ...full }])

const environment = (plain: object, full: object) => read(plain, full)[0]?.environment

it("tells the environment from the arguments, and takes a doubt for neither", () => {
  assert.deepStrictEqual(environment({}, { command: " node app MARK=1 A=b MARK=2 C=d" }), [
    "MARK=2"
  ])
  // It does not show its environment.
  assert.deepStrictEqual(environment({}, {}), [])
  // It became another program between the two listings.
  assert.deepStrictEqual(environment({ command: " sh" }, {}), [])
  assert.deepStrictEqual(environment({ command: " nod" }, {}), [])
  // Another process got the pid between them.
  assert.deepStrictEqual(
    environment({ command: " node", started: "Tue Dec 15 08:07:22 2026" }, {}),
    []
  )
  assert.deepStrictEqual(joinListings(["MARK"], at, [], [row])[0]?.environment, [])
})

it("knows when a start time can still be had by another process", () => {
  const recent = (before: number) => read({}, {}, before)[0]?.recent
  assert.isTrue(recent(at - 100))
  assert.isTrue(recent(at + 999))
  assert.isFalse(recent(at + 1000))
  assert.isTrue(read({}, { started: "gibberish" })[0]?.recent)
})

it("leaves out what has ended", () => {
  assert.deepStrictEqual(read({}, { state: "Z+" }), [])
})
