import { describe, expect, it } from "vitest"
import { atLeast } from "./Version.ts"

describe("atLeast", () => {
  it("compares dotted numbers part by part", () => {
    expect(atLeast("2.1.326", "2.1.326")).toBe(true)
    expect(atLeast("2.1.400", "2.1.326")).toBe(true)
    expect(atLeast("2.10.0", "2.9.9")).toBe(true)
    expect(atLeast("1.0.0", "0.177.4")).toBe(true)
    expect(atLeast("2.1.99", "2.1.326")).toBe(false)
    expect(atLeast("0.177", "0.177.4")).toBe(false)
    expect(atLeast("0.177.x", "0.177.4")).toBe(false)
  })
})
