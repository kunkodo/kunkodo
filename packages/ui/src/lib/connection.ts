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

/** Which local service a connection is to: the words its notice uses. */
export type Service = "agentManager" | "coordinator"

interface ServiceWords {
  readonly name: string
  /** What is missing while it is gone, and what still works. */
  readonly without: string
  readonly retrying: string
}

const words: Record<Service, ServiceWords> = {
  agentManager: {
    name: "Agent Manager",
    without: "Sessions, projects and settings need it.",
    retrying: "Kunkodo keeps trying to reconnect. What you type is kept."
  },
  coordinator: {
    name: "Workstream Coordinator",
    without:
      "Sessions still work. Workstreams show what was last read, and cannot be changed until it is back.",
    retrying:
      "Kunkodo keeps trying to reconnect. Sessions still work; workstreams show what was last read, and drafts and retries are kept."
  }
}

/** The Coordinator a team shares, at its address (team-coordinator 0008). */
const teamWords = (address: string): ServiceWords => ({
  name: "team's Workstream Coordinator",
  without: `It is at ${address}. ${words.coordinator.without}`,
  retrying: `It is at ${address}. ${words.coordinator.retrying}`
})

/** Why a revoked machine is not connected, and the one way on: nothing here tries again. */
const revoked = (address: string | undefined): ConnectionProblem => ({
  title: "This machine was revoked.",
  detail: `The team's Workstream Coordinator${address === undefined ? "" : ` at ${address}`} no longer takes this machine, so Kunkodo does not try again. Sessions still work; workstreams show what was last read. To go on, leave the team in Settings, or leave it and join again with a new code from an admin.`,
  bad: true
})

const unproven = (
  name: string
): Record<Extract<Connection, { status: "unproven" }>["step"], string> => ({
  token: `Kunkodo could not get the ${name}'s key from the app. It keeps trying.`,
  challenge: `Something at the ${name}'s address answered in a way Kunkodo does not trust. It keeps trying.`,
  listener: `Something at the ${name}'s address could not prove that it is the ${name}. It keeps trying.`
})

/**
 * What is wrong with the page's connection to a local service (the Agent
 * Manager unless `service` says otherwise), in plain words, or `undefined`
 * while it is connected. What the desktop app's main process says comes
 * first: it knows why there is nothing to connect to. Both services have
 * the same states (workstream-coordinator-core 0027). A team's Coordinator, at
 * the `team` address, is not the main process's to start, so what that says
 * is about another one.
 */
export const connectionProblem = (
  connection: Connection,
  status: AgentManagerStatus | undefined,
  service: Service = "agentManager",
  team?: string
): ConnectionProblem | undefined => {
  if (connection.status === "live") return undefined
  if (connection.status === "revoked") return revoked(team)
  const { name, without, retrying } = team === undefined ? words[service] : teamWords(team)
  const local = team === undefined ? status : undefined
  switch (local?.state) {
    case "stopped":
      return {
        title: `The ${name} is stopped.`,
        detail:
          service === "agentManager"
            ? `${without} Start it here, or with Start Agent Manager in the app's menu.`
            : `${without} Start it here.`,
        bad: true,
        action: "start"
      }
    case "failed":
      return {
        title: `The ${name} is not running.`,
        detail: service === "agentManager" ? local.problem : `${local.problem} ${without}`,
        bad: true,
        action: "start"
      }
    case "checking":
    case "starting":
      return { title: `Starting the ${name}…`, bad: false }
    case "restarting":
      return {
        title: `Replacing the ${name}…`,
        detail: `Version ${local.from} is being replaced by this app's own.`,
        bad: false
      }
    case "stopping":
      return { title: `Stopping the ${name}…`, bad: false }
    case "running":
    case undefined:
      break
  }
  switch (connection.status) {
    case "connecting":
      return {
        title: `Connecting to the ${name}…`,
        ...(team === undefined ? {} : { detail: `At ${team}.` }),
        bad: false
      }
    case "retrying":
      return {
        title: `The ${name} does not answer.`,
        detail: retrying,
        bad: true,
        action: "retry"
      }
    case "unproven":
      return {
        title: `Kunkodo cannot connect to the ${name}.`,
        detail:
          service === "agentManager"
            ? unproven(name)[connection.step]
            : `${unproven(name)[connection.step]} ${without}`,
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
    case "revoked":
    case "unproven":
      return line("bad", "Cannot connect", { context: toTheAgentManager })
  }
}

/** Why workstreams are read-only now, in a short line and in full. */
export interface CoordinatorUnavailable {
  /** For the sidebar: fits its narrowest width. */
  readonly line: string
  /** For the pages and the actions it blocks. */
  readonly why: string
}

/**
 * Why the workstream features are read-only, or `undefined` while the page
 * is connected to the Coordinator, a team's at the `team` address: still
 * connecting, not connected, or revoked. They show what the cache last read
 * meanwhile, marked as such (0027).
 */
export const coordinatorUnavailable = (
  connection: Connection,
  team?: string
): CoordinatorUnavailable | undefined => {
  const name =
    team === undefined ? "Workstream Coordinator" : `team's Workstream Coordinator at ${team}`
  switch (connection.status) {
    case "live":
      return undefined
    case "connecting":
      return {
        line: "Connecting…",
        why: `Connecting to the ${name}. Workstreams show what was last read, and cannot be changed until it connects; sessions still work.`
      }
    case "revoked":
      return {
        line: "Machine revoked",
        why: `The ${name} revoked this machine. Workstreams show what was last read, and cannot be changed; sessions still work.`
      }
    default:
      return {
        line: "Coordinator unavailable",
        why: `The ${name} is unavailable. Workstreams show what was last read, and cannot be changed until it is back; sessions still work.`
      }
  }
}
