import type { DecisionInboxItem } from "@kunkodo/client"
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

type InboxItem = Pick<DecisionInboxItem, "id" | "decisions" | "sessionId" | "workstreamId">

/** The inbox's decision items, as the alerts follow them. */
export interface InboxAlerts {
  readonly items: ReadonlyArray<InboxItem>
  /**
   * Whether the Coordinator's log is live: items read from the cache count
   * for the badge, and are never announced.
   */
  readonly live: boolean
  /** The count the inbox and sidebar display, including local input requests. */
  readonly count?: number
  /** What an item's notice says it is from: its session and workstream, where known. */
  readonly from: (item: InboxItem) => string | undefined
}

const inboxNotice = (item: InboxItem, from: string | undefined): Notice => {
  const count = item.decisions.length
  const what = `${count} ${count === 1 ? "decision" : "decisions"} to review`
  return {
    title: clip("Decisions to review", 200),
    body: clip(from === undefined ? what : `${what}, from ${from}`, 1000)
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
 * Follows the session list and the inbox for the dock badge and
 * notifications (client 0001, 0015): the badge is the number of open sessions
 * that need input and of the inbox's decision items, together the inbox's
 * count, and a session that comes to need input, or an item that comes to the
 * inbox, is announced, once. Whether the window has focus is the host's to
 * judge (`DesktopCapabilities.notify`). The first list it sees only sets the
 * badge: what already waited when the page opened is in front of the
 * engineer; so does the first live inbox, and items are announced only from
 * the live log, never from the cache.
 */
export class NeedsInputAlerts {
  #needing: ReadonlySet<string> | undefined
  #items: ReadonlySet<string> | undefined
  #badge: number | undefined

  /**
   * `projectName` names a session's project in its notice, where it is known.
   */
  update(
    /** `undefined` while the session list has not been read: what it said last stands. */
    sessions: ReadonlyArray<SessionSummary> | undefined,
    projectName: (projectId: string) => string | undefined = () => undefined,
    inbox?: InboxAlerts
  ): Alerts {
    const notices: Notice[] = []
    // Each feed sets its own baseline: one read late holds up neither.
    if (sessions !== undefined) {
      const needing = needingInput(sessions)
      const before = this.#needing
      this.#needing = new Set(needing.map((session) => session.id))
      const entered = before === undefined ? [] : needing.filter((s) => !before.has(s.id))
      for (const session of entered) notices.push(notice(session, projectName(session.projectId)))
    }
    if (inbox?.live) {
      const seen = this.#items
      this.#items = new Set(inbox.items.map((item) => item.id))
      if (seen !== undefined)
        for (const item of inbox.items)
          if (!seen.has(item.id)) notices.push(inboxNotice(item, inbox.from(item)))
    }
    const badge = inbox?.count ?? (this.#needing?.size ?? 0) + (inbox?.items.length ?? 0)
    if (badge === this.#badge) return { notices }
    this.#badge = badge
    return { badge, notices }
  }
}
