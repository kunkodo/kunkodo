import {
  DiffRowCursor,
  getFiletypeFromFileName,
  parsePatchFiles,
  type FileDiffMetadata
} from "@pierre/diffs"
import { cn } from "cn"
import { useEffect, useMemo, useState, type CSSProperties } from "react"
import type { ThemedToken } from "shiki/core"
import {
  cachedHighlight,
  codeWithinLimit,
  highlighterFor,
  supportsLanguage
} from "../../lib/highlighting.ts"

type Lines = readonly (readonly ThemedToken[])[]

function usePatchTokens(file: FileDiffMetadata) {
  const [loaded, setLoaded] = useState<{ file: FileDiffMetadata; before: Lines; after: Lines }>()
  useEffect(() => {
    const lang = getFiletypeFromFileName(file.name)
    if (!supportsLanguage(lang)) return
    let current = true
    void highlighterFor(lang)
      .then((highlighter) => {
        if (!current) return
        const tokenize = (lines: readonly string[]) => {
          const code = lines.map((line) => line.replace(/\r?\n$/, "")).join("\n")
          return codeWithinLimit(code) ? cachedHighlight(highlighter, code, lang, false).tokens : []
        }
        setLoaded({
          file,
          before: tokenize(file.deletionLines),
          after: tokenize(file.additionLines)
        })
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [file])
  return loaded?.file === file ? loaded : undefined
}

function PatchFile({ file }: { readonly file: FileDiffMetadata }) {
  const tokens = usePatchTokens(file)
  const rows = useMemo(() => {
    const cursor = new DiffRowCursor({ diff: file, diffStyle: "unified" })
    const lines = []
    let lastHunk = -1
    while (cursor.next()) {
      const hunk = cursor.hunkIndex !== lastHunk ? cursor.hunk?.hunkSpecs : undefined
      lastHunk = cursor.hunkIndex
      const removed = cursor.type === "change" && cursor.hasDeletion
      const added = cursor.type === "change" && cursor.hasAddition
      const index = removed ? cursor.deletionLineIndex : cursor.additionLineIndex
      lines.push({
        hunk,
        prefix: removed ? "-" : added ? "+" : " ",
        before: cursor.hasDeletion ? cursor.deletionLineNumber : undefined,
        after: cursor.hasAddition ? cursor.additionLineNumber : undefined,
        removed,
        added,
        index,
        line:
          (removed ? file.deletionLines[index] : file.additionLines[index])?.replace(
            /\r?\n$/,
            ""
          ) ?? "",
        noNewline:
          (cursor.hasDeletion && cursor.deletionNoEOFCR) ||
          (cursor.hasAddition && cursor.additionNoEOFCR)
      })
    }
    return lines
  }, [file])
  return (
    <figure className="min-w-0 overflow-hidden rounded border">
      <figcaption className="border-b bg-muted px-3 py-1.5 text-xs font-medium whitespace-pre-wrap wrap-anywhere">
        {file.prevName ? `${file.prevName} → ` : ""}
        {file.name}
      </figcaption>
      {/* A labelled box the keyboard can scroll: a group, not a landmark, since a
          transcript can hold many. */}
      <pre
        role="group"
        aria-label={`Diff for ${file.name}`}
        tabIndex={0}
        className="max-h-96 overflow-auto text-xs leading-5"
      >
        <code className="block w-max min-w-full">
          {rows.map(
            ({ hunk, prefix, before, after, removed, added, index, line, noNewline }, key) => (
              <span key={key} className="block">
                {hunk && <span className="block bg-muted px-2 text-muted-foreground">{hunk}</span>}
                <span
                  className={cn(
                    "block px-2",
                    removed && "bg-red-100 dark:bg-red-950",
                    added && "bg-green-100 dark:bg-green-950"
                  )}
                >
                  {/* On a light red or green row, the muted grey is too faint
                      (4.3:1 on red): a darker one is used there. */}
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mr-2 inline-block w-20 text-muted-foreground",
                      (removed || added) && "text-neutral-600 dark:text-muted-foreground"
                    )}
                  >
                    {String(before ?? "").padStart(5)} {String(after ?? "").padStart(5)}
                  </span>
                  {prefix}{" "}
                  {(removed ? tokens?.before : tokens?.after)?.[index]?.map((token, i) => (
                    <span
                      key={i}
                      className="session-diff-token"
                      style={token.htmlStyle as CSSProperties}
                    >
                      {token.content}
                    </span>
                  )) ?? line}
                </span>
                {noNewline && (
                  <span className="block px-2 text-muted-foreground">
                    No newline at end of file
                  </span>
                )}
              </span>
            )
          )}
        </code>
      </pre>
    </figure>
  )
}

// ACP git_patch uses absolute paths without Git's a/ and b/ prefixes. Read
// the old/new metadata so paths with spaces and quoted paths stay intact.
const prefixPath = (path: string, side: string) =>
  path.startsWith('"') ? `"${side}/${path.slice(1)}` : `${side}/${path}`

export function normalizePatchHeaders(patch: string): string {
  return patch
    .split(/(?=^diff --git )/m)
    .map((part) => {
      if (!/^diff --git "?\//.test(part)) return part
      const header = part.split(/^@@ /m, 1)[0] ?? ""
      const before = /^(?:--- |rename from )(.+)$/m.exec(header)?.[1]
      const after = /^(?:\+\+\+ |rename to )(.+)$/m.exec(header)?.[1]
      const oldName = before === "/dev/null" || !before ? after : before
      const newName = after === "/dev/null" || !after ? before : after
      if (!oldName || !newName) return part
      // A pure rename carries no hunks. ACP omits the Git similarity line
      // that Pierre uses to retain the old path for this case.
      const pureRename = /^rename from /m.test(header) && !/^@@ /m.test(part)
      const metadata = pureRename ? "\nsimilarity index 100%" : ""
      return part.replace(
        /^diff --git [^\r\n]*/,
        () => `diff --git ${prefixPath(oldName, "a")} ${prefixPath(newName, "b")}${metadata}`
      )
    })
    .join("")
}

/** Pierre parses multi-file patches and walks unified rows. React lays them out
 * with the same Shiki instance used for Markdown, including on-demand grammars. */
export function Patch({ patch }: { readonly patch: string }) {
  const files = useMemo(() => {
    try {
      return parsePatchFiles(normalizePatchHeaders(patch), {
        throwOnError: true,
        disableLineMatching: true
      }).flatMap((result) => result.files)
    } catch {
      return []
    }
  }, [patch])
  if (files.every((file) => file.hunks.length === 0)) {
    return <pre className="max-h-80 overflow-auto rounded bg-muted px-3 py-2 text-xs">{patch}</pre>
  }
  return (
    <div className="space-y-2">
      {files.map((file, index) => (
        <PatchFile key={index} file={file} />
      ))}
    </div>
  )
}
