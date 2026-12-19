import type { Connection, FeedStatus } from "@kunkodo/client"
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

/** How the line at the sidebar's foot looks: its dot. */
export type ConnectionTone = "good" | "busy" | "retrying" | "bad" | "off"

/**
 * The line at the sidebar's foot: one short phrase, never wrapped. The
 * notice above the main area explains it and offers the action.
 *
 * Every phrase fits the row at the sidebar's narrowest (200px) with room to
 * spare on every platform: Linux's Chromium rounds each glyph's advance to a
 * whole pixel, so the same phrase is a few pixels wider there than on macOS.
 * Long verbs take the short "Starting…" form, with the Agent Manager named
 * for a screen reader and in the tooltip.
 */
export interface ConnectionLine {
  readonly tone: ConnectionTone
  readonly text: string
  /** Shown muted after the phrase, and cut short first when there is no room. */
  readonly detail?: string
  /** The whole phrase, with its detail, for the row's tooltip. */
  readonly title: string
  /**
   * Words only a screen reader hears after the phrase, so that an
   * announcement says what it is about.
   */
  readonly context?: string
}

const toTheAgentManager = " to the Agent Manager"
const theAgentManager = " the Agent Manager"

const listNotUpdating: Record<Extract<FeedStatus, "failed" | "missing" | "stopped">, string> = {
  failed: "it could not be read",
  missing: "it is unavailable",
  stopped: "it stopped"
}

const line = (
  tone: ConnectionTone,
  text: string,
  { detail, context, why }: { detail?: string; context?: string; why?: string } = {}
): ConnectionLine => {
  const phrase = `${text.replace(/…$/, "")}${context ?? ""}`
  const more = why ?? detail
  const title =
    more === undefined ? `${phrase}${text.endsWith("…") ? "…" : ""}` : `${phrase}: ${more}`
  return {
    tone,
    text,
    title,
    ...(detail === undefined ? {} : { detail }),
    ...(context === undefined ? {} : { context })
  }
}

/**
 * The connection in one line, for the sidebar's foot. The same order as
 * `connectionProblem`, so that the line and the notice never disagree: while
 * connected, the session list; otherwise what the desktop app's main process
 * says, then the connection. The list is mentioned only while connected; a
 * connection that is not live implies it.
 */
export const connectionLine = (
  connection: Connection,
  list: FeedStatus,
  agentManager: AgentManagerStatus | undefined
): ConnectionLine => {
  if (connection.status === "live") {
    const version = agentManager?.state === "running" ? agentManager.version : undefined
    switch (list) {
      case "live":
        return line("good", "Connected", {
          context: toTheAgentManager,
          ...(version === undefined ? {} : { detail: `v${version}`, why: `version ${version}` })
        })
      case "connecting":
        return line("good", "Connected", {
          context: toTheAgentManager,
          detail: "loading sessions…"
        })
      case "retrying":
        return line("retrying", "Connected", {
          context: toTheAgentManager,
          detail: "session list reconnecting…"
        })
      case "failed":
      case "missing":
      case "stopped":
        return line("bad", "Session list not updating", { why: listNotUpdating[list] })
    }
  }
  switch (agentManager?.state) {
    case "stopped":
      return line("off", "Agent Manager stopped")
    case "failed":
      // Why stays in the notice: the line only says that it failed.
      return line("bad", "Agent Manager failed")
    case "checking":
    case "starting":
      return line("busy", "Starting…", { context: theAgentManager })
    case "restarting":
      return line("busy", "Updating…", {
        context: theAgentManager,
        why: `version ${agentManager.from} is being replaced by this app's own`
      })
    case "stopping":
      return line("busy", "Stopping…", { context: theAgentManager })
    case "running":
    case undefined:
      break
  }
  switch (connection.status) {
    case "connecting":
      return line("busy", "Connecting…", { context: toTheAgentManager })
    case "retrying":
      return line("retrying", "Reconnecting…", { context: toTheAgentManager })
    case "unproven":
      return line("bad", "Cannot connect", { context: toTheAgentManager })
  }
}

/**
 * What is wrong with the Workstream Coordinator, as the desktop's main
 * process and the page's connection say, or `undefined` while there is
 * nothing to say: connected, or still connecting for the first time.
 */
export const coordinatorProblem = (
  connection: Connection,
  service: AgentManagerStatus
): string | undefined =>
  connection.status === "live"
    ? undefined
    : service.state === "failed"
      ? service.problem
      : service.state === "running" && connection.status !== "connecting"
        ? "The app is trying to reconnect."
        : undefined
