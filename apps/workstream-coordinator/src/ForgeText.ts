import { ForgeLogin, type KnownForgeCheckState, maxTextLength } from "@kunkodo/protocol"
import { Schema } from "effect"

// What the forge adapters share: the shapes they read from any forge's
// answers, and how they fit them to what the Coordinator keeps.

/** A user as a forge names one. */
export const ForgeUser = Schema.Struct({ login: ForgeLogin })

/** A comment's id: a positive whole number, which the adapter writes into its address. */
export const CommentNumber = Schema.Int.check(Schema.isGreaterThan(0))

/** A time as a forge writes it, ISO 8601. */
export const ForgeTime = Schema.String.check(
  Schema.makeFilter((text: string) => !Number.isNaN(Date.parse(text)) || "Expected a date")
)

/**
 * Text from a forge as the Coordinator keeps it: well formed, with no NUL,
 * and cut to `max` UTF-16 code units.
 */
export const fitText = (text: string, max: number = maxTextLength) =>
  text.replaceAll("\u0000", "").toWellFormed().slice(0, max).toWellFormed()

/** A commit message's first line: what a commit's title is. */
export const firstLine = (message: string) => fitText(message.split("\n", 1)[0] ?? "", 1000)

const checkRank: Record<KnownForgeCheckState, number> = {
  failure: 3,
  error: 2,
  pending: 1,
  success: 0
}

/**
 * The combined state of a commit's checks (events-integrations 0010): the
 * worst of them, failure before error before pending before success, or none
 * when it has none. Its actor is the one actor of the checks in that state,
 * when they have one alone; otherwise none.
 */
export const combineChecks = (
  checks: ReadonlyArray<{ readonly state: KnownForgeCheckState; readonly by?: string }>
) => {
  let worst: KnownForgeCheckState | undefined
  for (const { state } of checks) {
    if (worst === undefined || checkRank[state] > checkRank[worst]) worst = state
  }
  if (worst === undefined) return undefined
  const actors = new Set(checks.filter(({ state }) => state === worst).map(({ by }) => by))
  const [only] = actors
  return { state: worst, by: actors.size === 1 ? only : undefined }
}
