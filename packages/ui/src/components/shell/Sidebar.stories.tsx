import { expect, fn, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { AppMemoryProvider } from "../../AppMemory.tsx"
import { coordinatorUnavailable } from "../../lib/connection.ts"
import { groupSessions } from "../../lib/sessions.ts"
import { groupWorkstreams } from "../../lib/workstreams.ts"
import { projectsAsLastRead, projectsWaitingForCoordinator } from "../../lib/workstreamProjects.ts"
import { now, project, projectId, session, sessionId } from "../../test/fixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { loadRouter, withRouter } from "../../test/withRouter.tsx"
import { workstreams } from "../../test/workstreamFixtures.ts"
import { ConnectionState } from "../connection/ConnectionState.tsx"
import { Sidebar } from "./Sidebar.tsx"
import { findOption } from "../../test/options.ts"

const projects = [
  project(1, { name: "kunkodo" }),
  project(2, { name: "website" }),
  project(3, { name: "old-tool", removedAt: now })
]
const sessions = [
  session(1, { title: "Add the projects page", state: "running" }),
  session(2, {
    title: "Fix the reconnect loop",
    agent: "codex",
    state: "requires_action",
    pendingPermissions: 1
  }),
  session(3, { title: "Write the sidebar stories" }),
  session(4, { title: "Spike: Streamdown", closedAt: now }),
  session(5, {
    projectId: projectId(2),
    title: "Update the pricing table",
    agent: "codex",
    pendingQuestions: 1
  }),
  session(6, { projectId: projectId(3), title: "Port to Effect 4", closedAt: now })
]

const { title: _title, ...untitled } = session(1)

const footer = (
  <ConnectionState
    connection={{ status: "live" }}
    list="live"
    agentManager={{ state: "running", version: "0.1.0" }}
  />
)

const meta = preview.meta({
  component: Sidebar,
  loaders: [loadRouter],
  decorators: [
    (Story) => (
      <div className="h-[36rem] w-72 border">
        <AppMemoryProvider>
          <Story />
        </AppMemoryProvider>
      </div>
    ),
    withRouter
  ],
  args: {
    // Every host has a Coordinator (0027); the session stories keep its
    // section empty.
    workstreams: { groups: groupWorkstreams([]), ready: true },
    groups: groupSessions(projects, sessions),
    ready: true,
    showClosed: false,
    onShowClosedChange: fn(),
    agentWarnings: [],
    footer
  }
})

export const Sessions = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("heading", { name: "kunkodo" })).toBeInTheDocument()
    await expect(canvas.getByRole("link", { name: /Fix the reconnect loop/ })).toHaveAttribute(
      "data-activity",
      "needs-input"
    )
    await expect(canvas.getByRole("link", { name: /Add the projects page/ })).toHaveAttribute(
      "data-activity",
      "working"
    )
    // Closed sessions, and a removed project's, wait behind the toggle.
    await expect(canvas.queryByText("Spike: Streamdown")).toBeNull()
    // A removed project with only closed sessions waits behind the toggle too.
    await expect(canvas.queryByRole("heading", { name: /old-tool/ })).toBeNull()
    await expect(canvas.getByRole("link", { name: "New session in kunkodo" })).toBeInTheDocument()
    await expect(canvas.queryByRole("link", { name: "New session in old-tool" })).toBeNull()
  }
})

Sessions.test(
  "Show closed sessions asks for them",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Show closed sessions/ }))
    await expect(args.onShowClosedChange).toHaveBeenCalledWith(true)
  }
)

Sessions.test("the app's name leads home", noSnapshot, async ({ canvas }) => {
  // To what waits for the engineer.
  await expect(canvas.getByRole("link", { name: "Kunkodo" })).toHaveAttribute("href", "/")
})

export const ClosedShown = meta.story({
  args: { showClosed: true },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: /Spike: Streamdown/ })).toHaveAttribute(
      "data-activity",
      "closed"
    )
    await expect(canvas.getByRole("heading", { name: "old-tool (removed)" })).toBeInTheDocument()
    await expect(canvas.getByRole("button", { name: /Show closed sessions/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  }
})

const warnings = [
  {
    agent: "claude",
    message: "Claude 2.1.1 is too old. Update it to version 2.1.326 or later, then check again."
  },
  {
    agent: "codex",
    message: "Codex is not logged in. Run `codex login` in a terminal, then check again."
  }
] as const

