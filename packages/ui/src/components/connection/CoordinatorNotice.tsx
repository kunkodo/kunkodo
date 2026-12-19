import type { Connection } from "@kunkodo/client"
import type { ConnectionProblem } from "../../lib/connection.ts"
import { ConnectionNotice } from "./ConnectionNotice.tsx"

/**
 * The Workstream Coordinator's notice at the top of the main area, while the
 * page is not connected to it: the same states and actions as the Agent
 * Manager's (decision 0027), Retry, and Start where the host can start it.
 * Sessions go on without it, and the workstream features say so where they
 * are. A status region stays in place, empty while connected, so that a
 * problem that comes is announced: the Coordinator has no line in the
 * sidebar's foot to announce it.
 */
export function CoordinatorNotice({
  problem,
  onStart,
  onRetry
}: {
  readonly problem: ConnectionProblem | undefined
  readonly onStart?: (() => Promise<void>) | undefined
  readonly onRetry?: (() => Promise<Connection>) | undefined
}) {
  return (
    <>
      <div role="status" aria-label="Workstream Coordinator" className="sr-only">
        {problem?.title}
      </div>
      <ConnectionNotice
        service="coordinator"
        problem={problem}
        onStart={onStart}
        onRetry={onRetry}
      />
    </>
  )
}
