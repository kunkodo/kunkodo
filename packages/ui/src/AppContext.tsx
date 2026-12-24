import type { createClient, Store } from "@kunkodo/client"
import { createContext, useContext, useSyncExternalStore } from "react"
import type { HostConfig } from "./HostConfig.ts"

type Client = ReturnType<typeof createClient<never>>

/** What the application uses of its client of the Agent Manager. */
export type AppClient = Pick<
  Client,
  | "workflows"
  | "writeTokens"
  | "connection"
  | "reconnect"
  | "listState"
  | "sessions"
  | "projects"
  | "createSession"
  | "getSession"
  | "session"
  | "renameSession"
  | "closeSession"
  | "setSessionConfig"
  | "cancelSession"
  | "removeSessionWorktree"
  | "registerProject"
  | "removeProject"
  | "getAgentStatus"
  | "getAgentOptions"
  | "getAgentDefaults"
  | "setAgentDefaultMode"
  | "checkerSettings"
  | "getCheckerSettings"
  | "setCheckerSettings"
  | "retryCheckerSettings"
> & { readonly coordinator: NonNullable<Client["coordinator"]> }

export interface AppContextValue {
  readonly client: AppClient
  readonly config: HostConfig
}

const AppContext = createContext<AppContextValue | undefined>(undefined)

export const AppContextProvider = AppContext.Provider

/** The client and the host's configuration, inside `App`. */
export const useApp = (): AppContextValue => {
  const value = useContext(AppContext)
  if (value === undefined) throw new Error("useApp is used outside App.")
  return value
}

/** Whether this renders inside `App`: a story of one part renders without it. */
export const useInApp = (): boolean => useContext(AppContext) !== undefined

/** Optional so Markdown can also run outside the app shell. */
export const useDesktop = () => useContext(AppContext)?.config.desktop

/** A client store, read by React. */
export const useStore = <T,>(store: Store<T>): T =>
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
