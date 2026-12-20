import { Schema, SchemaGetter } from "effect"
import { futureTag, openEnum } from "./Extensible.ts"
import { EntryId, ProjectId, SessionId, WorkstreamId } from "./Ids.ts"

/** All protocol timestamps are Unix milliseconds. */
export const Timestamp = Schema.Natural

// Agent Managers run on macOS and Linux. Canonicalization happens on the host.
export const AbsolutePath = Schema.String.check(Schema.isPattern(/^\//))

// What a person calls a project or a session. Unpaired surrogates are rejected:
// UTF-8 cannot hold them, so a TEXT column and the JSON in the log would differ.
export const DisplayName = Schema.NonEmptyString.check(Schema.isPattern(/^[^\uD800-\uDFFF]*$/u))

export const Project = Schema.Struct({
  id: ProjectId,
  name: DisplayName,
  path: Schema.NonEmptyString,
  createdAt: Timestamp,
  removedAt: Schema.optionalKey(Timestamp)
})
export type Project = typeof Project.Type

// Open: a client lists the sessions of an agent it has never heard of.
export const AgentKind = openEnum(["claude", "codex"])
export type AgentKind = typeof AgentKind.Type

// Only expose the account plan, never credentials or account identifiers.
export const AgentStatus = Schema.Union([
  Schema.Struct({
    found: Schema.Literal(false),
    requiredVersion: Schema.NonEmptyString,
    loggedIn: Schema.Literal(false)
  }),
  Schema.Struct({
    found: Schema.Literal(true),
    path: AbsolutePath,
    version: Schema.NonEmptyString,
    requiredVersion: Schema.NonEmptyString,
    loggedIn: Schema.Boolean,
    plan: Schema.optionalKey(Schema.NonEmptyString)
  })
])
export type AgentStatus = typeof AgentStatus.Type

/**
 * A permission mode an agent offers. The id is what a session's config holds:
 * a free string, so that a client can show the mode of an agent, or of a
 * version of one, that it has never heard of.
 */
export const AgentMode = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  // Whether the agent can then do, without asking the engineer, something
  // that it asks about in its standard mode. In doubt it is true. A client says
  // so before such a mode is chosen, for a session or as the default.
  loosens: Schema.Boolean
})
export type AgentMode = typeof AgentMode.Type

/**
 * A model an agent offers. The id is what a session's config holds, and with
 * the name it is passed on as the agent has it: both are the engineer's own
 * configuration, and can name their account, as the ARN of a model at a cloud
 * provider does. The description is a line of the agent's own catalogue, cut
 * short. See `AGENTS.md`.
 */
export const AgentModel = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  // The one the agent uses for a session without a model, where it says.
  isDefault: Schema.optionalKey(Schema.Boolean)
})
export type AgentModel = typeof AgentModel.Type

/**
 * What can be chosen for a session of an agent. Lists to pick from, not
 * limits: a config takes any string, and the agent has the last word.
 */
export const AgentOptions = Schema.Struct({
  modes: Schema.Array(AgentMode),
  models: Schema.Array(AgentModel),
  // `fallback`: the agent could not be asked, so these are the names that it
  // is known to take. The list can be empty: then only its own default is sure.
  modelsFrom: openEnum(["agent", "fallback"])
})
export type AgentOptions = typeof AgentOptions.Type

/** What a new session of an agent gets when its creator does not say. */
export const AgentDefaults = Schema.Struct({
  // The engineer's own choice, or the agent's standard mode.
  mode: Schema.NonEmptyString,
  // The agent's standard mode, which a session gets without such a choice.
  standardMode: Schema.NonEmptyString
})
export type AgentDefaults = typeof AgentDefaults.Type

export const SessionState = openEnum(["idle", "running", "requires_action"])
export type SessionState = typeof SessionState.Type

export const ConfigId = Schema.Literals(["model", "mode"])
export type ConfigId = typeof ConfigId.Type

export const SessionConfig = Schema.Struct({
  model: Schema.optionalKey(Schema.NonEmptyString),
  mode: Schema.NonEmptyString
})
export type SessionConfig = typeof SessionConfig.Type

/** checkout.path is the session's working folder, retained even after removal. */
export const KnownCheckout = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("worktree"),
    path: Schema.NonEmptyString,
    branch: Schema.NonEmptyString,
    removed: Schema.Boolean
  }),
  Schema.Struct({ type: Schema.Literal("shared"), path: Schema.NonEmptyString })
])
export type KnownCheckout = typeof KnownCheckout.Type

// Of whatever type, a checkout has a folder.
const FutureCheckout = Schema.StructWithRest(
  Schema.Struct({
    type: futureTag(KnownCheckout.members.map((checkout) => checkout.fields.type.literal)),
    path: Schema.NonEmptyString
  }),
  [Schema.JsonObject]
)
const UnknownCheckout = Schema.Struct({
  type: Schema.Literal("unknown"),
  path: Schema.NonEmptyString,
  raw: FutureCheckout
})
export const Checkout = Schema.Union([
  ...KnownCheckout.members,
  FutureCheckout.pipe(
    Schema.decodeTo(UnknownCheckout, {
      decode: SchemaGetter.transform((raw): typeof UnknownCheckout.Type => ({
        type: "unknown",
        path: raw.path,
        raw
      })),
      encode: SchemaGetter.transform(({ raw }) => raw)
    })
  )
])
export type Checkout = typeof Checkout.Type

/** A session's turns are numbered from one, in dispatch order. */
export const Turn = Schema.Int.check(Schema.isGreaterThan(0))

/** The turn and workstream a checker reads, or the report for a historical checker. */
export const SessionChecker = Schema.Struct({
  reportId: Schema.optionalKey(EntryId),
  turn: Schema.optionalKey(Turn),
  reportingSessionId: SessionId,
  workstreamId: WorkstreamId
})
export type SessionChecker = typeof SessionChecker.Type

/** Public session metadata. Driver-specific resume ids stay in the Agent Manager. */
export const Session = Schema.Struct({
  id: SessionId,
  projectId: ProjectId,
  agent: AgentKind,
  title: Schema.optionalKey(DisplayName),
  checkout: Checkout,
  state: SessionState,
  // Closing is terminal. Idle shutdown leaves the session open for resume.
  closedAt: Schema.optionalKey(Timestamp),
  // Last committed update at the time of this snapshot, or zero for an empty log.
  headCursor: Schema.Natural,
  config: SessionConfig,
  // Only on a checker session, which an older client lists as any other.
  checker: Schema.optionalKey(SessionChecker),
  createdAt: Timestamp,
  updatedAt: Timestamp
})
export type Session = typeof Session.Type
