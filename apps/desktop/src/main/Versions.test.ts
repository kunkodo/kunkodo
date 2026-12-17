import { describe, expect, it } from "vitest"
import { atLeast } from "@kunkodo/protocol"
import { isOlder } from "./Versions.ts"

describe("isOlder", () => {
  it("compares major, minor and patch as numbers", () => {
    expect(isOlder("0.9.0", "0.10.0")).toBe(true)
    expect(isOlder("1.2.3", "1.2.3")).toBe(false)
    expect(isOlder("1.2.4", "1.2.3")).toBe(false)
    expect(isOlder("2.0.0", "10.0.0")).toBe(true)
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
      expect({
        older,
        newer,
        isOlder: isOlder(older, newer),
        isNewer: isOlder(newer, older)
      }).toEqual({
        older,
        newer,
        isOlder: true,
        isNewer: false
      })
    }
    // ASCII order, not a locale's: capitals come first.
    expect(isOlder("1.0.0-BETA", "1.0.0-alpha")).toBe(true)
    expect(isOlder("1.0.0-alpha", "1.0.0-BETA")).toBe(false)
  })

  it("agrees with the Agent Manager's check of a CLI's version", () => {
    for (const [version, required] of [
      ["2.1.326-beta", "2.1.326"],
      ["2.1.327-beta", "2.1.326"],
      ["2.1.326", "2.1.326"],
      ["0.10.0", "0.9.0"],
      ["0.9.0", "0.10.0"]
    ] as const)
      expect({ version, isOlder: isOlder(version, required) }).toEqual({
        version,
        isOlder: !atLeast(version, required)
      })
  })

  it("ignores build metadata", () => {
    expect(isOlder("1.0.0+build.5", "1.0.0")).toBe(false)
    expect(isOlder("1.0.0", "1.0.0+build.5")).toBe(false)
  })

  it("replaces what is no version, and keeps anything when its own is none", () => {
    expect(isOlder("dev", "1.0.0")).toBe(true)
    expect(isOlder("01.0.0", "1.0.0")).toBe(true)
    expect(isOlder("1.0.0-01", "1.0.0")).toBe(true)
    expect(isOlder("1.0.0", "dev")).toBe(false)
  })
})
