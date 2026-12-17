import type { createClient, Store } from "@kunkodo/client"
import { useCallback, useSyncExternalStore } from "react"
import { ConnectionState } from "./components/connection/ConnectionState.tsx"
import type { AgentManagerStatus, HostConfig } from "./HostConfig.ts"

/** What the application reads of its client. */
export type AppClient = Pick<
  ReturnType<typeof createClient<never>>,
  "connection" | "listState" | "sessions"
>

export interface AppProps {
  readonly config: HostConfig
  readonly client: AppClient
}

const useStore = <T,>(store: Store<T>): T =>
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

const noStatus: Store<AgentManagerStatus | undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {}
}

/** The shared Kunkodo application. For now, only where its connection is. */
export function App({ config, client }: AppProps) {
  const connection = useStore(client.connection)
  const list = useStore(client.listState).status
  const { sessions } = client
  // Subscribing starts the list's feed, and keeps it while the page is open.
  const subscribe = useCallback(
    (notify: () => void) => {
      const subscription = sessions.subscribeChanges(notify)
      return () => subscription.unsubscribe()
    },
    [sessions]
  )
  const size = () => sessions.size
  const count = useSyncExternalStore(subscribe, size, size)
  const agentManager = useStore(config.desktop?.agentManager ?? noStatus)
  return (
    <ConnectionState
      connection={connection}
      list={list}
      sessions={count}
      agentManager={agentManager}
    />
  )
}
