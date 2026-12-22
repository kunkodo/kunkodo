import type { SessionSummary, WorkflowId, WorkstreamId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { AgentManagerClient } from "./AgentManagerClient.ts"
import type { Store, WrapCollection } from "./Feed.ts"
import { hostTokensClient } from "./HostTokens.ts"
import { workflowActions } from "./WorkflowActions.ts"
import {
  sessionRun,
  workflowCollections,
  workflowRuns,
  workstreamRuns,
  type Manager,
  type ManagerRuntime
} from "./WorkflowCollections.ts"

/**
 * What the engineer enabled on this Agent Manager and its runs. The library they
 * are enabled from is the Coordinator's (`workflowVersions`).
 */
export function workflowsClient(
  runtime: ManagerRuntime,
  wrap?: WrapCollection,
  reconnect?: Store<number>
) {
  const collections = workflowCollections(runtime, wrap, reconnect)
  const { enablements, runs } = collections
  const { actions, ...act } = workflowActions(runtime, collections)
  let keepLive: Array<{ unsubscribe(): void }> = []
  return {
    /** Disabled ones too: their runs name them. */
    enablements: enablements.collection,
    enablementState: enablements.state,
    runs: runs.collection,
    runState: runs.state,
    runsForWorkstream: (id: WorkstreamId) => workstreamRuns(id, runs.collection.base.values()),
    runsForWorkflow: (id: WorkflowId) => workflowRuns(id, runs.collection.base.values()),
    runForSession: (session: Pick<SessionSummary, "workflow">) =>
      sessionRun(session, runs.collection.base),
    /** The latest action in each slot, and how it went. */
    actions,
    ...act,
    /** Keeps both feeds live while the engineer changes pages. */
    start() {
      if (keepLive.length > 0) return
      keepLive = [
        enablements.collection.subscribeChanges(() => {}),
        runs.collection.subscribeChanges(() => {})
      ]
    },
    async cleanup() {
      for (const subscription of keepLive) subscription.unsubscribe()
      keepLive = []
      await Promise.all([enablements.collection.cleanup(), runs.collection.cleanup()])
    }
  }
}

const call = <A, E>(send: (rpc: Manager) => Effect.Effect<A, E>) =>
  Effect.flatMap(AgentManagerClient, send)

/** This Agent Manager's tokens, which write as the engineer (workflows 0017). */
export function writeTokensClient(runtime: ManagerRuntime, reconnect?: Store<number>) {
  return hostTokensClient({
    runtime,
    reconnect,
    list: call((rpc) => rpc.ListForgeWriteTokens()),
    set: (input) => call((rpc) => rpc.SetForgeWriteToken(input)),
    remove: (key) => call((rpc) => rpc.RemoveForgeWriteToken(key))
  })
}
