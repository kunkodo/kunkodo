import type { SessionSummary } from "@kunkodo/protocol"
import type { Notice } from "../HostConfig.ts"
import { agentName } from "./agents.ts"
import { needingInput, sessionTitle } from "./sessions.ts"

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

const notice = (session: SessionSummary, project: string | undefined): Notice => {
  const title = sessionTitle(session)
  // The desktop shell drops a notice past these lengths.
  return {
    title: clip(`${agentName(session.agent)} needs input`, 200),
    body: clip(project === undefined ? title : `${title} (${project})`, 1000),
    sessionId: session.id
  }
}

/** What the host is to do after the list changed. */
export interface Alerts {
  /** The badge's new number, when it changed. */
  readonly badge?: number
  /** One notice for each session that has just come to need input. */
  readonly notices: ReadonlyArray<Notice>
}

/**
 * Follows the session list for the dock badge and notifications (client
 * 0001): the badge is the number of open sessions that need input, and a
 * session that comes to need input is announced, once. Whether the window
 * has focus is the host's to judge (`DesktopCapabilities.notify`). The first
 * list it sees only sets the badge: what already needed input when the page
 * opened is in front of the engineer.
 */
export class NeedsInputAlerts {
  #needing: ReadonlySet<string> | undefined
  #badge: number | undefined

  /**
   * `projectName` names a session's project in its notice, where it is known.
   */
  update(
    sessions: ReadonlyArray<SessionSummary>,
    projectName: (projectId: string) => string | undefined = () => undefined
  ): Alerts {
    const needing = needingInput(sessions)
    const before = this.#needing
    this.#needing = new Set(needing.map((session) => session.id))
    const entered = before === undefined ? [] : needing.filter((s) => !before.has(s.id))
    const notices = entered.map((session) => notice(session, projectName(session.projectId)))
    if (needing.length === this.#badge) return { notices }
    this.#badge = needing.length
    return { badge: needing.length, notices }
  }
}
