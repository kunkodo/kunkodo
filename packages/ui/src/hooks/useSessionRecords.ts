import { type EntryRow, sessionPointers } from "@kunkodo/client"
import type { EntryId, SessionId } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useApp } from "../AppContext.tsx"
import { entryName } from "../lib/links.ts"

/** The outside actions recorded for the session, from the Coordinator's entries, in log order. */
export const useSessionPointers = (sessionId: SessionId) => {
  const { client } = useApp()
  const { data } = useLiveQuery(() => client.coordinator.entries)
  return useMemo(
    () => sessionPointers(sessionId, (data as ReadonlyArray<EntryRow> | undefined) ?? []),
    [data, sessionId]
  )
}

/** A decision's name from the Coordinator's entries, for an event's card. */
export const useDecisionNames = () => {
  const { client } = useApp()
  const { data } = useLiveQuery(() => client.coordinator.entries)
  return useMemo(() => {
    const byId = new Map(
      ((data as ReadonlyArray<EntryRow> | undefined) ?? []).map((entry) => [entry.id, entry])
    )
    return (id: EntryId) => {
      const entry = byId.get(id)
      return entry === undefined ? undefined : entryName(entry)
    }
  }, [data])
}
