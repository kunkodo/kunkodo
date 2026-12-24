import type { Store, WorkstreamImportResult } from "@kunkodo/client"
import type { Enrollment, MachineId, Workstream } from "@kunkodo/protocol"
import type { ElectronSQLitePersistenceOptions } from "@tanstack/electron-db-sqlite-persistence"
import type { AgentManagerStatus, Notice } from "@kunkodo/ui"

/** The argument by which the main process gives the preload the Agent Manager's address. */
export const agentManagerUrlArgument = "--kunkodo-agent-manager-url="

export interface JoinCoordinatorInput extends Omit<Enrollment, "managerId" | "label"> {
  readonly url: string
  readonly label?: Enrollment["label"]
}

export interface CoordinatorAddress {
  readonly url: string
  readonly machineId?: MachineId
}

/**
 * What the preload gives the page, as `window.kunkodo`: one narrow function
 * for each job of the main process (client decision 0002), and nothing of
 * Electron's own.
 */
export interface PreloadApi {
  /** `http://127.0.0.1:<port>`. */
  readonly agentManagerUrl: string
  readonly clientToken: () => Promise<string>
  readonly coordinatorToken: (url?: string) => Promise<string>
  readonly coordinatorAddress: () => Promise<CoordinatorAddress>
  readonly joinCoordinator: (input: JoinCoordinatorInput) => Promise<void>
  readonly leaveCoordinator: () => Promise<void>
  readonly localWorkstreams: () => Promise<{ readonly workstreams: ReadonlyArray<Workstream> }>
  readonly importWorkstream: (
    workstreamId: string,
    transferId: string
  ) => Promise<WorkstreamImportResult>
  readonly onCoordinatorChanged: (reload: () => void) => () => void
  readonly coordinatorStatus: Store<AgentManagerStatus>
  /** TanStack DB's SQLite store, over its own protocol. */
  readonly persistence: NonNullable<ElectronSQLitePersistenceOptions["invoke"]>
  readonly notify: (notice: Notice) => void
  readonly setBadge: (count: number) => void
  /** The system's folder dialog: the chosen folder's absolute path, or undefined. */
  readonly pickFolder: () => Promise<string | undefined>
  readonly openExternal: (url: string) => Promise<void>
  readonly copyText: (text: string) => Promise<void>
  /** Calls `open` with a session's id when its notice is clicked; returns a function that stops. */
  readonly onOpenSession: (open: (sessionId: string) => void) => () => void
  readonly agentManagerStatus: Store<AgentManagerStatus>
  /** Starts the Agent Manager, as the menu's Start Agent Manager does; how it went is in the status. */
  readonly startAgentManager: () => Promise<void>
  /** Finds or starts the Workstream Coordinator again; how it went is in its status. */
  readonly startCoordinator: () => Promise<void>
}
