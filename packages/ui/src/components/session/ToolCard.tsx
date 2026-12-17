import type { ToolCallEntry } from "@kunkodo/client"
import type { ContentBlock, ToolCallContent, ToolCallUpdate } from "@kunkodo/protocol"
import { cn } from "cn"
import { Schema } from "effect"
import { words } from "../../lib/transcript.ts"
import { lazy, type ReactNode, Suspense, useState } from "react"

const LazyPatch = lazy(() => import("./Patch.tsx").then(({ Patch }) => ({ default: Patch })))

export function PlainContent({ block }: { readonly block: ContentBlock }) {
  switch (block.type) {
    case "text":
      return <span className="whitespace-pre-wrap wrap-anywhere">{block.text}</span>
    case "resource_link":
      return (
        <span className="wrap-anywhere" title={block.uri}>
          {block.name} ({block.uri})
        </span>
      )
    case "unknown":
      return <span className="text-muted-foreground">Unsupported content ({block.raw.type})</span>
  }
}

export function RawText({ children }: { readonly children: string }) {
  if (children.length === 0) return null
  return (
    <pre tabIndex={0} className="max-h-80 overflow-auto rounded bg-muted px-3 py-2 text-xs">
      {children}
    </pre>
  )
}

function raw(value: ToolCallUpdate["rawInput"]): string | undefined {
  if (value == null) return undefined
  return typeof value === "string" ? value || undefined : JSON.stringify(value, null, 2)
}

// Claude Code's `Bash` and Codex's command execution (named `shell` by the
// driver). Any other tool's `command` is just one of its arguments.
const shellTools = new Set(["Bash", "shell"])
const editTools = new Set(["Edit", "Write"])

const isJsonObject = Schema.is(Schema.JsonObject)
type JsonObject = Schema.JsonObject

/** A view of some of a tool's arguments, and which ones it shows. */
interface View {
  readonly node: ReactNode
  readonly shows: readonly string[]
}

function specialView(
  value: JsonObject,
  name: string | null | undefined,
  hasDiff: boolean | undefined
): View | undefined {
  if (name && shellTools.has(name) && typeof value.command === "string") {
    const cwd = typeof value.cwd === "string" && value.cwd ? value.cwd : undefined
    return {
      shows: cwd === undefined ? ["command"] : ["command", "cwd"],
      node: (
        <div className="space-y-1">
          <p className="text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground">
            Command{cwd ? ` in ${cwd}` : ""}
          </p>
          <RawText>{value.command}</RawText>
        </div>
      )
    }
  }
  // The diff shows what these arguments change.
  if (hasDiff && name === "apply_patch") return { node: null, shows: ["changes"] }
  if (hasDiff && name && editTools.has(name))
    return { node: null, shows: ["file_path", "old_string", "new_string", "content"] }
  if (name && editTools.has(name) && typeof value.file_path === "string") {
    const before = typeof value.old_string === "string" ? value.old_string : undefined
    const key = name === "Write" ? "content" : "new_string"
    const candidate = value[key]
    if (typeof candidate !== "string") return undefined
    return {
      shows: [
        "file_path",
        key,
        ...(before === undefined ? [] : ["old_string"]),
        // Only `true` is shown. Any other value is listed with the rest.
        ...(value.replace_all === true ? ["replace_all"] : [])
      ],
      node: (
        <div className="space-y-2">
          <p className="font-medium whitespace-pre-wrap wrap-anywhere">{value.file_path}</p>
          {value.replace_all === true && <p>Replace all occurrences.</p>}
          {before !== undefined && (
            <div>
              <p className="text-xs text-muted-foreground">Before</p>
              <RawText>{before}</RawText>
            </div>
          )}
          <div>
            <p className="text-xs text-muted-foreground">
              {name === "Write" ? "File contents" : "After"}
            </p>
            {candidate ? (
              <RawText>{candidate}</RawText>
            ) : (
              <p className="text-xs text-muted-foreground">Empty</p>
            )}
          </div>
        </div>
      )
    }
  }
  return undefined
}

/**
 * The arguments that a view leaves out, as they are: every one, whatever its
 * value. Text that is not an object of arguments is shown whole.
 */
export function OtherArguments({
  value,
  shows
}: {
  readonly value: ToolCallUpdate["rawInput"]
  readonly shows: readonly string[]
}) {
  if (value == null) return null
  if (!isJsonObject(value)) return <RawText>{raw(value) ?? ""}</RawText>
  const rest = Object.entries(value).filter(([key]) => !shows.includes(key))
  if (rest.length === 0) return null
  return (
    <div>
      <p className="text-xs text-muted-foreground">Other arguments</p>
      <RawText>{JSON.stringify(Object.fromEntries(rest), null, 2)}</RawText>
    </div>
  )
}

/** A tool's arguments. Every argument that no view shows is shown as it is. */
/**
 * Whether a part of a tool call shows the change itself: a diff with patch
 * text. A diff may name only its path, and then the arguments must show it.
 */
