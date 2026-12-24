// A client of an Agent Manager that is not there, for tests and stories only:
// live lists over in-memory collections, and calls answered from fixtures.
import {
  checkerSettingsClient,
  type Connection,
  type EnablementRow,
  type WorkflowActionState,
  type WorkflowRunRow,
  type FeedStatus,
  type Store,
  type TranscriptEntry,
  type TranscriptStatus,
  sessionRun,
  workflowRuns,
  workstreamRuns
} from "@kunkodo/client"
import type {
  AgentDefaults,
  AgentOptions,
  AgentStatus,
  CheckerSettings,
  CheckerSettingsChange,
  Project,
  Session,
  SessionSummary
} from "@kunkodo/protocol"
import { CheckerAgentChanged, SessionNotFound } from "@kunkodo/protocol"
import { createCollection } from "@tanstack/db"
import type { AppClient } from "../AppContext.tsx"
import type { AgentManagerStatus, HostConfig, Notice } from "../HostConfig.ts"
import { fakeCoordinator, type FakeCoordinatorOptions } from "./fakeCoordinator.ts"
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
const listOf = <T extends { readonly id: string }>(
  name: string,
  rows: ReadonlyArray<T>,
  ready = true
) => {
  let write: ((row: T) => void) | undefined
  let finish: (() => void) | undefined
  const collection = createCollection<T, string>({
    id: `${name}-fake-${++lists}`,
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write: put, commit, markReady }) => {
        begin()
        for (const row of rows) put({ type: "insert", value: row })
        commit()
        finish = markReady
        if (ready) markReady()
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
    finish: () => finish?.(),
    /** Inserts or replaces a row, as the feed would. */
    put: (row: T) => {
      if (write === undefined) throw new Error("The list is not being read.")
      write(row)
    }
  }
}

export type FakeChat = ReturnType<AppClient["session"]>

const unavailable = async (): Promise<never> => {
  throw new Error("This chat action is not faked here.")
}

export function fakeChat(
  rows: readonly TranscriptEntry[] = [],
  transcript: TranscriptStatus = { plans: {} },
  /** The Coordinator's copy of a session on another machine, with where its feed is. */
  remote?: { readonly status: FeedStatus }
) {
  const entries = listOf("transcript", rows)
  const status = remote?.status ?? "live"
  const progress = settable<ReturnType<FakeChat["progress"]["getSnapshot"]>>({
    status,
    position: {
      cursor: 0,
      inFlight: [],
      status: transcript,
      ...(remote === undefined ? {} : { remote: true })
    }
  })
  const state = settable<ReturnType<FakeChat["state"]["getSnapshot"]>>({
    status,
    transcript,
    readOnly: remote !== undefined
  })
  const chat: FakeChat = {
    entries: entries.collection as unknown as FakeChat["entries"],
    state: state.store,
    progress: progress.store,
    pending: fixed([]),
    prompt: unavailable,
    resolvePermission: unavailable,
    resolveQuestion: unavailable
  }
  return {
    chat,
    putEntry: entries.put,
    setProgress(next: ReturnType<FakeChat["progress"]["getSnapshot"]>) {
      progress.set(next)
      state.set({
        status: next.status,
        transcript: next.position.status,
        readOnly: next.position.remote === true
      })
    }
  }
}

