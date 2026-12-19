import { Layer } from "effect"
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

/**
 * The Coordinator's store, its change log and the live feed of it. Needs a
 * migrated `SqlClient`.
 */
export const StoresLive = WorkstreamStore.layer.pipe(
  Layer.provideMerge(ChangeFeed.layer),
  Layer.provideMerge(ChangeLog.layer),
  Layer.provideMerge(IdGenerator.layer)
)
