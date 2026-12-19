import { describe, expect, it } from "vitest"
import { Keyed } from "./keyed.ts"

describe("Keyed", () => {
  it("keeps a value by key, tells its listeners of each change, and forgets on undefined", () => {
    const keyed = new Keyed<string>()
    let changes = 0
    const stop = keyed.subscribe(() => changes++)
    keyed.set("a", "one")
    keyed.set("a", "one")
    expect(keyed.get("a")).toBe("one")
    expect(changes).toBe(1)
    keyed.set("a", undefined)
    keyed.set("b", undefined)
    expect(keyed.get("a")).toBeUndefined()
    expect(changes).toBe(2)
    stop()
    keyed.set("a", "two")
    expect(changes).toBe(2)
  })
})
