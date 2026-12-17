import { parsePatchFiles } from "@pierre/diffs"
import { describe, expect, it } from "vitest"
import { patch } from "../../test/chatFixtures.ts"
import { normalizePatchHeaders } from "./Patch.tsx"

describe("ACP patch headers", () => {
  it("normalizes multi-file patches and preserves spaces, quotes and /dev/null", () => {
    const add =
      'diff --git "/repo/new\\040file.ts" "/repo/new\\040file.ts"\nnew file mode 100644\n--- /dev/null\n+++ "/repo/new\\040file.ts"\n@@ -0,0 +1 @@\n+code\n'
    const remove =
      "diff --git /repo/old file.js /repo/old file.js\ndeleted file mode 100644\n--- /repo/old file.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-code\n"
    const move =
      "diff --git /repo/old file.md /repo/new file.md\nrename from /repo/old file.md\nrename to /repo/new file.md\n"
    const normalized = normalizePatchHeaders(patch + add + remove + move)
    const files = parsePatchFiles(normalized, { throwOnError: true }).flatMap(
      (result) => result.files
    )
    expect(files.map(({ name, type }) => [name, type])).toEqual([
      ["/project/src/config.ts", "change"],
      ["/repo/new file.ts", "new"],
      ["/repo/old file.js", "deleted"],
      ["/repo/new file.md", "rename-pure"]
    ])
    expect(files[3]?.prevName).toBe("/repo/old file.md")
  })

  it("preserves an ordinary Git patch", () => {
    const git = patch.replace(
      "diff --git /project/src/config.ts /project/src/config.ts",
      "diff --git a/src/config.ts b/src/config.ts"
    )
    expect(normalizePatchHeaders(git)).toBe(git)
  })
})
