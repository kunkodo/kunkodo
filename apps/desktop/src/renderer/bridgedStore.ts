import type { Store } from "@kunkodo/client"

/**
 * A store of the preload's, made fit for React's `useSyncExternalStore`. The
 * context bridge copies every value that crosses it, so each `getSnapshot` of
 * the preload's store is a new object, which React takes for a change, and
 * renders again without end. This keeps the last copy until the preload says
 * that the value changed.
 */
export const bridgedStore = <T>(remote: Store<T>): Store<T> => {
  let value = remote.getSnapshot()
  return {
    getSnapshot: () => value,
    subscribe: (notify) => {
      value = remote.getSnapshot()
      return remote.subscribe(() => {
        value = remote.getSnapshot()
        notify()
      })
    }
  }
}
