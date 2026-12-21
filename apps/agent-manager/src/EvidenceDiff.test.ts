import {
  maxEvidenceFileHunks,
  maxEvidenceFiles,
  maxEvidenceHunks,
  maxEvidencePathLength
} from "@kunkodo/protocol"
import { expect, it } from "vitest"
import { evidenceDiff } from "./EvidenceDiff.ts"

it("marks a patch partial when a Git text attribute exposes NUL bytes", () => {
  const metadata = { output: "", dropped: 0 }
  const patch = { output: "+text with a NUL\0byte\n", dropped: 0 }
  expect(evidenceDiff(metadata, metadata, patch)).toEqual({
    files: [],
    diff: "+text with a NUL\uFFFDbyte\n",
    cut: true
  })
})

const output = (text: string, dropped = 0) => ({ output: text, dropped })
const change = (path: string) => `:000000 100644 0000000 1234567 A\0${path}\0`
const stat = (path: string) => `1\t0\t${path}\0`

it("keeps the first files when the raw and numstat streams are independently cut", () => {
  const paths = Array.from({ length: 9_000 }, (_, i) => `src/${"folder/".repeat(18)}${i}.ts`)
  const raw = paths.map(change).join("")
  const numstat = paths.map(stat).join("")
  const cap = 1_000_000
  const diff = evidenceDiff(
    output(raw.slice(0, cap), Math.max(raw.length - cap, 0)),
    output(numstat.slice(0, cap), Math.max(numstat.length - cap, 0)),
    output("")
  )
  expect(diff.cut).toBe(true)
  expect(diff.files.map(({ path }) => path)).toEqual(paths.slice(0, maxEvidenceFiles))
  expect(diff.files.at(-1)?.added).toBe(1)
})

it("omits overlong paths and caps the hunk count per file and overall", () => {
  const long = "p".repeat(maxEvidencePathLength + 1)
  const paths = Array.from(
    { length: maxEvidenceHunks / maxEvidenceFileHunks + 1 },
    (_, i) => `file-${i}`
  )
  const patch = paths
    .map(
      (path) =>
        `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n` +
        "@@ -0,0 +1 @@\n+line\n".repeat(maxEvidenceFileHunks + 1)
    )
    .join("")
  const diff = evidenceDiff(
    output([long, ...paths].map(change).join("")),
    output([long, ...paths].map(stat).join("")),
    output(patch)
  )
  expect(diff.cut).toBe(true)
  expect(diff.files.map(({ path }) => path)).toEqual(paths)
  expect(diff.files[0]?.hunks).toHaveLength(maxEvidenceFileHunks)
  expect(diff.files.at(-1)?.hunks).toHaveLength(0)
  expect(diff.files.reduce((total, { hunks }) => total + hunks.length, 0)).toBe(maxEvidenceHunks)
})
