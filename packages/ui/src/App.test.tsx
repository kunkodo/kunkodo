import type { Connection, FeedStatus, Store } from "@kunkodo/client"
import { createCollection } from "@tanstack/db"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { App, type AppClient } from "./App.tsx"
import type { AgentManagerStatus, HostConfig } from "./HostConfig.ts"

const fixed = <T,>(value: T): Store<T> => ({ getSnapshot: () => value, subscribe: () => () => {} })

/** A list that holds `count` sessions as soon as it is read. */
const sessionsOf = (count: number) =>
  createCollection<{ readonly id: string }, string>({
    id: "sessions",
    getKey: (session) => session.id,
    startSync: true,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (let index = 0; index < count; index++) {
          write({ type: "insert", value: { id: `session-${index}` } })
        }
        commit()
        markReady()
      }
    }
  })

const client = (connection: Connection, status: FeedStatus, count: number): AppClient => ({
  connection: fixed(connection),
  listState: fixed({ status, position: undefined }),
  sessions: sessionsOf(count) as unknown as AppClient["sessions"]
})

const config = (agentManager?: AgentManagerStatus): HostConfig => ({
  agentManagerUrl: "http://127.0.0.1:7420",
  clientToken: () => Promise.reject(new Error("no token in a test")),
  coordinatorUrl: null,
  ...(agentManager === undefined
    ? {}
    : {
        desktop: { notify: () => {}, setBadge: () => {}, agentManager: fixed(agentManager) }
      })
})

describe("App", () => {
  it("shows the connection, the session list and the main process's status", () => {
    const html = renderToString(
      <App
        config={config({ state: "running", version: "1.2.3" })}
        client={client({ status: "live" }, "live", 2)}
      />
    )
    expect(html).toContain("running, version 1.2.3")
    expect(html).toContain('data-testid="connection">live<')
    expect(html).toContain('data-testid="sessions">2<')
  })

  it("has no Agent Manager row in a browser", () => {
    const html = renderToString(
      <App config={config()} client={client({ status: "retrying" }, "retrying", 0)} />
    )
    expect(html).not.toContain("agent-manager")
    expect(html).toContain("retrying")
  })
})
