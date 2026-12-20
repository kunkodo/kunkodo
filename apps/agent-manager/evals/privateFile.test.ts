import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { writePrivateFile } from "./privateFile.ts"

let folder: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "kunkodo-eval-"))
})
afterEach(() => {
  rmSync(folder, { recursive: true, force: true })
})

const modeOf = (path: string) => statSync(path).mode & 0o777

describe("the results file", () => {
  it("is readable only by its owner when new", () => {
    const path = join(folder, "results", "run.json")
    writePrivateFile(path, "{}\n")
    expect(readFileSync(path, "utf8")).toBe("{}\n")
    expect(modeOf(path)).toBe(0o600)
  })

  it("is readable only by its owner when it replaces a readable file", () => {
    const path = join(folder, "baseline.json")
    writeFileSync(path, "old\n")
    chmodSync(path, 0o644)
    writePrivateFile(path, "new\n")
    expect(readFileSync(path, "utf8")).toBe("new\n")
    expect(modeOf(path)).toBe(0o600)
  })

  it("leaves no temporary file beside it", () => {
    const path = join(folder, "baseline.json")
    writePrivateFile(path, "one\n")
    writePrivateFile(path, "two\n")
    expect(readdirSync(folder)).toEqual(["baseline.json"])
  })
})
