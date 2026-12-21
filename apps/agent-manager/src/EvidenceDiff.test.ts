import { expect, it } from "vitest"
import { evidenceDiff } from "./EvidenceDiff.ts"

it("marks a patch partial when a Git text attribute exposes NUL bytes", () => {
  const metadata = { output: "", dropped: 0 }
  const patch = { output: "+text with a NUL\0byte\n", dropped: 0 }
  expect(evidenceDiff(metadata, patch)).toEqual({
    files: [],
    diff: "+text with a NUL\uFFFDbyte\n",
    cut: true
  })
})
