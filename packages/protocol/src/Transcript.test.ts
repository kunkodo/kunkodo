import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { SessionId } from "./Ids.ts"
import {
  maxTranscriptBatch,
  maxTranscriptBatchBytes,
  transcriptBatchBytes,
  maxTranscriptUpdateBytes,
  TranscriptUpdate,
  UploadTranscriptInput
} from "./Transcript.ts"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"

const sessionId = SessionId.make("01960000-1111-7111-8111-111111111112")

it.effect("round-trips future transcript updates and their cut marker", () =>
  Effect.gen(function* () {
    const wire = {
      cursor: 1,
      timestamp: 1,
      cut: 200,
      update: { sessionUpdate: "a_future_update", data: ["kept"] }
    }
    const decoded = yield* Schema.decodeEffect(TranscriptUpdate)(wire)
    yield* assertRoundTrip(TranscriptUpdate, decoded)
    assert.deepStrictEqual(yield* Schema.encodeEffect(TranscriptUpdate)(decoded), wire)
  })
)

it.effect("bounds a batch by count and UTF-8 bytes per update, including JSON escapes", () =>
  Effect.gen(function* () {
    const json = JSON.stringify({
      sessionUpdate: "notice",
      severity: "warning",
      title: "A",
      description: '🧪"\\'.repeat(maxTranscriptUpdateBytes / 128)
    })
    const entry = { cursor: 1, timestamp: 1, updateJson: json, cut: null }
    const updates = Array.from({ length: maxTranscriptBatch }, (_, i) => ({
      ...entry,
      cursor: i + 1
    }))
    const maxBatch = yield* Schema.decodeUnknownEffect(UploadTranscriptInput)({
      sessionId,
      updates
    })
    yield* assertRoundTrip(UploadTranscriptInput, maxBatch)
    assert.isAtMost(transcriptBatchBytes(maxBatch.updates), maxTranscriptBatchBytes)
    yield* assertRejected(UploadTranscriptInput, { sessionId, updates: [...updates, entry] })
    yield* assertRejected(UploadTranscriptInput, { sessionId, updates: [] })
    const full = JSON.stringify('🧪"\\'.repeat(maxTranscriptUpdateBytes / 16))
    yield* assertRejected(UploadTranscriptInput, {
      sessionId,
      updates: updates.map((update) => ({ ...update, updateJson: full }))
    })
    yield* assertRejected(UploadTranscriptInput, {
      sessionId,
      updates: [{ ...entry, updateJson: "🧪".repeat(maxTranscriptUpdateBytes / 4 + 1) }]
    })
  })
)
