import type { Schema } from "effect"
import { createHash } from "node:crypto"

/**
 * An id of ours for a message or a tool call of the CLI's: the same one each
 * time, also after a restart, and it does not say what the CLI's was.
 */
export const ownId = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32)

const hidden = "[session]"
// A shorter start of an id says nothing, and can be the end of a word.
const tellingStart = 8

/**
 * The CLI's own ids for one session. They stay inside the Agent Manager
 * (decision 0007), but an agent meets them all the time: in the paths of its
 * transcript and scratch files, for example. So everything a driver reports
 * goes through here.
 */
export class NativeIds {
  private readonly ids = new Set<string>()

  add(id: string) {
    this.ids.add(id)
  }

  text(value: string) {
    for (const id of this.ids) value = value.replaceAll(id, hidden)
    return value
  }

  json(value: Schema.Json): Schema.Json {
    if (typeof value === "string") return this.text(value)
    if (!value || typeof value !== "object") return value
    if (Array.isArray(value)) return value.map((item) => this.json(item))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [this.text(key), this.json(item)])
    )
  }

  /**
   * For text that arrives in pieces. The second part is an end that could be
   * the start of an id: put it before the next piece.
   */
  stream(value: string): readonly [safe: string, held: string] {
    const safe = this.text(value)
    let held = 0
    for (const id of this.ids)
      for (let size = Math.min(id.length - 1, safe.length); size > held; size--)
        if (safe.endsWith(id.slice(0, size))) held = size
    return [safe.slice(0, safe.length - held), safe.slice(safe.length - held)]
  }

  /** What was held back, once no more pieces come. */
  rest(held: string) {
    return held.length < tellingStart ? held : hidden
  }
}
