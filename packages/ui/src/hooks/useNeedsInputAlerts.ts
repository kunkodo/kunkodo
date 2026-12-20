import type { Project, SessionSummary } from "@kunkodo/protocol"
import { useEffect, useRef } from "react"
import type { DesktopCapabilities } from "../HostConfig.ts"
import { type InboxAlerts, NeedsInputAlerts } from "../lib/needsInput.ts"

/**
 * Keeps the desktop's badge at the inbox's count, the sessions that need
 * input and the decision items, and asks it to notify when a session comes
 * to need input or an item comes to the inbox; the desktop shows the notice
 * only while its window has no focus. Nothing outside the desktop shell. The
 * work is `NeedsInputAlerts`'s; this feeds it the list once the list is
 * ready and the inbox as it comes, each on its own, and hands what it says to
 * the host.
 */
export const useNeedsInputAlerts = (
  desktop: Pick<DesktopCapabilities, "notify" | "setBadge"> | undefined,
  sessions: ReadonlyArray<SessionSummary>,
  ready: boolean,
  projects: ReadonlyArray<Project>,
  inbox?: InboxAlerts
) => {
  const alerts = useRef<NeedsInputAlerts | undefined>(undefined)
  useEffect(() => {
    if (desktop === undefined) return
    alerts.current ??= new NeedsInputAlerts()
    const names = new Map(projects.map((project) => [project.id as string, project.name]))
    const { badge, notices } = alerts.current.update(
      ready ? sessions : undefined,
      (id) => names.get(id),
      inbox
    )
    if (badge !== undefined) desktop.setBadge(badge)
    for (const notice of notices) desktop.notify(notice)
  }, [desktop, sessions, ready, projects, inbox])
}
