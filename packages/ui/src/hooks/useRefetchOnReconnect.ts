import type { Connection, Store } from "@kunkodo/client"
import type { QueryClient } from "@tanstack/react-query"
import { useEffect } from "react"

/**
 * Calls `run` each time the connection becomes live again after it was not,
 * never for the state it is in when this starts. Returns a function that
 * stops it.
 */
export const onReconnect = (connection: Store<Connection>, run: () => void): (() => void) => {
  let wasLive = connection.getSnapshot().status === "live"
  return connection.subscribe(() => {
    const live = connection.getSnapshot().status === "live"
    if (live && !wasLive) run()
    wasLive = live
  })
}

/**
 * Asks again for what failed or went stale once the connection comes back:
 * calls fail at once while it is down (`packages/client`'s AGENTS.md).
 */
export const useRefetchOnReconnect = (connection: Store<Connection>, queryClient: QueryClient) => {
  useEffect(
    () => onReconnect(connection, () => void queryClient.invalidateQueries()),
    [connection, queryClient]
  )
}