export const showsPatch = (part: { readonly type: string; readonly patch?: unknown }) =>
  part.type === "diff" && part.patch != null

export function ToolInput({
  value,
  name,
  hasDiff
}: {
  readonly value: ToolCallUpdate["rawInput"]
  readonly name?: string | null | undefined
  readonly hasDiff?: boolean | undefined
}) {
  if (value == null) return null
  if (!isJsonObject(value)) return <RawText>{raw(value) ?? ""}</RawText>
  const view = specialView(value, name, hasDiff)
  if (!view) return <RawText>{raw(value) ?? ""}</RawText>
  return (
    <div className="space-y-2">
      {view.node}
      <OtherArguments value={value} shows={view.shows} />
    </div>
  )
}

type DiffContent = Extract<ToolCallContent, { type: "diff" }>

function ToolDiff({
  content,
  complete
}: {
  readonly content: DiffContent
  readonly complete: boolean
}) {
  return (
    <div className="space-y-2">
      <ul aria-label="Changed paths" className="space-y-1 text-xs">
        {content.changes.map((change, index) => (
          <li key={index} className="whitespace-pre-wrap wrap-anywhere">
            {words(change.operation)}{" "}
            {"oldPath" in change && typeof change.oldPath === "string" && <>{change.oldPath} → </>}
            {"path" in change && typeof change.path === "string" ? change.path : ""}
          </li>
        ))}
      </ul>
      {content.patch &&
        (complete && content.patch.format === "git_patch" ? (
          <Suspense fallback={<RawText>{content.patch.text}</RawText>}>
            <LazyPatch patch={content.patch.text} />
          </Suspense>
        ) : (
          <RawText>{content.patch.text}</RawText>
        ))}
    </div>
  )
}

export function ToolContents({
  content,
  complete
}: {
  readonly content: readonly ToolCallContent[]
  readonly complete: boolean
}) {
  return content.map((part, index) => {
    switch (part.type) {
      case "diff":
        return <ToolDiff key={index} content={part} complete={complete} />
      case "content":
        return part.content.type === "text" ? (
          <RawText key={index}>{part.content.text}</RawText>
        ) : (
          <PlainContent key={index} block={part.content} />
        )
      case "unknown":
        return (
          <p key={index} className="text-xs text-muted-foreground">
            Unsupported tool output ({part.raw.type})
          </p>
        )
    }
  })
}

export function ToolCard({ call }: { readonly call: ToolCallEntry }) {
  const [expanded, setExpanded] = useState(false)
  const { rawOutput } = call
  const exitCode =
    rawOutput &&
    typeof rawOutput === "object" &&
    !Array.isArray(rawOutput) &&
    "exitCode" in rawOutput &&
    typeof rawOutput.exitCode === "number"
      ? rawOutput.exitCode
      : undefined
  const output = raw(rawOutput)
  const repeatedOutput = call.content.some(
    (part) =>
      part.type === "content" && part.content.type === "text" && part.content.text === output
  )
  const kind = words(call.kind ?? "Tool")
  const title = call.title ?? call.name ?? kind
  const status = call.status === undefined ? undefined : words(call.status)
  const complete =
    call.status === "completed" || call.status === "failed" || call.status === "cancelled"
  const hasDetails =
    raw(call.rawInput) !== undefined ||
    call.content.length > 0 ||
    output !== undefined ||
    Boolean(call.locations?.length)
  const label = (
    <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 align-middle">
      <span className="text-xs text-muted-foreground">{kind}</span>
      {title !== kind && (
        <span className="font-medium whitespace-pre-wrap wrap-anywhere">{title}</span>
      )}
      {status && (
        <span
          className={cn(
            "text-xs",
            call.status === "failed" ? "text-destructive" : "text-muted-foreground"
          )}
        >
          {status}
        </span>
      )}
    </span>
  )
  const className = "rounded-md border bg-card px-3 py-2 text-sm"
  if (!hasDetails) return <div className={className}>{label}</div>
  return (
    <details className={className} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer">{label}</summary>
      {expanded && (
        <div className="space-y-2 pt-2">
          <ToolInput
            value={call.rawInput}
            name={call.name}
            hasDiff={call.content.some(showsPatch)}
          />
          {call.locations?.length ? (
            <ul aria-label="Tool locations" className="text-xs text-muted-foreground">
              {call.locations.map(({ path, line }, index) => (
                <li key={index} className="whitespace-pre-wrap wrap-anywhere">
                  {path}
                  {line === undefined ? "" : `:${line}`}
                </li>
              ))}
            </ul>
          ) : null}
          <ToolContents content={call.content} complete={complete} />
          {exitCode !== undefined ? (
            <p className="text-xs text-muted-foreground">Exit code {exitCode}</p>
          ) : (
            output !== undefined && !repeatedOutput && <RawText>{output}</RawText>
          )}
        </div>
      )}
    </details>
  )
}
