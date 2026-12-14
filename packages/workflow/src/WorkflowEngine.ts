import { type Config, Layer } from "effect"
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster"
import { Digest } from "effect/crypto"
import type { SqlClient } from "effect/sql"
import type { WorkflowEngine } from "effect/workflow"

/**
 * Effect's durable workflow engine, set up the way decision 0023 says:
 * `ClusterWorkflowEngine` on a `SingleRunner`, with the engine's message
 * log stored through whichever `SqlClient` the app provides (the Agent
 * Manager's SQLite file).
 *
 * Building the layer creates the engine's `cluster_*` tables if needed.
 * They are the engine's internal log, with a schema Effect owns: never
 * query them. Read the projection table instead (0023).
 *
 * Sharding settings come from the environment through `Config` (see
 * `ShardingConfig.layerFromEnv`); the defaults suit a single process.
 */
export const layer: Layer.Layer<
  WorkflowEngine.WorkflowEngine,
  Config.ConfigError,
  SqlClient.SqlClient
> = ClusterWorkflowEngine.layer.pipe(
  Layer.provide(SingleRunner.layer().pipe(Layer.provide(Digest.layerWebCrypto)))
)
