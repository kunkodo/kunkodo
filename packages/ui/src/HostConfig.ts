import type { MachineId } from "@kunkodo/protocol"
import type { CoordinatorMoveHost, Store, WrapCollection } from "@kunkodo/client"

/**
 * Where the desktop app's main process is with a local service, the Agent
 * Manager or the Workstream Coordinator: looking for one, starting one, or
 * why it has none (client decision 0002). The page connects by itself; this
 * says why it cannot.
 */
export type AgentManagerStatus =
  | { readonly state: "checking" }
  | { readonly state: "starting" }
  /** An older Agent Manager answered, and is being replaced by this app's. */
  | { readonly state: "restarting"; readonly from: string }
  | { readonly state: "running"; readonly version: string }
  | { readonly state: "stopping" }
  /** The engineer stopped it. It starts again when they ask for it. */
  | { readonly state: "stopped" }
  /** What the engineer has to know, or do, to get one. */
  | { readonly state: "failed"; readonly problem: string }

/** A notice for the operating system to show, as from the app. */
export interface Notice {
  readonly title: string
  readonly body: string
  /** The session it is about: clicking it opens that session (`onOpenSession`). */
  readonly sessionId?: string
}

/** Capabilities only the desktop shell has, each one narrow function of its preload. */
export interface DesktopCapabilities {
  readonly coordinatorMove?: CoordinatorMoveHost
  /**
   * Shows a notice, unless the window has focus: the main process knows that
   * of its own window, which the page cannot learn reliably.
   */
  readonly notify: (notice: Notice) => void
  /** The number on the app's icon; 0 clears it. */
  readonly setBadge: (count: number) => void
  readonly agentManager: Store<AgentManagerStatus>
  /** The Workstream Coordinator, as the main process finds or starts it (0020). */
  readonly coordinator: Store<AgentManagerStatus>
  /**
   * Starts the Agent Manager again, as the app menu's Start Agent Manager
   * does; resolves once that start has ended, however it went (see
   * `agentManager`). Absent where the host cannot start one.
   */
  readonly startAgentManager?: () => Promise<void>
  /**
   * Finds or starts the Workstream Coordinator again; resolves once that has
   * ended, however it went (see `coordinator`). Absent where the host cannot.
   */
  readonly startCoordinator?: () => Promise<void>
  /**
   * Asks the engineer for a folder with the system's own dialog. Resolves to
   * its absolute path, or `undefined` when they cancel.
   */
  readonly pickFolder?: () => Promise<string | undefined>
  readonly openExternal?: (url: string) => Promise<void>
  readonly copyText?: (text: string) => Promise<void>
  /**
   * Calls `open` with a session's id when the engineer clicks the notice
   * about it. Returns a function that stops listening.
   */
  readonly onOpenSession?: (open: (sessionId: string) => void) => () => void
}

/**
 * What a host passes to the UI at boot (decision 0025). The desktop shell
 * builds it from its preload script. A web client, when there is one again,
 * derives it from the page's location.
 */
export interface HostConfig {
  /** The Agent Manager's address, such as `http://127.0.0.1:7420`. Never `localhost`. */
  readonly agentManagerUrl: string
  /**
   * The client token (client decision 0004), asked for before each
   * connection: an Agent Manager that starts makes a new one when the file is
   * missing, malformed or open to others. It rejects when the host has none
   * to give.
   */
  readonly clientToken: () => Promise<string>
  /** Keeps the collections in a store of the host's, such as SQLite (client 0013). */
  readonly wrapCollection?: WrapCollection
  /**
   * The Workstream Coordinator's loopback address, such as
   * `http://127.0.0.1:7430`, and its client token, asked for before each
   * connection. Required, as the Agent Manager's is: a host always names
   * one, and sessions never wait to reach it (workstream-coordinator-core
   * 0027).
   */
  readonly coordinator: {
    readonly url: string
    readonly machineId?: MachineId
    readonly clientToken: () => Promise<string>
  }
  /** Present only when running inside the desktop shell. */
  readonly desktop?: DesktopCapabilities
}
