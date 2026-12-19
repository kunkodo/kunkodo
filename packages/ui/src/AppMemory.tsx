import type { CreatedSession, Session } from "@kunkodo/protocol"
import {
  createContext,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode
} from "react"
import { Keyed } from "./lib/keyed.ts"

/**
 * What the page keeps for as long as it is open, above the routes, so that
 * leaving a page and coming back finds it as it was: drafts (a prompt per
 * session, a question card's answers per request, the settings not yet saved)
 * and the sessions this page created, until the list brings them.
 */
export interface AppMemory {
  readonly drafts: Keyed<unknown>
  /** Each session as `CreateSession` answered, by id. */
  readonly created: Keyed<Session>
  /**
   * How putting each session this page created in a workstream went, as
   * `CreateSession` answered, until the session closes: read against the
   * Coordinator's feed (`membershipAfterCreate`), which may not have caught up.
   */
  readonly starts: Keyed<Pick<CreatedSession, "id" | "workstream">>
}

const MemoryContext = createContext<AppMemory | undefined>(undefined)

export const makeAppMemory = (): AppMemory => ({
  drafts: new Keyed(),
  created: new Keyed(),
  starts: new Keyed()
})

/** Gives `children` a memory of their own for as long as this is mounted. */
export function AppMemoryProvider({ children }: { readonly children: ReactNode }) {
  const [memory] = useState(makeAppMemory)
  return <MemoryContext.Provider value={memory}>{children}</MemoryContext.Provider>
}

/** The page's memory, or `undefined` outside `App` (stories of one component). */
export const useAppMemory = (): AppMemory | undefined => useContext(MemoryContext)

const noSubscription = () => () => {}

/** A value of `keyed`, read by React. */
export const useKeyed = <T,>(keyed: Keyed<T> | undefined, key: string): T | undefined =>
  useSyncExternalStore(
    keyed?.subscribe ?? noSubscription,
    () => keyed?.get(key),
    () => keyed?.get(key)
  )

export type SetDraft<T> = (next: T | ((previous: T) => T)) => void

/**
 * A draft that outlives the component, kept under `key` in the page's memory:
 * like `useState`, but opening the same key again finds it. `clear` forgets
 * it. The setter also works after the component is gone, as when a send
 * succeeds after the engineer left. Outside `App` it is component state.
 */
export const useDraft = <T,>(key: string, initial: T): readonly [T, SetDraft<T>, () => void] => {
  const memory = useAppMemory()
  // Only the first one counts, as for `useState`.
  const [fallback] = useState(() => initial)
  const [local, setLocal] = useState<T>(fallback)
  const stored = useKeyed(memory?.drafts, key) as T | undefined
  const drafts = memory?.drafts
  const set = useCallback<SetDraft<T>>(
    (next) => {
      if (drafts === undefined) return setLocal(next)
      const previous = (drafts.get(key) as T | undefined) ?? fallback
      drafts.set(key, typeof next === "function" ? (next as (previous: T) => T)(previous) : next)
    },
    [drafts, key, fallback]
  )
  const clear = useCallback(() => {
    if (drafts === undefined) setLocal(fallback)
    else drafts.set(key, undefined)
  }, [drafts, key, fallback])
  return [drafts === undefined ? local : (stored ?? fallback), set, clear] as const
}
