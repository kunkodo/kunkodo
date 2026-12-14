import { Schema } from "effect"

/**
 * A position in a Coordinator event log. Cursors only grow, so a client
 * that remembers the last one it saw can resume after it (decision 0021).
 */
export const Cursor = Schema.Int.pipe(Schema.brand("Cursor"))
export type Cursor = typeof Cursor.Type

/**
 * Placeholder until the Coordinator's real events exist. Replace it with a
 * `Schema.Union` of tagged event structs.
 */
export const FeedEvent = Schema.TaggedStruct("Placeholder", {})
export type FeedEvent = typeof FeedEvent.Type

/** One event in the feed, with the cursor to resume after it. */
export const FeedEnvelope = Schema.Struct({
  cursor: Cursor,
  event: FeedEvent
})
export type FeedEnvelope = typeof FeedEnvelope.Type
