import { Schema } from "effect"

// How much Kunkodo's tools answer with, and what they show in place of what is
// longer (workflows 0014, 0024).

/**
 * The most a tool answers with, in bytes of UTF-8 as JSON. Codex 0.178.0 cuts
 * the middle out of an answer over 12,000, its own first lines included
 * (0014), and Claude Code saves one over 50,000 characters to a file.
 */
export const maxAnswerBytes = 11_000
export const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
export const fits = (value: unknown) => bytesOf(value) <= maxAnswerBytes

export type Json = Schema.Json
export const isObject = (value: Json | undefined): value is Schema.JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** How much of a text an outline shows. */
export const outlinedText = 200
/** The most bytes of one step or entry in an outline: one with many long labels passes it. */
export const maxOutlined = 4000

/** The start of a text, never half of a character. */
export const startOf = (text: string, length: number) =>
  text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "")

/** The start of a text, and how long it is. */
export const cutText = (text: string) => ({ cut: startOf(text, outlinedText), length: text.length })

/**
 * The value with each long text in it cut to its start and its length, and
 * each list to its first `maxItems`, with how many more there are.
 */
export const outline = (value: Json, maxItems = Infinity): Json => {
  if (typeof value === "string") return value.length > outlinedText ? cutText(value) : value
  if (Array.isArray(value)) {
    const shown = value.slice(0, maxItems).map((item) => outline(item, maxItems))
    const more = value.length - shown.length
    return more === 0 ? shown : [...shown, { more }]
  }
  return isObject(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, field]) => [key, outline(field, maxItems)])
      )
    : value
}

/** A part of a text too long for one answer, in UTF-16 units. */
export const TextPart = Schema.Struct({
  from: Schema.Natural,
  part: Schema.String,
  length: Schema.Natural,
  next: Schema.optionalKey(Schema.Natural)
})

/**
 * The part of a text from `from` on that fits in `room` bytes of JSON: `next`
 * is where the following part begins, missing on the last.
 */
export const textPart = (text: string, from: number, room: number): typeof TextPart.Type => {
  let left = room - bytesOf({ from, part: "", length: text.length, next: text.length })
  let end = from
  for (const character of text.slice(from)) {
    // Its bytes in JSON, without the quotes around it.
    left -= bytesOf(character) - 2
    if (left < 0) break
    end += character.length
  }
  return {
    from,
    part: text.slice(from, end),
    length: text.length,
    ...(end < text.length ? { next: end } : {})
  }
}
