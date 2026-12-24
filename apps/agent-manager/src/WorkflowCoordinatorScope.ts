import { CoordinatorUrl, MachineId } from "@kunkodo/protocol"
import { Config, Effect } from "effect"
import { createHash } from "node:crypto"

/** The local Coordinator keeps the original namespace. A joined origin has its own. */
export const workflowCoordinatorScope = Effect.gen(function* () {
  const url = yield* Config.schema(CoordinatorUrl, "KUNKODO_COORDINATOR_URL").pipe(
    Config.withDefault(undefined)
  )
  if (url === undefined) return ""
  const machine = yield* Config.schema(MachineId, "KUNKODO_COORDINATOR_WORKFLOW_MACHINE").pipe(
    Config.withDefault("")
  )
  return createHash("sha256").update(url).update("\0").update(machine).digest("hex").slice(0, 32)
})
