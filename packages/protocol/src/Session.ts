import { Schema } from "effect"
import { ProjectId, SessionId } from "./Ids.ts"

/** All protocol timestamps are Unix milliseconds. */
export const Timestamp = Schema.Natural

export const Project = Schema.Struct({
  id: ProjectId,
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  createdAt: Timestamp
})
export type Project = typeof Project.Type

export const AgentKind = Schema.Literals(["claude", "codex"])
export type AgentKind = typeof AgentKind.Type

export const SessionState = Schema.Literals(["idle", "running", "requires_action"])
export type SessionState = typeof SessionState.Type

export const ConfigId = Schema.Literals(["model", "mode"])
export type ConfigId = typeof ConfigId.Type

export const SessionConfig = Schema.Struct({
  model: Schema.NonEmptyString,
  mode: Schema.NonEmptyString
})
export type SessionConfig = typeof SessionConfig.Type

/** checkout.path is the session's working folder, retained even after removal. */
export const Checkout = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("worktree"),
    path: Schema.NonEmptyString,
    branch: Schema.NonEmptyString,
    removed: Schema.Boolean
  }),
  Schema.Struct({ type: Schema.Literal("shared"), path: Schema.NonEmptyString })
])
export type Checkout = typeof Checkout.Type

/** Public session metadata. Driver-specific resume ids stay in the Agent Manager. */
export const Session = Schema.Struct({
  id: SessionId,
  projectId: ProjectId,
  agent: AgentKind,
  title: Schema.optionalKey(Schema.NonEmptyString),
  checkout: Checkout,
  state: SessionState,
  closed: Schema.Boolean,
  config: SessionConfig,
  createdAt: Timestamp,
  updatedAt: Timestamp
})
export type Session = typeof Session.Type
