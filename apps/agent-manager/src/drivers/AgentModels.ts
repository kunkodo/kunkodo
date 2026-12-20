import type { AgentModel } from "@kunkodo/protocol"

/** The most of a description that is passed on. A picker shows a line or two. */
export const maxDescription = 200

/**
 * The start of a text that is too long, with an ellipsis, in `maxDescription`
 * UTF-16 code units. A character outside the BMP is two of them, and is not
 * split.
 */
const cut = (text: string) => {
  const start = text.slice(0, maxDescription - 1)
  const whole = /[\uD800-\uDBFF]$/.test(start) ? start.slice(0, -1) : start
  return `${whole.trimEnd()}…`
}

/** What an agent's CLI lists of one model, as far as a driver reads it. */
export interface ListedModel {
  /** What a session's config takes for this model. */
  readonly id: string
  readonly displayName?: string | null | undefined
  readonly description?: string | null | undefined
  readonly isDefault?: boolean | null | undefined
}

/**
 * A model as a client is shown it. Other texts of a CLI never reach a client,
 * since they can name the account. Of a model, these do:
 *
 * - The id and the display name, as they are. They are the engineer's own
 *   configuration, and can hold as much: a model of a cloud provider is named
 *   by an ARN, with the account's number in it. Without the id the model cannot
 *   be chosen, and both go only to the clients of the engineer's own Agent
 *   Manager.
 * - The description, from the field that the CLI's catalogue has for its own
 *   picker, and no more of it than a picker shows.
 *
 * Nothing else of an entry is read.
 */
export function offeredModel({ id, displayName, description, isDefault }: ListedModel) {
  const said = description?.trim() ?? ""
  const model: AgentModel = {
    id,
    name: displayName?.trim() || id,
    ...(said ? { description: said.length > maxDescription ? cut(said) : said } : {}),
    ...(isDefault ? { isDefault } : {})
  }
  return model
}
