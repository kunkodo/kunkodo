import type { Connection } from "@kunkodo/client"
import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { settable } from "../test/fakeClient.ts"
import { onReconnect } from "./useRefetchOnReconnect.ts"

describe("onReconnect", () => {
  it("runs each time the connection comes back, and not before", () => {
    const connection = settable<Connection>({ status: "connecting" })
    let runs = 0
    const stop = onReconnect(connection.store, () => runs++)
    // The first connection is not a reconnection only once it was down.
    connection.set({ status: "live" })
    expect(runs).toBe(1)
    connection.set({ status: "live" })
    expect(runs).toBe(1)
    connection.set({ status: "retrying" })
    connection.set({ status: "unproven", step: "token" })
    expect(runs).toBe(1)
    connection.set({ status: "live" })
    expect(runs).toBe(2)
    stop()
    connection.set({ status: "retrying" })
    connection.set({ status: "live" })
    expect(runs).toBe(2)
  })

  it("does nothing for a connection that is live when it starts", () => {
    const connection = settable<Connection>({ status: "live" })
    let runs = 0
    onReconnect(connection.store, () => runs++)
    connection.set({ status: "live" })
    expect(runs).toBe(0)
  })

  it("makes stale queries fetch again, as the app uses it", async () => {
    const connection = settable<Connection>({ status: "retrying" })
    const queryClient = new QueryClient()
    let fetches = 0
    const observed = queryClient.getQueryCache().build(queryClient, {
      queryKey: ["agent", "codex", "status"],
      queryFn: async () => ++fetches
    })
    await observed.fetch()
    onReconnect(connection.store, () => void queryClient.invalidateQueries())
    connection.set({ status: "live" })
    expect(observed.state.isInvalidated).toBe(true)
  })
})
