import { WorkflowDefinitionInput } from "@kunkodo/protocol"
import { Option, Schema, SchemaGetter } from "effect"

const Later = Schema.Struct({ later: Schema.JsonObject })
const Pinned = Schema.Union([Later, Schema.toType(WorkflowDefinitionInput)])
export type PinnedDefinition = typeof Pinned.Type

const closed = Schema.decodeUnknownOption(WorkflowDefinitionInput, { onExcessProperty: "error" })

/**
 * The definition that an enablement or a run pins, as SQLite has it. A later
 * Agent Manager may have pinned one that says more than this build knows,
 * which `later` then keeps whole: without that part it could do more than the
 * engineer enabled, so it never runs here (workflows 0008).
 */
export const PinnedDefinition = Schema.fromJsonString(Schema.JsonObject).pipe(
  Schema.decodeTo(Pinned, {
    decode: SchemaGetter.transform((stored) =>
      Option.getOrElse(closed(stored), () => ({ later: stored }))
    ),
    encode: SchemaGetter.transform((pinned) => ("later" in pinned ? pinned.later : pinned))
  })
)

/** Why a workflow with a definition from a later version does not run here. */
export const laterDefinition =
  "This version uses features that this Agent Manager does not know. Update Kunkodo to run it."

const EventTrigger = Schema.Struct({ trigger: Schema.Struct({ type: Schema.Literal("event") }) })

/** Whether its enablement subscribes at the Coordinator, which reads what the trigger says. */
export const followsEvents = (pinned: PinnedDefinition) =>
  Schema.is(EventTrigger)("later" in pinned ? pinned.later : pinned)