export interface FakeClientOptions {
  readonly projects?: ReadonlyArray<Project>
  readonly sessions?: ReadonlyArray<SessionSummary>
  readonly connection?: Connection
  readonly list?: FeedStatus
  /** The session list never read: its collection never ready, as while it loads. */
  readonly sessionsUnread?: boolean
  readonly status?: Partial<Record<"claude" | "codex", AgentStatus>>
  readonly options?: Partial<Record<"claude" | "codex", AgentOptions>>
  readonly checker?: {
    readonly settings?: CheckerSettings
    readonly read?: (signal?: AbortSignal) => Promise<CheckerSettings>
    readonly save?: (change: CheckerSettingsChange) => Promise<CheckerSettings>
  }
  readonly defaults?: Partial<Record<"claude" | "codex", AgentDefaults>>
  /** Each session's chat, by its id; the others get an empty one. */
  readonly chats?: Readonly<Record<string, FakeChat>>
  /** What each call does instead of answering from the fixtures. */
  readonly calls?: Partial<Pick<AppClient, Exclude<keyof AppClient, Lists>>>
  readonly workflows?: {
    readonly enablements?: readonly EnablementRow[]
    readonly runs?: readonly WorkflowRunRow[]
    readonly enablementStatus?: FeedStatus
    readonly runStatus?: FeedStatus
    readonly actions?: readonly WorkflowActionState[]
    readonly calls?: Partial<
      Pick<
        AppClient["workflows"],
        "enable" | "disable" | "chooseVersion" | "startRun" | "cancelRun" | "retry" | "dismiss"
      >
    >
  }
  readonly writeTokens?: Partial<AppClient["writeTokens"]>
  /** The Workstream Coordinator, in memory. */
  readonly coordinator?: FakeCoordinatorOptions
}

type Lists =
  | "connection"
  | "listState"
  | "sessions"
  | "projects"
  | "coordinator"
  | "checkerSettings"
  | "workflows"
  | "writeTokens"

const byAgent = <T>(table: Partial<Record<"claude" | "codex", T>>, agent: string): T => {
  const value = table[agent as "claude" | "codex"]
  if (value === undefined) throw new Error(`No fixture for the agent ${agent}.`)
  return value
}

