import type {
  Enrollment,
  TeamAccessDenied,
  Workstream,
  WorkstreamTransferRefused
} from "@kunkodo/protocol"
import type { WorkstreamImportResult } from "./WorkstreamTransfer.ts"

export interface JoinCoordinatorInput extends Omit<Enrollment, "managerId" | "label"> {
  readonly url: string
  readonly label?: Enrollment["label"]
}

export type CoordinatorMoveReason =
  | "refused"
  | "settings"
  | "running_service"
  | "enrolled_running_service"
  | "already_joined"
  | "not_joined"
  | "selection_changed"
  | "own_address"
  | "invalid_address"
  | "invalid_input"
  | "workstream_not_found"
  /** The Agent Manager could not be asked, before anything was sent. */
  | "manager_unavailable"
  /** A Coordinator could not be reached: nothing was read, or nothing imported. */
  | "unavailable"
  | TeamAccessDenied["reason"]
  | WorkstreamTransferRefused["reason"]

export type CoordinatorMoveOutcome<A> =
  | { readonly status: "done"; readonly value: A }
  | { readonly status: "unconfirmed" }
  | {
      readonly status: "refused"
      readonly reason: CoordinatorMoveReason
      readonly workflowName?: string
      /** The title of the team's workstream that has a session of this one's. */
      readonly attachedTo?: string
    }

/** These calls belong to the host holding both sides of the move. */
export interface CoordinatorMoveHost {
  readonly joinCoordinator: (input: JoinCoordinatorInput) => Promise<CoordinatorMoveOutcome<void>>
  readonly leaveCoordinator: () => Promise<CoordinatorMoveOutcome<void>>
  readonly localWorkstreams: () => Promise<
    CoordinatorMoveOutcome<{ readonly workstreams: readonly Workstream[] }>
  >
  readonly importWorkstream: (
    workstreamId: string,
    transferId: string
  ) => Promise<CoordinatorMoveOutcome<WorkstreamImportResult>>
}
