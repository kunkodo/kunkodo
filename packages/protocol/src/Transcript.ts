import { Schema } from "effect"
import { SessionId } from "./Ids.ts"
import { SessionUpdateEnvelope, SessionUpdateRange } from "./SessionUpdate.ts"

export const maxTranscriptUpdateBytes = 64 * 1024
export const maxTranscriptBatch = 16
export const transcriptSessionPageSize = 64

const utf8 = new TextEncoder()
const cursor = SessionUpdateEnvelope.fields.cursor
const cut = Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))

export const TranscriptUpdate = Schema.Struct({ ...SessionUpdateEnvelope.fields, cut })
export type TranscriptUpdate = typeof TranscriptUpdate.Type

// Size of the UTF-8 JSON before it is escaped into the outer RPC. Even if every
// byte needs escaping, a full batch fits well within the 16 MiB socket bound.
export const UploadTranscriptUpdate = Schema.Struct({
  cursor,
  timestamp: SessionUpdateEnvelope.fields.timestamp,
  updateJson: Schema.String.check(
    Schema.makeFilter(
      (json) =>
        (json.length <= maxTranscriptUpdateBytes &&
          utf8.encode(json).byteLength <= maxTranscriptUpdateBytes) ||
        "Transcript update exceeds its byte limit"
    )
  ),
  cut
})
export type UploadTranscriptUpdate = typeof UploadTranscriptUpdate.Type

export const UploadTranscriptInput = Schema.Struct({
  sessionId: SessionId,
  updates: Schema.NonEmptyArray(UploadTranscriptUpdate).check(
    Schema.isMaxLength(maxTranscriptBatch)
  )
})
export type UploadTranscriptInput = typeof UploadTranscriptInput.Type

export const TranscriptRange = Schema.Struct({
  sessionId: SessionId,
  ...SessionUpdateRange.fields
})
export type TranscriptRange = typeof TranscriptRange.Type

export const TranscriptPage = Schema.Struct({
  updates: Schema.Array(TranscriptUpdate),
  headCursor: Schema.Natural
})
export type TranscriptPage = typeof TranscriptPage.Type

export const TranscriptSession = Schema.Struct({
  sessionId: SessionId,
  headCursor: Schema.Natural
})
export type TranscriptSession = typeof TranscriptSession.Type

export class InvalidTranscriptBatch extends Schema.TaggedError<
  InvalidTranscriptBatch,
  { readonly brand: unique symbol }
>()("InvalidTranscriptBatch", {
  reason: Schema.Literals(["invalid_update", "cursor_gap"])
}) {}
