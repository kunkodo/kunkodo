import { Schema } from "effect"
import { AgentKind } from "./Session.ts"

// The checker's settings (decision-review 0003): the engineer's, kept by the
// Agent Manager beside the default modes of its agents.

/** The most UTF-16 code units in the checker's rules. */
export const maxCheckerRulesLength = 10_000

// UTF-8 cannot hold an unpaired surrogate, as for every text that is stored.
const CheckerRules = Schema.String.check(
  Schema.isPattern(/^[^\uD800-\uDFFF]*$/u),
  Schema.isMaxLength(maxCheckerRulesLength)
)

const CheckerModel = Schema.NonEmptyString.check(Schema.isPattern(/^[^\uD800-\uDFFF]*$/u))

/**
 * Whether a checker runs at each report, on which agent and model, and the
 * engineer's rules for it in their own words. Without an agent, the checker
 * runs on the reporting session's agent; without a model, on that session's
 * model when it is the same agent, and on the agent's own default otherwise.
 */
export const CheckerSettings = Schema.Struct({
  enabled: Schema.Boolean,
  agent: Schema.optionalKey(AgentKind),
  model: Schema.optionalKey(CheckerModel),
  rules: CheckerRules
})
export type CheckerSettings = typeof CheckerSettings.Type

/**
 * What the engineer changed, and only that. `null` takes the agent or the
 * model back to the reporting session's. A model changed without the agent
 * says which agent it was chosen for (`expectedAgent`): it is refused with
 * `CheckerAgentChanged` when the stored agent is another, checked in the same
 * transaction as the write (decision-review 0024). An older client omits it.
 */
export const CheckerSettingsChange = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  agent: Schema.optionalKey(Schema.NullOr(AgentKind)),
  model: Schema.optionalKey(Schema.NullOr(CheckerModel)),
  rules: Schema.optionalKey(CheckerRules),
  expectedAgent: Schema.optionalKey(AgentKind)
})
export type CheckerSettingsChange = typeof CheckerSettingsChange.Type
