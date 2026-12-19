import type { Project, SessionSummary } from "@kunkodo/protocol"
import { useEffect, useRef } from "react"
import type { DesktopCapabilities } from "../HostConfig.ts"
import { NeedsInputAlerts } from "../lib/needsInput.ts"

/**
 * Keeps the desktop's badge at the number of sessions that need input, and
 * asks it to notify when one comes to need it; the desktop shows the notice
 * only while its window has no focus. Nothing outside the desktop shell. The
 * work is `NeedsInputAlerts`'s; this feeds it the list once the list is
 * ready, and hands what it says to the host.
 */
export const useNeedsInputAlerts = (
  desktop: Pick<DesktopCapabilities, "notify" | "setBadge"> | undefined,
  sessions: ReadonlyArray<SessionSummary>,
  ready: boolean,
  projects: ReadonlyArray<Project>
) => {
  const alerts = useRef<NeedsInputAlerts | undefined>(undefined)
  useEffect(() => {
    if (desktop === undefined || !ready) return
    alerts.current ??= new NeedsInputAlerts()
    const names = new Map(projects.map((project) => [project.id as string, project.name]))
    const { badge, notices } = alerts.current.update(sessions, (id) => names.get(id))
    if (badge !== undefined) desktop.setBadge(badge)
    for (const notice of notices) desktop.notify(notice)
  }, [desktop, sessions, ready, projects])
}
