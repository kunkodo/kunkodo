/**
 * The IPC channels between the page's preload and the main process. Each is
 * one narrow function of the preload (client decision 0002); the main process
 * takes them only from the app's own page.
 */
export const channels = {
  /** invoke → the client token, once an Agent Manager of this version answers. */
  clientToken: "kunkodo:client-token",
  coordinatorToken: "kunkodo:coordinator-token",
  coordinatorAddress: "kunkodo:coordinator-address",
  coordinatorChanged: "kunkodo:coordinator-changed",
  joinCoordinator: "kunkodo:join-coordinator",
  leaveCoordinator: "kunkodo:leave-coordinator",
  localWorkstreams: "kunkodo:local-workstreams",
  importWorkstream: "kunkodo:import-workstream",
  coordinatorStatus: "kunkodo:coordinator-status",
  coordinatorStatusChanged: "kunkodo:coordinator-status-changed",
  /** invoke → the main process's status of the Agent Manager. */
  agentManagerStatus: "kunkodo:agent-manager-status",
  /**
   * invoke: start the Agent Manager again, as the menu's Start Agent Manager
   * does; it resolves when that start has ended, however it went (the status
   * says how).
   */
  startAgentManager: "kunkodo:start-agent-manager",
  /**
   * invoke: find or start the Workstream Coordinator again; it resolves when
   * that has ended, however it went (the status says how).
   */
  startCoordinator: "kunkodo:start-coordinator",
  /** main → page: the status changed. */
  agentManagerStatusChanged: "kunkodo:agent-manager-status-changed",
  /** send: a notice to show. */
  notify: "kunkodo:notify",
  /** main → page: open this session (the engineer clicked its notice). */
  openSession: "kunkodo:open-session",
  /** send: the number on the app's icon. */
  setBadge: "kunkodo:set-badge",
  /** invoke → the folder the engineer chose in the system's dialog, or undefined. */
  pickFolder: "kunkodo:pick-folder",
  /** invoke: open an http(s) address in the system browser, after the page confirmed it. */
  openExternal: "kunkodo:open-external",
  /** invoke: put text on the clipboard (at most 65,536 characters). */
  copyText: "kunkodo:copy-text",
  /** invoke: TanStack DB's SQLite store (its own protocol, `@tanstack/electron-db-sqlite-persistence`). */
  persistence: "kunkodo:collections"
} as const

/** Where the app's page is served from (`kunkodo://app/`), by its URL. */
export const isAppPage = (url: string | undefined): boolean => {
  if (url === undefined) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === "kunkodo:" && parsed.host === "app"
  } catch {
    return false
  }
}
