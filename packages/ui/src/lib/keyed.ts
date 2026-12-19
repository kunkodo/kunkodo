/**
 * Values by key, kept outside React so that they outlive the component that
 * shows them (a page left and opened again), for components to read and write.
 */
export class Keyed<T> {
  private readonly values = new Map<string, T>()
  private readonly listeners = new Set<() => void>()

  get(key: string): T | undefined {
    return this.values.get(key)
  }

  /** Sets a value; `undefined` forgets it. */
  set(key: string, value: T | undefined): void {
    if (value === undefined) {
      if (!this.values.delete(key)) return
    } else {
      if (this.values.get(key) === value) return
      this.values.set(key, value)
    }
    for (const listener of this.listeners) listener()
  }

  /** The keys that hold a value. */
  keys(): ReadonlyArray<string> {
    return [...this.values.keys()]
  }

  /** Calls `listener` after each change; returns a function that stops it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
