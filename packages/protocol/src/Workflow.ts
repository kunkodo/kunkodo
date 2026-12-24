import { Option, Schema } from "effect"
import { unknownTypeOrField } from "./Extensible.ts"
import { WorkflowId } from "./Ids.ts"
import { DisplayName, Timestamp } from "./Session.ts"
import { WorkflowDefinition } from "./WorkflowDefinition.ts"
import {
  Author,
  EntrySessionStamp,
  NamedMember,
  wellFormed,
  WorkflowVersionNumber
} from "./Workstream.ts"

// The library of workflows, as the Coordinator keeps it (workflows 0002, 0008).

/**
 * A workflow in the library, as it is now. Its name is its latest version's,
 * and no other workflow has it.
 */
export const Workflow = Schema.Struct({
  id: WorkflowId,
  name: DisplayName.check(wellFormed),
  latestVersion: WorkflowVersionNumber,
  createdAt: Timestamp,
  updatedAt: Timestamp
})
export type Workflow = typeof Workflow.Type

/**
 * What two workflows' names are compared by: in lower case after NFC
 * normalisation, not folded, so a few that Unicode folds together stay two
 * (0008).
 */
export const workflowNameKey = (name: string) => name.normalize("NFC").toLowerCase()

const DataWorkflowBody = Schema.Struct({
  type: Schema.Literal("data"),
  definition: WorkflowDefinition
})

/**
 * What a version is: data. Open, so that a workflow written as code can stand
 * beside it (0002): a client that does not know it reads `unknown`, as it does
 * a definition with a field of its own that a later version adds.
 */
export const WorkflowBody = Schema.Union([unknownTypeOrField([DataWorkflowBody]), DataWorkflowBody])
export type WorkflowBody = typeof WorkflowBody.Type

const SavedDefinition = Schema.StructWithRest(
  Schema.Struct({ name: Schema.String, trigger: Schema.Json, steps: Schema.Array(Schema.Json) }),
  [Schema.JsonObject]
)
const encodeBody = Schema.encodeOption(WorkflowBody)
const readSaved = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("data"), definition: SavedDefinition }),
  { onExcessProperty: "error" }
)

/**
 * A version's definition just as it was saved, with whatever this build does
 * not know in it: for a reader that passes it on, or refuses it by name. None
 * for a version of another kind, or with more to it than a definition.
 */
export const savedDefinition = (body: WorkflowBody) =>
  Option.map(Option.flatMap(encodeBody(body), readSaved), ({ definition }) => definition)

/**
 * One version of a workflow, which never changes. `author` is the agent that
 * wrote it and `session` its session and turn, both stamped by the Agent
 * Manager as on an entry: `session.unvouchedEvent` says that the turn held an
 * event from an author nobody vouches for, which the engineer should know
 * before enabling it. `member` is whose session it was: the member of the
 * machine it is on (team-coordinator 0007), which a version from before 0.9.0
 * does not say.
 */
export const WorkflowVersion = Schema.Struct({
  workflowId: WorkflowId,
  version: WorkflowVersionNumber,
  author: Author,
  member: Schema.optionalKey(NamedMember),
  session: EntrySessionStamp,
  createdAt: Timestamp,
  body: WorkflowBody
})
export type WorkflowVersion = typeof WorkflowVersion.Type
