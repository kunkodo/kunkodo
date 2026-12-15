import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import { ContentBlock, ToolCallContent } from "./Content.ts"

describe("Tool call content", () => {
  it.effect("round-trips ACP beta.7 changes with and without a patch", () =>
    Effect.gen(function* () {
      const changes = [
        { operation: "add", path: "/new", fileType: "text", mimeType: "text/plain" },
        { operation: "modify", path: "/a file", fileType: "binary", _meta: { ref: 1 } },
        { operation: "delete", path: "/old", fileType: null, mimeType: null },
        { operation: "move", oldPath: "/a", path: "/b", fileType: "directory" },
        { operation: "copy", oldPath: "/c", path: "/d", fileType: "symlink" },
        { operation: "modify", path: "/other", fileType: "future" },
        { operation: "future", extra: ["value", null] }
      ] as const
      yield* assertRoundTrip(ToolCallContent, { type: "diff", changes })
      yield* assertRoundTrip(ToolCallContent, { type: "diff", changes, patch: null })
      for (const format of ["git_patch", "future"]) {
        yield* assertRoundTrip(ToolCallContent, {
          type: "diff",
          changes,
          patch: { format, text: "diff --git /a /b", _meta: null },
          _meta: { source: "agent" }
        })
      }
    })
  )

  it.effect("rejects malformed known variants on both sides of the codec", () =>
    Effect.gen(function* () {
      for (const value of [
        { type: "content" },
        { type: "diff", changes: [] },
        { type: "diff", changes: [{ operation: "modify" }] },
        { type: "diff", changes: [{ operation: "copy", path: "/file" }] },
        { type: "diff", changes: [{ operation: "add", path: "relative" }] },
        { type: "diff", changes: [{ operation: "add", path: "/file" }], patch: { text: "" } }
      ]) {
        yield* assertRejected(ToolCallContent, value)
        yield* assertEncodeRejected(ToolCallContent, value)
      }
      yield* assertEncodeRejected(ContentBlock, { type: "unknown", raw: { type: "text" } })
      yield* assertEncodeRejected(ToolCallContent, { type: "unknown", raw: { type: "diff" } })
    })
  )
})
