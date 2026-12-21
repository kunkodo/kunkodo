import {
  type EvidenceEntryInput,
  type EvidenceHunk,
  maxEvidenceFileHunks,
  maxEvidenceFiles,
  maxEvidenceHunks,
  maxEvidencePathLength
} from "@kunkodo/protocol"

export type EvidenceDiff = Pick<EvidenceEntryInput, "files" | "diff" | "cut">
type FileStatus = EvidenceDiff["files"][number]["status"]
type File = EvidenceDiff["files"][number] & { hunks: EvidenceHunk[] }

const statuses = new Map<string, FileStatus>([
  ["A", "added"],
  ["M", "modified"],
  ["D", "deleted"],
  ["R", "renamed"],
  ["C", "copied"],
  ["T", "type_changed"]
])

interface GitOutput {
  readonly output: string
  readonly dropped: number
}

/** Decode a path in a patch's ---/+++ header. Git quotes unusual bytes in octal. */
function patchPath(header: string) {
  const name = header.replace(/\t$/, "")
  if (name === "/dev/null") return undefined
  if (!name.startsWith('"')) return name.slice(2)
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92
  }
  const bytes = Array.from(
    name.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\])/g),
    ([, escape, byte]) =>
      escape === undefined ? (byte?.charCodeAt(0) ?? 0) : (escapes[escape] ?? parseInt(escape, 8))
  )
  return Buffer.from(bytes).toString("utf8").slice(2)
}

/** Join Git's NUL-delimited raw/numstat records, then attach hunks from the bounded patch. */
export function evidenceDiff(raw: GitOutput, numstat: GitOutput, patch: GitOutput): EvidenceDiff {
  let cut = raw.dropped > 0 || numstat.dropped > 0 || patch.dropped > 0
  const fields = raw.output.split("\0")
  fields.pop() // A terminator or the last, incomplete field.
  const changes = new Map<string, { status: FileStatus; previousPath?: string }>()
  let index = 0
  while (fields[index]?.startsWith(":")) {
    const header = fields[index++]
    const status = statuses.get(header?.split(" ").at(-1)?.[0] ?? "")
    const path = fields[index++]
    const moved = status === "renamed" || status === "copied"
    const destination = moved ? fields[index++] : path
    if (path === undefined || destination === undefined || status === undefined) {
      cut = true
      continue
    }
    changes.set(destination, { status, ...(moved ? { previousPath: path } : {}) })
  }

  const files = new Map<string, File>()
  const stats = numstat.output.split("\0")
  stats.pop()
  index = 0
  while (index < stats.length && files.size < maxEvidenceFiles) {
    const counts = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(stats[index++] ?? "")
    if (counts === null) {
      cut = true
      break
    }
    const [, added, removed, name] = counts
    // For renames and copies, numstat emits an empty pathname then both names.
    const path = name === "" ? (index++, stats[index++]) : name
    const change = path === undefined ? undefined : changes.get(path)
    if (
      path === undefined ||
      change === undefined ||
      [path, change.previousPath].some(
        (part) =>
          part !== undefined && (part.length > maxEvidencePathLength || part.includes("\uFFFD"))
      )
    ) {
      cut = true
      continue
    }
    const binary = added === "-"
    files.set(path, {
      path,
      ...change,
      added: binary ? 0 : Number(added),
      removed: binary ? 0 : Number(removed),
      ...(binary ? { binary: true } : {}),
      hunks: []
    })
  }

  cut ||= index < stats.length

  let oldPath: string | undefined
  let file: File | undefined
  let inHeader = false
  let total = 0
  for (const line of patch.output.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHeader = true
      oldPath = undefined
      file = undefined
    } else if (inHeader && line.startsWith("--- ")) {
      oldPath = patchPath(line.slice(4))
    } else if (inHeader && line.startsWith("+++ ")) {
      const path = patchPath(line.slice(4)) ?? oldPath
      file = path === undefined ? undefined : files.get(path)
      inHeader = false
    } else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (
        hunk === null ||
        file === undefined ||
        file.hunks.length >= maxEvidenceFileHunks ||
        total >= maxEvidenceHunks
      ) {
        cut = true
        continue
      }
      file.hunks.push({
        oldStart: Number(hunk[1]),
        oldLines: Number(hunk[2] ?? 1),
        newStart: Number(hunk[3]),
        newLines: Number(hunk[4] ?? 1)
      })
      total++
    }
  }
  const diff = patch.output.replaceAll("\0", "\uFFFD").toWellFormed()
  return { files: [...files.values()], diff, cut: cut || diff !== patch.output }
}
