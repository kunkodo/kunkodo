import { Schema } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { ToolCallId } from "./Ids.ts"
import { AbsolutePath } from "./Session.ts"

// ACP schema-v2.0.0-beta.7, limited to the capabilities in decision 0007.
const KnownBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("resource_link"),
    name: Schema.NonEmptyString,
    uri: Schema.NonEmptyString,
    mimeType: Schema.optionalKey(Schema.NonEmptyString)
  })
])
export const ContentBlock = Schema.Union([
  KnownBlock,
  unknownType(KnownBlock.members.map((block) => block.fields.type.literal))
])
export type ContentBlock = typeof ContentBlock.Type

// Prompt input is limited to the blocks the drivers support. Replay can
// include blocks from newer drivers, even in historical user messages.
export const Prompt = Schema.NonEmptyArray(KnownBlock).check(
  Schema.makeFilter(
    (blocks) =>
      blocks.some((block) => block.type !== "text" || block.text.length > 0) ||
      "A prompt needs a resource or non-empty text"
  )
)
export type Prompt = typeof Prompt.Type

// ACP beta.7 diffs describe paths and operations even without patch text.
const meta = Schema.optionalKey(Schema.NullOr(Schema.JsonObject))
const changeFields = {
  path: AbsolutePath,
  fileType: Schema.optionalKey(Schema.NullOr(openEnum(["text", "binary", "directory", "symlink"]))),
  mimeType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  _meta: meta
}
const singlePath = Schema.Literals(["add", "delete", "modify"])
const pair = Schema.Literals(["move", "copy"])
const knownOperations = new Set<string>([...singlePath.literals, ...pair.literals])
const DiffChange = Schema.Union([
  Schema.Struct({ operation: singlePath, ...changeFields }),
  Schema.Struct({ operation: pair, oldPath: AbsolutePath, ...changeFields }),
  Schema.StructWithRest(
    Schema.Struct({
      operation: Schema.String.check(
        Schema.makeFilter((operation) => !knownOperations.has(operation))
      )
    }),
    [Schema.JsonObject]
  )
])
const DiffPatch = Schema.Struct({
  format: openEnum(["git_patch"]),
  text: Schema.String,
  _meta: meta
})
const KnownToolContent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("content"), content: ContentBlock }),
  Schema.Struct({
    type: Schema.Literal("diff"),
    changes: Schema.NonEmptyArray(DiffChange),
    patch: Schema.optionalKey(Schema.NullOr(DiffPatch)),
    _meta: meta
  })
])
export const ToolCallContent = Schema.Union([
  KnownToolContent,
  unknownType(KnownToolContent.members.map((item) => item.fields.type.literal))
])
export type ToolCallContent = typeof ToolCallContent.Type

export const ToolKind = openEnum([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other"
])
export type ToolKind = typeof ToolKind.Type

export const ToolCallStatus = openEnum([
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled"
])
export type ToolCallStatus = typeof ToolCallStatus.Type

// An omitted key leaves the field alone, null clears it, a value replaces it.
// Json already includes null.
export const ToolCallUpdate = Schema.Struct({
  toolCallId: ToolCallId,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(Schema.NullOr(ToolKind)),
  status: Schema.optionalKey(Schema.NullOr(ToolCallStatus)),
  content: Schema.optionalKey(Schema.NullOr(Schema.Array(ToolCallContent))),
  locations: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          path: Schema.NonEmptyString,
          line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
        })
      )
    )
  ),
  rawInput: Schema.optionalKey(Schema.Json),
  rawOutput: Schema.optionalKey(Schema.Json)
})
export type ToolCallUpdate = typeof ToolCallUpdate.Type
