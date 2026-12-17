// A client of an Agent Manager that is not there, for tests and stories only:
// live lists over in-memory collections, and calls answered from fixtures.
import type { Connection, FeedStatus, Store } from "@kunkodo/client"
import type {
  AgentDefaults,
  AgentOptions,
  AgentStatus,
  Project,
  Session,
  SessionSummary
} from "@kunkodo/protocol"
import { createCollection } from "@tanstack/db"
import type { AppClient } from "../AppContext.tsx"
import type { AgentManagerStatus, HostConfig, Notice } from "../HostConfig.ts"
import { claudeOptions, codexOptions, defaults, readyStatus } from "./fixtures.ts"

export const fixed = <T>(value: T): Store<T> => ({
  getSnapshot: () => value,
  subscribe: () => () => {}
})

/** A store whose value a test sets. */
export const settable = <T>(initial: T) => {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    store: {
      getSnapshot: () => value,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    } satisfies Store<T>,
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    }
  }
}

// TanStack DB names a live query by its sources' ids: every fake list gets
// an id of its own, so that stories rendered side by side never share one.
let lists = 0

/** A collection that holds `rows` as soon as it is read, and that a test can change. */
const listOf = <T extends { readonly id: string }>(name: string, rows: ReadonlyArray<T>) => {
  let write: ((row: T) => void) | undefined
  const collection = createCollection<T, string>({
    id: `${name}-fake-${++lists}`,
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write: put, commit, markReady }) => {
        begin()
        for (const row of rows) put({ type: "insert", value: row })
        commit()
        markReady()
        write = (row) => {
          begin()
          put({ type: collection.has(row.id) ? "update" : "insert", value: row })
          commit()
        }
      }
    }
  })
  return {
    collection,
    /** Inserts or replaces a row, as the feed would. */
    put: (row: T) => {
      if (write === undefined) throw new Error("The list is not being read.")
      write(row)
    }
  }
}

export interface FakeClientOptions {
  readonly projects?: ReadonlyArray<Project>
  readonly sessions?: ReadonlyArray<SessionSummary>
  readonly connection?: Connection
  readonly list?: FeedStatus
  readonly status?: Partial<Record<"claude" | "codex", AgentStatus>>
  readonly options?: Partial<Record<"claude" | "codex", AgentOptions>>
  readonly defaults?: Partial<Record<"claude" | "codex", AgentDefaults>>
  /** What each call does instead of answering from the fixtures. */
  readonly calls?: Partial<Pick<AppClient, Exclude<keyof AppClient, Lists>>>
}

type Lists = "connection" | "listState" | "sessions" | "projects"

const byAgent = <T>(table: Partial<Record<"claude" | "codex", T>>, agent: string): T => {
  const value = table[agent as "claude" | "codex"]
  if (value === undefined) throw new Error(`No fixture for the agent ${agent}.`)
  return value
}

/** A client over fixtures. Calls resolve at once unless `calls` says otherwise. */
export const fakeClient = (options: FakeClientOptions = {}) => {
  const projects = listOf("projects", options.projects ?? [])
  const sessions = listOf("sessions", options.sessions ?? [])
  const status = { ...readyStatus, ...options.status }
  const agentOptions = { claude: claudeOptions, codex: codexOptions, ...options.options }
  const agentDefaults = { ...defaults, ...options.defaults }
  const client: AppClient = {
    connection: fixed(options.connection ?? { status: "live" }),
    listState: fixed({ status: options.list ?? "live", position: undefined }),
    projects: projects.collection as unknown as AppClient["projects"],
    sessions: sessions.collection as unknown as AppClient["sessions"],
    getAgentStatus: async ({ agent }) => byAgent(status, agent),
    getAgentOptions: async ({ agent }) => byAgent(agentOptions, agent),
    getAgentDefaults: async ({ agent }) => byAgent(agentDefaults, agent),
    setAgentDefaultMode: async ({ agent, mode }) => ({
      ...byAgent(agentDefaults, agent),
      mode
    }),
    registerProject: async () => {
      throw new Error("registerProject is not faked here.")
    },
    removeProject: async () => {},
    createSession: async (): Promise<Session> => {
      throw new Error("createSession is not faked here.")
    },
    ...options.calls
  }
  return { client, putSession: sessions.put }
}

/** A host as the desktop shell makes it, recording what the page asks of it. */
export const fakeHost = (
  agentManager: AgentManagerStatus | undefined = { state: "running", version: "0.1.0" },
  extra: Partial<NonNullable<HostConfig["desktop"]>> = {}
) => {
  const notices: Array<Notice> = []
  const badges: Array<number> = []
  const opening = new Set<(sessionId: string) => void>()
  const config: HostConfig = {
    agentManagerUrl: "http://127.0.0.1:7420",
    clientToken: () => Promise.reject(new Error("No token in a test.")),
    coordinatorUrl: null,
    ...(agentManager === undefined
      ? {}
      : {
          desktop: {
            notify: (notice) => notices.push(notice),
            setBadge: (count) => badges.push(count),
            agentManager: fixed(agentManager),
            onOpenSession: (open) => {
              opening.add(open)
              return () => opening.delete(open)
            },
            ...extra
          }
        })
  }
  return {
    config,
    notices,
    badges,
    /** As the main process does when the engineer clicks a session's notice. */
    clickNotice: (sessionId: string) => {
      for (const open of opening) open(sessionId)
    }
  }
}
