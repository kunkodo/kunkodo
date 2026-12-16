/**
 * Capabilities only the desktop shell has. Empty until the desktop app
 * needs one (opening a folder, spawning the local services, ...).
 */
export interface DesktopCapabilities {}

/**
 * What a host passes to the UI at boot (decision 0025). The desktop shell
 * gets it from its preload script. A web client, when there is one again,
 * derives it from the page's location.
 */
export interface HostConfig {
  /** WebSocket URL of the Agent Manager's RPC endpoint. */
  readonly agentManagerUrl: string
  /** WebSocket URL of the Coordinator's client RPC endpoint, if one is known. */
  readonly coordinatorUrl: string | null
  /** Present only when running inside the desktop shell. */
  readonly desktop?: DesktopCapabilities
}
