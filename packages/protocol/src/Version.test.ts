import { describe, expect, it } from "vitest"
import { atLeast, compareVersions } from "./Version.ts"

describe("compareVersions", () => {
  it("compares major, minor and patch as numbers", () => {
    expect(compareVersions("0.9.0", "0.10.0")).toBeLessThan(0)
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0)
    expect(compareVersions("2.0.0", "10.0.0")).toBeLessThan(0)
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0)
  })

  it("follows SemVer's precedence for pre-releases", () => {
    // From the SemVer 2.0.0 specification, oldest first.
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0"
    ]
    for (let index = 0; index < ordered.length - 1; index++) {
      const [older, newer] = [ordered[index]!, ordered[index + 1]!]
      expect({ older, newer, order: Math.sign(compareVersions(older, newer)!) }).toEqual({
        older,
        newer,
        order: -1
      })
      expect(Math.sign(compareVersions(newer, older)!)).toBe(1)
    }
    // ASCII order, not a locale's: capitals come first.
    expect(compareVersions("1.0.0-BETA", "1.0.0-alpha")).toBeLessThan(0)
  })

  it("ignores build metadata", () => {
    expect(compareVersions("1.0.0+build.5", "1.0.0")).toBe(0)
  })

  it("compares nothing that is not a version", () => {
    for (const version of ["dev", "0.177", "0.177.x", "01.0.0", "1.0.0-01", "v1.0.0"])
      expect({ version, order: compareVersions(version, "1.0.0") }).toEqual({
        version,
        order: undefined
      })
  })
})

describe("atLeast", () => {
  it("passes the required version and newer ones", () => {
    expect(atLeast("2.1.326", "2.1.326")).toBe(true)
    expect(atLeast("2.1.400", "2.1.326")).toBe(true)
    expect(atLeast("2.10.0", "2.9.9")).toBe(true)
    expect(atLeast("0.10.0", "0.9.0")).toBe(true)
    expect(atLeast("1.0.0", "0.177.4")).toBe(true)
    expect(atLeast("2.1.327-beta", "2.1.326")).toBe(true)
  })

  it("refuses older versions, pre-releases of the required one, and what is no version", () => {
    expect(atLeast("2.1.99", "2.1.326")).toBe(false)
    expect(atLeast("0.9.0", "0.10.0")).toBe(false)
    expect(atLeast("2.1.326-beta", "2.1.326")).toBe(false)
    expect(atLeast("0.177", "0.177.4")).toBe(false)
    expect(atLeast("0.177.x", "0.177.4")).toBe(false)
  })
})
