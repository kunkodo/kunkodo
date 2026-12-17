import type { Store } from "@kunkodo/client"
import { describe, expect, it } from "vitest"
import { bridgedStore } from "./bridgedStore.ts"

/** As the context bridge gives a store: a new copy on every read. */
const copying = <T extends object>(initial: T) => {
  let value = initial
  const listeners = new Set<() => void>()
  const store: Store<T> = {
    getSnapshot: () => structuredClone(value),
    subscribe: (notify) => {
      listeners.add(notify)
      return () => listeners.delete(notify)
    }
  }
  return {
    store,
    set: (next: T) => {
      value = next
      for (const notify of listeners) notify()
    }
  }
}

describe("bridgedStore", () => {
  it("gives the same value until the preload says that it changed", () => {
    const remote = copying({ state: "checking" })
    const store = bridgedStore(remote.store)
    expect(store.getSnapshot()).toBe(store.getSnapshot())
    const seen: Array<unknown> = []
    const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()))
    remote.set({ state: "running" })
    expect(seen).toEqual([{ state: "running" }])
    expect(store.getSnapshot()).toBe(store.getSnapshot())
    unsubscribe()
    remote.set({ state: "stopped" })
    expect(seen.length).toBe(1)
    // A new subscriber starts from the latest value.
    store.subscribe(() => undefined)
    expect(store.getSnapshot()).toEqual({ state: "stopped" })
  })
})