/** The foot while the Agent Manager does not answer: one line, the height it has when connected. */
export const Reconnecting = meta.story({
  args: {
    footer: (
      <ConnectionState
        connection={{ status: "retrying" }}
        list="retrying"
        agentManager={{ state: "running", version: "0.1.0" }}
      />
    )
  },
  async play({ canvas }) {
    const status = canvas.getByRole("status", { name: "Connection to the Agent Manager" })
    await expect(status).toHaveTextContent("Reconnecting…")
    await expect(status.getBoundingClientRect().height).toBeLessThanOrEqual(16)
  }
})

export const AgentWarnings = meta.story({
  args: { agentWarnings: warnings, onCheckAgents: fn() }
})

AgentWarnings.test(
  "Check again asks for another check",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await expect(args.onCheckAgents).toHaveBeenCalledOnce()
  }
)

export const CheckingAgents = meta.story({
  args: { agentWarnings: warnings, onCheckAgents: fn(), checkingAgents: true },
  async play({ canvas }) {
    await expect(canvas.getByRole("button", { name: "Checking…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

export const NoProjects = meta.story({
  args: { groups: [] },
  async play({ canvas }) {
    await expect(canvas.getByText("No projects yet.")).toBeInTheDocument()
    await expect(canvas.getByRole("link", { name: "Register a project" })).toBeInTheDocument()
  }
})

export const Loading = meta.story({ args: { groups: [], ready: false } })

export const Untitled = meta.story({
  args: {
    groups: groupSessions([project(1, { name: "kunkodo" })], [untitled])
  }
})

export const CheckAgainOffline = meta.story({
  args: {
    agentWarnings: warnings,
    onCheckAgents: fn(),
    checkUnavailable: "Not connected to the Agent Manager."
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("button", { name: "Check again" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

CheckAgainOffline.test(
  "Check again does nothing while offline",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await expect(args.onCheckAgents).not.toHaveBeenCalled()
  }
)

const byStage = groupWorkstreams(workstreams)

/** Workstreams by stage above the projects: active, then backlog; done waits behind its toggle. */
export const Workstreams = meta.story({
  args: { workstreams: { groups: byStage, ready: true } },
  async play({ canvas }) {
    await expect(canvas.getByRole("heading", { name: "Workstreams" })).toBeInTheDocument()
    await expect(canvas.getByRole("heading", { name: "Active (2)" })).toBeInTheDocument()
    await expect(canvas.queryByRole("link", { name: "Agent Manager core" })).toBeNull()
  }
})

Workstreams.test(
  "links each workstream to its page, and New workstream to the form",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: "Workstream Coordinator core" })).toHaveAttribute(
      "href",
      `/workstreams/${workstreams[0]!.id}`
    )
    await expect(canvas.getByRole("link", { name: "New workstream" })).toHaveAttribute(
      "href",
      "/workstreams/new"
    )
    // Sessions stay reachable beside them.
    await expect(canvas.getByRole("link", { name: /Fix the reconnect loop/ })).toBeInTheDocument()
  }
)

/** The done workstreams shown on request. */
export const DoneWorkstreamsShown = meta.story({
  args: { workstreams: { groups: byStage, ready: true } },
  async play({ canvas, userEvent }) {
    const done = canvas.getByRole("button", { name: "Done (2)" })
    await expect(done).toHaveAttribute("aria-expanded", "false")
    await userEvent.click(done)
    await expect(done).toHaveAttribute("aria-expanded", "true")
    await expect(canvas.getByRole("link", { name: "Agent Manager core" })).toBeInTheDocument()
  }
})

DoneWorkstreamsShown.test(
  "Done folds the list again",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const toggle = canvas.getByRole("button", { name: "Done (2)" })
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await userEvent.click(toggle)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(canvas.queryByRole("link", { name: "Agent Manager core" })).toBeNull()
  }
)

export const ActiveWorkstreamsFolded = meta.story({
  args: { workstreams: { groups: byStage, ready: true } },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Active (2)" }))
  }
})

ActiveWorkstreamsFolded.test(
  "controls its own list and opens with the keyboard",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const toggle = canvas.getByRole("button", { name: "Active (2)" })
    const list = canvasElement.ownerDocument.getElementById(toggle.getAttribute("aria-controls")!)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(list).not.toBeVisible()
    await expect(canvas.getByRole("link", { name: "Inbox and checker" })).toBeVisible()
    await expect(toggle).toHaveFocus()
    await userEvent.keyboard("{Enter}")
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(list).toBeVisible()
    await expect(canvas.getByRole("link", { name: "Workstream Coordinator core" })).toBeVisible()
  }
)

export const BacklogWorkstreamsFolded = meta.story({
  args: { workstreams: { groups: byStage, ready: true } },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Backlog (2)" }))
  }
})

BacklogWorkstreamsFolded.test(
  "folds only the backlog",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const toggle = canvas.getByRole("button", { name: "Backlog (2)" })
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(canvas.queryByRole("link", { name: "Inbox and checker" })).toBeNull()
    await expect(canvas.getByRole("link", { name: "Workstream Coordinator core" })).toBeVisible()
    await userEvent.click(toggle)
    await expect(canvas.getByRole("link", { name: "Inbox and checker" })).toBeVisible()
  }
)

/** No workstream yet: a line, and New workstream. */
export const NoWorkstreams = meta.story({
  args: { workstreams: { groups: groupWorkstreams([]), ready: true } },
  async play({ canvas }) {
    await expect(canvas.getByText("No workstreams yet")).toBeInTheDocument()
  }
})

/** The Coordinator's feed not caught up yet: an empty list says nothing. */
export const WorkstreamsLoading = meta.story({
  args: { workstreams: { groups: groupWorkstreams([]), ready: false } },
  async play({ canvas }) {
    await expect(canvas.getByText("Loading workstreams…")).toBeInTheDocument()
  }
})

/**
 * The Coordinator unavailable: the workstreams as the cache last read them,
 * muted, under a line that says so (0027).
 */
export const WorkstreamsUnavailable = meta.story({
  args: {
    workstreams: {
      groups: byStage,
      ready: false,
      unavailable: coordinatorUnavailable({ status: "retrying" })
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText("Coordinator unavailable")).toBeInTheDocument()
    await expect(
      canvas.getByRole("link", { name: "Workstream Coordinator core" })
    ).toBeInTheDocument()
  }
})

WorkstreamsUnavailable.test(
  "says why the list is not current, to a screen reader too",
  noSnapshot,
  async ({ canvas }) => {
    const section = canvas.getByRole("region", { name: "Workstreams" })
    await expect(section).toHaveAccessibleDescription(/Workstreams show what was last read/)
    await expect(canvas.getByRole("link", { name: "Workstream Coordinator core" })).toHaveClass(
      "text-muted-foreground"
    )
  }
)

/** Connecting, as when the app opens: the cached workstreams, muted, until it connects. */
export const WorkstreamsConnecting = meta.story({
  args: {
    workstreams: {
      groups: byStage,
      ready: false,
      unavailable: coordinatorUnavailable({ status: "connecting" })
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText("Connecting…")).toBeInTheDocument()
  }
})

// Workstreams 1, 2 and 5 have sessions in kunkodo; 1 in old-tool too; none in website.
const byProject = {
  projects: projects.slice(0, 2),
  workstreams: new Map([
    [projectId(1), new Set([workstreams[0]!.id, workstreams[1]!.id, workstreams[4]!.id])],
    [projectId(3), new Set([workstreams[0]!.id])]
  ])
}

const chooseProject = async (
  canvasElement: HTMLElement,
  userEvent: { click: (element: Element) => Promise<void> },
  name: string
) => {
  const page = within(canvasElement.ownerDocument.body)
  await userEvent.click(page.getByRole("combobox", { name: "Workstreams in project" }))
  await userEvent.click(await findOption(canvasElement, name))
}

/** The workstreams narrowed to one project: those with a session in it. */
export const WorkstreamsInProject = meta.story({
  args: { workstreams: { groups: byStage, ready: true, byProject } },
  async play({ canvasElement, canvas, userEvent }) {
    await chooseProject(canvasElement, userEvent, "kunkodo")
    await expect(canvas.queryByRole("link", { name: "Inbox and checker" })).toBeNull()
  }
})

WorkstreamsInProject.test(
  "shows only the project's workstreams, done ones counted, and all again on request",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    await expect(canvas.getByRole("link", { name: "Workstream Coordinator core" })).toBeVisible()
    await expect(canvas.getByRole("link", { name: "Desktop packaging" })).toBeVisible()
    await expect(canvas.queryByRole("heading", { name: /^Backlog/ })).toBeNull()
    await userEvent.click(canvas.getByRole("button", { name: "Done (1)" }))
    await expect(canvas.getByRole("button", { name: "Done (1)" })).toHaveAttribute(
      "aria-expanded",
      "true"
    )
    await expect(canvas.getByRole("link", { name: "Agent Manager core" })).toBeVisible()
    await expect(canvas.queryByRole("link", { name: "Repository scaffolding" })).toBeNull()
    await userEvent.click(canvas.getByRole("button", { name: "Active (2)" }))
    await chooseProject(canvasElement, userEvent, "website")
    await canvas.findByText("No workstreams in website")
    await chooseProject(canvasElement, userEvent, "All projects")
    await expect(canvas.getByRole("link", { name: "Inbox and checker" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Active (2)" })).toHaveAttribute(
      "aria-expanded",
      "false"
    )
    await expect(canvas.getByRole("button", { name: "Done (2)" })).toHaveAttribute(
      "aria-expanded",
      "true"
    )
  }
)

/** A project no workstream touches: a line that says so. */
export const ProjectWithNoWorkstreams = meta.story({
  args: { workstreams: { groups: byStage, ready: true, byProject } },
  async play({ canvasElement, canvas, userEvent }) {
    await chooseProject(canvasElement, userEvent, "website")
    await expect(canvas.getByText("No workstreams in website")).toBeInTheDocument()
  }
})

/**
 * Narrowed to a project while the feeds catch up: what is known so far, and a
 * line that it may be short; no "no workstreams" while the list is not final.
 */
export const WorkstreamsInProjectWhileFeedsCatchUp = meta.story({
  args: {
    workstreams: {
      groups: byStage,
      ready: true,
      byProject: { ...byProject, waiting: projectsWaitingForCoordinator }
    }
  },
  async play({ canvasElement, canvas, userEvent }) {
    await chooseProject(canvasElement, userEvent, "website")
    await expect(canvas.getByText("Still reading sessions…")).toBeInTheDocument()
    await expect(canvas.queryByText("No workstreams in website")).toBeNull()
  }
})

WorkstreamsUnavailable.test(
  "narrowed to a project, says only that the list is as last read, not that it is reading",
  {
    ...noSnapshot,
    args: {
      workstreams: {
        groups: byStage,
        ready: false,
        unavailable: coordinatorUnavailable({ status: "retrying" }),
        byProject: { ...byProject, waiting: projectsAsLastRead }
      }
    }
  },
  async ({ canvas, canvasElement, userEvent }) => {
    await chooseProject(canvasElement, userEvent, "website")
    await expect(canvas.getByText("Coordinator unavailable")).toBeInTheDocument()
    await expect(canvas.queryByText("Still reading sessions…")).toBeNull()
    // Not final either: the record of sessions may have changed meanwhile.
    await expect(canvas.queryByText("No workstreams in website")).toBeNull()
  }
)

/** The inbox's count beside its entry, with a checker session marked in its project. */
export const InboxCount = meta.story({
  args: {
    inbox: { count: 3 },
    groups: groupSessions(projects, [
      ...sessions,
      session(20, {
        title: "Check of Step 4",
        agent: "codex",
        checker: {
          turn: 7,
          reportingSessionId: sessionId(1),
          workstreamId: workstreams[0]!.id
        }
      })
    ])
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: /^Inbox/ })).toHaveTextContent("3")
  }
})

InboxCount.test(
  "the inbox leads to its page, and the checker is marked",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: /^Inbox/ })).toHaveAttribute("href", "/inbox")
    await expect(canvas.getByRole("link", { name: /Check of Step 4/ })).toHaveTextContent("Checker")
  }
)

/** The count read from the cache while the Coordinator's log is not live: marked so. */
export const InboxCountStale = meta.story({
  args: {
    inbox: {
      count: 2,
      stale: "The Workstream Coordinator's log is not live: the count is as last read."
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: /^Inbox/ })).toHaveAccessibleName(
      /may be out of date/
    )
  }
})

/** Nothing in the inbox: the entry, with no count. */
export const InboxEmpty = meta.story({
  args: { inbox: { count: 0 } },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: "Inbox" })).toBeInTheDocument()
  }
})

/** The machine revoked by its team: the workstreams as last read, and why. */
export const WorkstreamsRevoked = meta.story({
  args: {
    workstreams: {
      groups: byStage,
      ready: false,
      unavailable: coordinatorUnavailable({ status: "revoked" }, "https://coordinator.team.example")
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText("Machine revoked")).toBeInTheDocument()
  }
})