/** A client over fixtures. Calls resolve at once unless `calls` says otherwise. */
export const fakeClient = (options: FakeClientOptions = {}) => {
  const projects = listOf("projects", options.projects ?? [])
  const sessions = listOf("sessions", options.sessions ?? [], options.sessionsUnread !== true)
  // A test may change it, as when the engineer installs or logs in.
  const status: Partial<Record<"claude" | "codex", AgentStatus>> = {
    ...readyStatus,
    ...options.status
  }
  const agentOptions = { claude: claudeOptions, codex: codexOptions, ...options.options }
  const agentDefaults = { ...defaults, ...options.defaults }
  const views = new Map<string, FakeChat>()
  const connection = settable<Connection>(options.connection ?? { status: "live" })
  const getSession = (id: string) => {
    const summary =
      sessions.collection.get(id) ?? options.sessions?.find((session) => session.id === id)
    if (!summary) throw new Error("No fixture for this session.")
    return summary
  }
  const manager = {
    getSession:
      options.calls?.getSession ??
      (async ({ sessionId }) => {
        const found =
          sessions.collection.get(sessionId) ??
          options.sessions?.find((session) => session.id === sessionId)
        if (found === undefined) throw new SessionNotFound({ sessionId })
        return found
      })
  } satisfies Pick<AppClient, "getSession">
  const coordinator = fakeCoordinator(
    options.coordinator,
    options.sessions,
    (id) => sessions.collection.has(id) || options.sessions?.some((row) => row.id === id) === true
  )
  const workflow = options.workflows
  const enablements = listOf("workflow-enablement", workflow?.enablements ?? [])
  const runs = listOf(
    "workflow-run",
    (workflow?.runs ?? []).map((run) => ({ ...run, id: run.runId }))
  )
  const actions = settable(workflow?.actions ?? [])
  let settings: CheckerSettings = options.checker?.settings ?? { enabled: false, rules: "" }
  const client: AppClient = {
    ...manager,
    ...checkerSettingsClient(
      options.checker?.read ?? (async () => settings),
      options.checker?.save ??
        (async ({ agent, model, expectedAgent, ...change }) => {
          // As the Agent Manager: a model chosen for another agent is refused.
          if (
            expectedAgent !== undefined &&
            agent === undefined &&
            settings.agent !== expectedAgent
          )
            throw new CheckerAgentChanged(
              settings.agent === undefined ? {} : { agent: settings.agent }
            )
          const next = { ...settings, ...change }
          if (agent === null) delete next.agent
          else if (agent !== undefined) next.agent = agent
          if (model === null) delete next.model
          else if (model !== undefined) next.model = model
          return (settings = next)
        })
    ),
    session: (id) => {
      const given = options.chats?.[id]
      if (given) return given
      const existing = views.get(id)
      if (existing) return existing
      const { chat } = fakeChat()
      views.set(id, chat)
      return chat
    },
    renameSession: async ({ sessionId, title }) => {
      const updated = { ...getSession(sessionId), title }
      sessions.put(updated)
      return updated
    },
    setSessionConfig: async ({ sessionId, configId, value }) => {
      const previous = getSession(sessionId)
      const updated = { ...previous, config: { ...previous.config, [configId]: value } }
      sessions.put(updated)
      return updated
    },
    closeSession: async ({ sessionId }) => {
      const updated = { ...getSession(sessionId), closedAt: Date.now() }
      sessions.put(updated)
      return updated
    },
    removeSessionWorktree: async ({ sessionId }) => {
      const previous = getSession(sessionId)
      if (previous.checkout.type === "worktree")
        sessions.put({ ...previous, checkout: { ...previous.checkout, removed: true } })
    },
    cancelSession: async () => {},
    connection: connection.store,
    // The fake has no transport: trying again finds the connection as it is.
    reconnect: async () => connection.store.getSnapshot(),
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
    ...options.calls,
    coordinator: coordinator.coordinator,
    workflows: {
      enablements: enablements.collection as unknown as AppClient["workflows"]["enablements"],
      runs: runs.collection as unknown as AppClient["workflows"]["runs"],
      enablementState: fixed({ status: workflow?.enablementStatus ?? "live", position: undefined }),
      runState: fixed({ status: workflow?.runStatus ?? "live", position: undefined }),
      runsForWorkstream: (id) => workstreamRuns(id, runs.collection.values()),
      runsForWorkflow: (id) => workflowRuns(id, runs.collection.values()),
      runForSession: (session) => sessionRun(session, runs.collection),
      actions: actions.store,
      enable: unavailable,
      disable: unavailable,
      chooseVersion: unavailable,
      startRun: unavailable,
      cancelRun: unavailable,
      retry: unavailable,
      dismiss: (key) =>
        actions.set(actions.store.getSnapshot().filter((action) => action.key !== key)),
      start: () => {},
      cleanup: async () => {},
      ...workflow?.calls
    },
    writeTokens: {
      state: fixed({ status: "ready", snapshot: { accounts: [] } }),
      pending: fixed([]),
      open: () => () => {},
      refresh: () => {},
      read: async () => ({ accounts: [] }),
      set: unavailable,
      remove: unavailable,
      ...options.writeTokens
    }
  }
  return {
    client,
    /** The in-memory Coordinator: what an agent or another client writes, and its connection. */
    coordinator,
    putSession: sessions.put,
    finishSessionList: sessions.finish,
    /** What the workflow client reports while a request is being sent. */
    setWorkflowActions: actions.set,
    /** Inserts or replaces a project, as the list would, such as one removed. */
    putProject: projects.put,
    /** As the client reports its connection, such as a reconnection. */
    setConnection: connection.set,
    /** What `getAgentStatus` answers from now on. */
    setStatus: (agent: "claude" | "codex", next: AgentStatus) => {
      status[agent] = next
    }
  }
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
    coordinator: {
      url: "http://127.0.0.1:7430",
      clientToken: () => Promise.reject(new Error("No token in a test."))
    },
    ...(agentManager === undefined
      ? {}
      : {
          desktop: {
            notify: (notice) => notices.push(notice),
            setBadge: (count) => badges.push(count),
            agentManager: fixed(agentManager),
            coordinator: fixed<AgentManagerStatus>({ state: "running", version: "0.3.0" }),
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
