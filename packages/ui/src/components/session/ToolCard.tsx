import type { ToolCallEntry } from "@kunkodo/client"
import type { ContentBlock, ToolCallContent, ToolCallUpdate } from "@kunkodo/protocol"
import { cn } from "cn"
import { words } from "../../lib/transcript.ts"
import { lazy, Suspense, useState } from "react"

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
  if (typeof value === "object" && !Array.isArray(value)) {
    if ("command" in value && typeof value.command === "string") {
      const cwd = "cwd" in value && typeof value.cwd === "string" ? value.cwd : undefined
      return (
        <div className="space-y-1">
          <p className="text-xs wrap-anywhere text-muted-foreground">
            Command{cwd ? ` in ${cwd}` : ""}
          </p>
          <RawText>{value.command}</RawText>
        </div>
      )
    }
    if (hasDiff && (name === "Edit" || name === "Write" || name === "apply_patch")) return null
    if (
      (name === "Edit" || name === "Write") &&
      "file_path" in value &&
      typeof value.file_path === "string"
    ) {
      const before =
        "old_string" in value && typeof value.old_string === "string" ? value.old_string : undefined
      const candidate =
        name === "Write" && "content" in value
          ? value.content
          : "new_string" in value
            ? value.new_string
            : undefined
      if (typeof candidate === "string") {
        return (
          <div className="space-y-2">
            <p className="font-medium wrap-anywhere">{value.file_path}</p>
            {"replace_all" in value && value.replace_all === true && (
              <p>Replace all occurrences.</p>
            )}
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
  }
  return <RawText>{raw(value) ?? ""}</RawText>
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
          <li key={index} className="wrap-anywhere">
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
      {title !== kind && <span className="font-medium wrap-anywhere">{title}</span>}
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
            hasDiff={call.content.some((part) => part.type === "diff")}
          />
          {call.locations?.length ? (
            <ul aria-label="Tool locations" className="text-xs text-muted-foreground">
              {call.locations.map(({ path, line }, index) => (
                <li key={index} className="wrap-anywhere">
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
