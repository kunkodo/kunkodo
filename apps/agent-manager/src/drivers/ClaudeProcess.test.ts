import { assert, it } from "@effect/vitest"
import { descendants } from "./ClaudeProcess.ts"

it("retains reparented and detached descendants and excludes reused pids", () => {
  const known = new Map<number, string>()
  const initial = [
    { pid: 10, parent: 1, group: 10, started: "a" },
    { pid: 12, parent: 11, group: 11, started: "c" },
    { pid: 11, parent: 10, group: 11, started: "b" },
    { pid: 13, parent: 1, group: 13, started: "d" }
  ]
  assert.deepStrictEqual([...descendants(initial, 10, known).keys()].toSorted(), [10, 11, 12])
  const later = [
    { pid: 12, parent: 1, group: 11, started: "c" },
    { pid: 11, parent: 1, group: 11, started: "later" },
    { pid: 14, parent: 1, group: 10, started: "e" }
  ]
  assert.deepStrictEqual([...descendants(later, 10, known).keys()], [12, 14])
  assert.strictEqual(
    descendants(
      [
        { pid: 10, parent: 1, group: 10, started: "later" },
        { pid: 15, parent: 10, group: 10, started: "later" }
      ],
      10,
      known
    ).size,
    0
  )
})
