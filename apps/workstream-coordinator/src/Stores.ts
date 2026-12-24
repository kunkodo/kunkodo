import { Layer } from "effect"
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { EventStore } from "./EventStore.ts"
import { MachineConnections } from "./MachineConnections.ts"
import { TeamStore } from "./TeamStore.ts"
import { TranscriptStore } from "./TranscriptStore.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamTransfer } from "./WorkstreamTransfer.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

/**
 * The Coordinator's stores, its change log and the live feed of it. Needs a
 * migrated `SqlClient`, and the Jira sites (`JiraSites`) it recognises
 * addresses at.
 */
export const StoresLive = Layer.mergeAll(
  WorkstreamStore.layer,
  EventStore.layer,
  WorkflowStore.layer,
  TeamStore.layer,
  WorkstreamTransfer.layer
).pipe(
  Layer.provideMerge(TranscriptStore.layer),
  Layer.provideMerge(ChangeFeed.layer),
  Layer.provideMerge(ChangeLog.layer),
  Layer.provideMerge(IdGenerator.layer),
  Layer.provideMerge(MachineConnections.layer)
)
