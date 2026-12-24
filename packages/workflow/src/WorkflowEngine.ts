import { Layer } from "effect"
import {
  ClusterWorkflowEngine,
  RunnerHealth,
  Runners,
  RunnerStorage,
  Sharding,
  ShardingConfig,
  SqlMessageStorage
} from "effect/cluster"
import { Digest } from "effect/crypto"

/**
 * SingleRunner's wiring with a named SQL message store. The exclusive database
 * lock makes the runner itself local to this process, so it needs no SQL locks.
 */
export const layerWithPrefix = (prefix: string) =>
  ClusterWorkflowEngine.layer.pipe(
    Layer.provide(
      Sharding.layer.pipe(
        Layer.provideMerge(Runners.layerNoop),
        Layer.provideMerge(SqlMessageStorage.layerWith({ prefix })),
        Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
        Layer.provide(ShardingConfig.layerFromEnv())
      )
    ),
    Layer.provide(Digest.layerWebCrypto)
  )

export const layer = layerWithPrefix("kunkodo_workflow")

export { WorkflowEngine as Engine } from "effect/workflow/WorkflowEngine"
