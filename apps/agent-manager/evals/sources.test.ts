import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { mcpSources } from "./sources.ts"

const root = join(import.meta.dirname, "..")

const sources = (folder: string): string[] =>
  readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return entry.name === "test" ? [] : sources(path)
    return /(?<!\.test)\.ts$/.test(entry.name) ? [path] : []
  })

it("the digest covers every source with the policy or a tool in it", () => {
  const told = sources("src").filter((path) =>
    /\bkunkodoInstructions\b|\bTool\.make\(/.test(readFileSync(join(root, path), "utf8"))
  )
  expect(told.length).toBeGreaterThan(0)
  expect(mcpSources).toEqual(expect.arrayContaining(told))
})
