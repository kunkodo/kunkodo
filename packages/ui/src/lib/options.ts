import type { AgentModel, AgentOptions } from "@kunkodo/protocol"

// What the engineer reads for the modes and models of an agent: their names
// from `GetAgentOptions`, never the ids the wire carries, except for one the
// agent no longer lists.

/** The model a session gets when it names none, where the agent says which (`isDefault`). */
export const defaultModel = (options: AgentOptions | undefined): AgentModel | undefined =>
  options?.models.find((model) => model.isDefault === true)

/**
 * The one label for "no model named": "Default", and which model that is where
 * the agent says, as "Default (GPT-5.5 Codex)".
 */
export const defaultModelLabel = (options: AgentOptions | undefined): string => {
  const model = defaultModel(options)
  return model === undefined ? "Default" : `Default (${model.name})`
}

/** A mode's name, or its id while the agent's modes are unknown. */
export const modeName = (options: AgentOptions | undefined, id: string): string =>
  options?.modes.find((mode) => mode.id === id)?.name ?? id

/** A model's name; no model is the default (`defaultModelLabel`). */
export const modelName = (options: AgentOptions | undefined, id: string | undefined): string =>
  id === undefined
    ? defaultModelLabel(options)
    : (options?.models.find((model) => model.id === id)?.name ?? id)

/** The name of a value of a session's config, for `describeError`'s refusals. */
export const configValueName =
  (options: AgentOptions | undefined) =>
  (configId: string, value: string): string =>
    configId === "mode"
      ? modeName(options, value)
      : configId === "model"
        ? modelName(options, value)
        : value
