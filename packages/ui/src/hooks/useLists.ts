import type { Project, SessionSummary } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useApp } from "../AppContext.tsx"

const none: ReadonlyArray<never> = []

/**
 * Every session the Agent Manager has, from the list feed (client 0010), live.
 * Subscribing keeps the feed open, and with it the badge and notifications.
 */
export const useSessionSummaries = (): {
  readonly sessions: ReadonlyArray<SessionSummary>
  readonly ready: boolean
} => {
  const { client } = useApp()
  const { data, isReady } = useLiveQuery((q) => q.from({ session: client.sessions }))
  return { sessions: (data as ReadonlyArray<SessionSummary> | undefined) ?? none, ready: isReady }
}

/** Every project, removed ones included: their closed sessions name them. */
export const useProjects = (): {
  readonly projects: ReadonlyArray<Project>
  readonly ready: boolean
} => {
  const { client } = useApp()
  const { data, isReady } = useLiveQuery((q) => q.from({ project: client.projects }))
  return { projects: (data as ReadonlyArray<Project> | undefined) ?? none, ready: isReady }
}
