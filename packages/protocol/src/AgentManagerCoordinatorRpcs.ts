import { Rpc, RpcGroup } from "effect/rpc"
import { Schema } from "effect"
import { Cursor, FeedEnvelope } from "./Feed.ts"
import { HealthStatus } from "./Health.ts"

/**
 * Agent Manager ↔ Workstream Coordinator (decision 0021). The Agent Manager
 * is always the client; the Coordinator never calls it.
 *
 * `Feed` is the cursor event feed: it replays the events after
 * `afterCursor` (all of them when it is `null`), then stays open and emits
 * live ones, each as a `{ cursor, event }` envelope.
 */
export const AgentManagerCoordinatorRpcs = RpcGroup.make(
  Rpc.make("Health", { success: HealthStatus }),
  Rpc.make("Feed", {
    payload: { afterCursor: Schema.NullOr(Cursor) },
    success: FeedEnvelope,
    stream: true
  })
)
