import { Schema, SchemaGetter } from "effect"
import { futureTag, openEnum } from "./Extensible.ts"
import { ProjectId, SessionId } from "./Ids.ts"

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
  createdAt: Timestamp,
  updatedAt: Timestamp
})
export type Session = typeof Session.Type
