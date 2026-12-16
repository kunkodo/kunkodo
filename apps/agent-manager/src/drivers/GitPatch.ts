import type { ToolCallContent } from "@kunkodo/protocol"

/** One changed file, as a driver learned of it. */
export interface FileChange {
  readonly change:
    | { readonly operation: "add" | "delete" | "modify"; readonly path: string }
    | { readonly operation: "move"; readonly path: string; readonly oldPath: string }
  /** The change in unified form. Leave it out when it is not known. */
  readonly hunks?: string
}

// Paths in a git_patch are absolute and have no a/ or b/ prefix (ACP v2).
// Git quotes the ones with unusual characters, byte by byte.
function quote(path: string) {
  if (/^[ !#-[\]-~]*$/.test(path)) return path
  const bytes = [...Buffer.from(path)].map((byte) =>
    byte < 32 || byte > 126 || byte === 34 || byte === 92
      ? "\\" + byte.toString(8).padStart(3, "0")
      : String.fromCharCode(byte)
  )
  return '"' + bytes.join("") + '"'
}

function gitPatch({ change, hunks = "" }: FileChange) {
  const name = quote(change.path)
  const old = change.operation === "move" ? quote(change.oldPath) : name
  const files = {
    add: `new file mode 100644\n--- /dev/null\n+++ ${name}\n`,
    delete: `deleted file mode 100644\n--- ${name}\n+++ /dev/null\n`,
    modify: `--- ${name}\n+++ ${name}\n`,
    // A move that changes nothing has no file headers in git either.
    move: `rename from ${old}\nrename to ${name}\n` + (hunks && `--- ${old}\n+++ ${name}\n`)
  }
  return `diff --git ${old} ${name}\n${files[change.operation]}${hunks}`
}

/** The hunk that adds (`+`) or removes (`-`) a whole file. */
export function wholeFile(sign: "+" | "-", content: string) {
  const lines = content.split("\n")
  const complete = lines.at(-1) === ""
  if (complete) lines.pop()
  if (!lines.length) return ""
  return (
    (sign === "+" ? `@@ -0,0 +1,${lines.length} @@\n` : `@@ -1,${lines.length} +0,0 @@\n`) +
    lines.map((line) => `${sign}${line}\n`).join("") +
    (complete ? "" : "\\ No newline at end of file\n")
  )
}

/** Changed files as tool call content, with a patch when all of it is known. */
export const diffContent = (
  changes: readonly [FileChange, ...FileChange[]]
): Extract<ToolCallContent, { type: "diff" }> => {
  const [first, ...rest] = changes
  return {
    type: "diff",
    changes: [first.change, ...rest.map(({ change }) => change)],
    ...(changes.every(({ hunks }) => hunks !== undefined)
      ? { patch: { format: "git_patch", text: changes.map(gitPatch).join("") } }
      : {})
  }
}
