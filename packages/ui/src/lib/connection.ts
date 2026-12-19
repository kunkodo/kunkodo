import type { Connection } from "@kunkodo/client"
import type { AgentManagerStatus } from "../HostConfig.ts"

/** Why an action that needs the Agent Manager waits, beside it. */
export const notConnected = "Not connected to the Agent Manager."

/** What the main area says while the page has no connection: what is wrong, then what to do. */
export interface ConnectionProblem {
  readonly title: string
  readonly detail?: string
  /** Something is wrong (rather than on its way). */
  readonly bad: boolean
  /**
   * What the engineer can do from the notice, where the host lets them:
   * start the Agent Manager that is not running, or try to reconnect now.
   */
  readonly action?: "start" | "retry"
}

const unproven: Record<Extract<Connection, { status: "unproven" }>["step"], string> = {
  token: "Kunkodo could not get the Agent Manager's key from the app. It keeps trying.",
  challenge:
    "Something at the Agent Manager's address answered in a way Kunkodo does not trust. It keeps trying.",
  listener:
    "Something at the Agent Manager's address could not prove that it is the Agent Manager. It keeps trying."
}

/**
 * What is wrong with the page's connection to the Agent Manager, in plain
 * words, or `undefined` while it is connected. What the desktop app's main
 * process says comes first: it knows why there is nothing to connect to.
 */
export const connectionProblem = (
  connection: Connection,
  agentManager: AgentManagerStatus | undefined
): ConnectionProblem | undefined => {
  if (connection.status === "live") return undefined
  switch (agentManager?.state) {
    case "stopped":
      return {
        title: "The Agent Manager is stopped.",
        detail:
          "Sessions, projects and settings need it. Start it here, or with Start Agent Manager in the app's menu.",
        bad: true,
        action: "start"
      }
    case "failed":
      return {
        title: "The Agent Manager is not running.",
        detail: agentManager.problem,
        bad: true,
        action: "start"
      }
    case "checking":
    case "starting":
      return { title: "Starting the Agent Manager…", bad: false }
    case "restarting":
      return {
        title: "Replacing the Agent Manager…",
        detail: `Version ${agentManager.from} is being replaced by this app's own.`,
        bad: false
      }
    case "stopping":
      return { title: "Stopping the Agent Manager…", bad: false }
    case "running":
    case undefined:
      break
  }
  switch (connection.status) {
    case "connecting":
      return { title: "Connecting to the Agent Manager…", bad: false }
    case "retrying":
      return {
        title: "The Agent Manager does not answer.",
        detail: "Kunkodo keeps trying to reconnect. What you type is kept.",
        bad: true,
        action: "retry"
      }
    case "unproven":
      return {
        title: "Kunkodo cannot connect to the Agent Manager.",
        detail: unproven[connection.step],
        bad: true,
        action: "retry"
      }
  }
}

/** The connection, in a word or two, for the sidebar's foot. */
export const connectionWords = (connection: Connection): string => {
  switch (connection.status) {
    case "connecting":
      return "Connecting…"
    case "live":
      return "Connected"
    case "retrying":
      return "Reconnecting…"
    case "unproven":
      return "Cannot connect"
  }
}
