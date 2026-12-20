import {
  AgentCliMissing,
  type AgentDefaults,
  type AgentStatus,
  type CreatedSession as StartedSession,
  type Entry,
  type Session as CreatedSession
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../.storybook/preview.ts"
import { App } from "./App.tsx"
import type { AppClient } from "./AppContext.tsx"
import { appStory, loadedApp, type AppParameters } from "./test/appStory.tsx"
import {
  defaults,
  now,
  project,
  projectId,
  readyStatus,
  session,
  sessionId
} from "./test/fixtures.ts"
import { fixed } from "./test/fakeClient.ts"
import { held } from "./test/held.ts"
import { type FakeCoordinatorOptions, loseReplies } from "./test/fakeCoordinator.ts"
import { coreWorkstream, entryId, workstream, workstreams } from "./test/workstreamFixtures.ts"
import { noSnapshot } from "./test/storyTest.ts"
import { findOption } from "./test/options.ts"

const projects = [project(1, { name: "kunkodo" }), project(2, { name: "website" })]
const sessions = [
  session(1, { title: "Add the projects page", state: "running" }),
  session(2, { title: "Fix the reconnect loop", agent: "codex", pendingPermissions: 1 }),
  session(3, { title: "Spike: Streamdown", closedAt: now }),
  session(4, { projectId: projectId(2), title: "Update the pricing table", agent: "codex" })
]

/** A session as `createSession` answers with it: without the list's counts. */
const created = (n: number, fields: Parameters<typeof session>[1] = {}): CreatedSession => {
  const { pendingPermissions: _p, pendingQuestions: _q, ...made } = session(n, fields)
  return made
}

// The whole app over a fake client, at `parameters.app.path`; a story or test
// overrides parts of `parameters.app`, and the rest stays as here.
const meta = preview.meta({
  component: App,
  parameters: {
    layout: "fullscreen",
    app: { path: "/", client: () => ({ projects, sessions }) } satisfies AppParameters
  }
})

/** A decision an agent flagged for review, before any report of its session. */
const flagged: Entry = {
  id: entryId(50),
  workstreamId: coreWorkstream.id,
  author: { type: "agent", name: "Claude" },
  session: { id: sessionId(1), turn: 2 },
  createdAt: now,
  body: {
    type: "decision",
    choice: "Cache the project list",
    optionsRejected: "",
    rationale: "It is read on every page.",
    authority: "own-call",
    needsReview: true,
    supersedes: [],
    links: []
  }
}

/** The sidebar's Inbox entry, with its count. */
const inboxLink = (canvas: ReturnType<typeof within>) =>
  within(canvas.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: /^Inbox/ })

export const Home = meta.story({
  ...appStory,
  async play({ canvas }) {
    const sidebar = await canvas.findByRole("complementary", { name: "Projects and sessions" })
    await expect(sidebar).toHaveTextContent("Add the projects page")
    await expect(await canvas.findByRole("heading", { name: "Sessions" })).toBeInTheDocument()
  }
})

Home.test(
  "shows the connection in the sidebar, and opens a session from it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Connected")
    await expect(canvas.getByTestId("connection-detail")).toHaveTextContent("v0.1.0")
    await userEvent.click(canvas.getAllByRole("link", { name: /Fix the reconnect loop/ })[0]!)
    await expect(
      await canvas.findByRole("heading", { name: "Fix the reconnect loop" }, { timeout: 5000 })
    ).toBeInTheDocument()
  }
)

Home.test(
  "sets the dock badge and notifies when a session comes to need input",
  noSnapshot,
  async ({ loaded }) => {
    const { host, putSession } = loadedApp(loaded)
    await waitFor(() => expect(host.badges.at(-1)).toBe(1))
    putSession(session(1, { title: "Add the projects page", state: "requires_action" }))
    await waitFor(() => expect(host.badges.at(-1)).toBe(2))
    // Asked of the host, which shows it only while its window has no focus.
    await expect(host.notices).toEqual([
      {
        title: "Claude needs input",
        body: "Add the projects page (kunkodo)",
        sessionId: sessionId(1)
      }
    ])
  }
)

Home.test(
  "counts what comes to the inbox in the badge, and announces it",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: { client: () => ({ projects, sessions, coordinator: { workstreams } }) }
    }
  },
  async ({ canvas, loaded }) => {
    const { host, coordinator } = loadedApp(loaded)
    await waitFor(() => expect(host.badges.at(-1)).toBe(1))
    // Once the log is live, so that what it already held is not announced.
    await waitFor(() => expect(inboxLink(canvas)).toHaveAccessibleName(/^Inbox\s*1 item$/))
    coordinator.append({
      type: "entry",
      entry: flagged
    })
    await waitFor(() => expect(host.badges.at(-1)).toBe(2))
    await expect(host.notices).toEqual([
      {
        title: "Decisions to review",
        body: `1 decision to review, from Add the projects page in ${coreWorkstream.title}`
      }
    ])
    await expect(inboxLink(canvas)).toHaveTextContent("2")
  }
)

Home.test(
  "announces decisions once when a check closes their interval",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: { client: () => ({ projects, sessions, coordinator: { workstreams } }) }
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    const { host, coordinator } = loadedApp(loaded)
    await waitFor(() => expect(inboxLink(canvas)).toHaveAccessibleName(/^Inbox\s*1 item$/))
    coordinator.append({ type: "entry", entry: flagged })
    await waitFor(() => expect(host.notices).toHaveLength(1))
    coordinator.append({
      type: "entry",
      entry: {
        id: entryId(51),
        workstreamId: coreWorkstream.id,
        author: { type: "agent", name: "Claude" },
        createdAt: now,
        body: {
          type: "check",
          checkedTurn: { id: sessionId(1), turn: 3 },
          results: [
            {
              decisionId: flagged.id,
              result: "corroborated",
              reason: "The project list is cached."
            }
          ],
          undeclared: ""
        }
      }
    })
    // Once the inbox shows the check, the shell has seen the regrouped item.
    await userEvent.click(inboxLink(canvas))
    await canvas.findByText("The project list is cached.", {}, { timeout: 5000 })
    await expect(host.notices).toHaveLength(1)
  }
)

Home.test(
  "a clicked notification opens its session and focuses its heading",
  noSnapshot,
  async ({ canvas, loaded }) => {
    loadedApp(loaded).host.clickNotice(sessionId(2))
    const heading = await canvas.findByRole(
      "heading",
      { name: "Fix the reconnect loop", level: 1 },
      { timeout: 5000 }
    )
    // Focus follows the navigation to the new page's heading.
    await waitFor(() => expect(heading).toHaveFocus())
    await expect(document.title).toBe("Fix the reconnect loop · Kunkodo")
  }
)

export const Projects = meta.story({
  ...appStory,
  parameters: { app: { path: "/projects" } satisfies Partial<AppParameters> },
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "Projects" })).toBeInTheDocument()
    await expect(await canvas.findByTestId("project-list")).toHaveTextContent("1 open session")
  }
})

// Its tests change only the client's calls, so what this waits for holds in each.
export const NewSession = meta.story({
  ...appStory,
  parameters: { app: { path: `/projects/${projectId(1)}/new` } satisfies Partial<AppParameters> },
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "New session" })).toBeInTheDocument()
    // Prefetched by the route, for both agents.
    await waitFor(() =>
      expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Ask")
    )
  }
})

// Creating a session navigates to it as soon as the Agent Manager answers; the
// list feed brings its row a moment later, or much later when it is slow.
NewSession.test(
  "shows a created session before the list brings it",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects,
          sessions,
          calls: {
            // Answered, titled from the first prompt, but the list does not bring it.
            createSession: async ({ firstPrompt }) =>
              created(5, {
                title: firstPrompt.prompt
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join("")
              }),
            getSession: () => new Promise<never>(() => {})
          }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.type(
      await canvas.findByRole("textbox", { name: "First prompt" }),
      "Wire the chat"
    )
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    // Shown from the creation's answer, before the list has it.
    const heading = await canvas.findByRole("heading", { name: "Wire the chat", level: 1 })
    await expect(canvas.queryByRole("heading", { name: "No such session" })).toBeNull()
    loadedApp(loaded).putSession(session(5, { title: "Wire the chat", state: "running" }))
    await waitFor(() => expect(heading).toHaveTextContent("Wire the chat"))
  }
)

// A creation the Agent Manager answers when a test settles it.
const creating = held<Parameters<AppClient["createSession"]>, CreatedSession>()
const createdWhenSettled = {
  client: () => ({ projects, sessions, calls: { createSession: creating.fn } })
} satisfies Partial<AppParameters>

NewSession.test(
  "stays where the engineer went when the session is made meanwhile",
  { ...noSnapshot, parameters: { ...noSnapshot.parameters, app: createdWhenSettled } },
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "First prompt" }), "Made meanwhile")
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    creating.resolve(created(5, { title: "Made meanwhile" }))
    // The engineer stays where they went.
    await new Promise((resolve) => setTimeout(resolve, 300))
    await expect(canvas.getByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument()
    await expect(canvas.queryByRole("heading", { name: "Made meanwhile" })).toBeNull()
  }
)

NewSession.test(
  "the first form's answer does not leave a second form",
  { ...noSnapshot, parameters: { ...noSnapshot.parameters, app: createdWhenSettled } },
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "First prompt" }), "The first")
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    // Back to a new form, at the same address, for another session.
    await userEvent.click(canvas.getByRole("link", { name: "New session in kunkodo" }))
    const prompt = await canvas.findByRole("textbox", { name: "First prompt" })
    await userEvent.type(prompt, "The second")
    creating.resolve(created(5, { title: "The first" }))
    await new Promise((resolve) => setTimeout(resolve, 300))
    // The first form's answer does not take the engineer away from this one.
    await expect(canvas.getByRole("heading", { name: "New session", level: 1 })).toBeInTheDocument()
    await expect(canvas.getByRole("textbox", { name: "First prompt" })).toHaveValue("The second")
  }
)

// The first check of Claude says ready; the ones after take a long while.
const checkStatus = fn(
  ({ agent }: Parameters<AppClient["getAgentStatus"]>[0]): Promise<AgentStatus> => {
    if (agent !== "claude") return Promise.resolve(readyStatus.codex)
    return claudeChecks() === 1 ? Promise.resolve(readyStatus.claude) : new Promise(() => {})
  }
)
const claudeChecks = () => checkStatus.mock.calls.filter(([{ agent }]) => agent === "claude").length

NewSession.test(
  "a second refusal joins the status check under way",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects,
          sessions,
          calls: {
            getAgentStatus: checkStatus,
            createSession: async () => {
              throw new AgentCliMissing({ agent: "claude", requiredVersion: "2.1.326" })
            }
          }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "First prompt" }), "Fix the build")
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    await canvas.findByText(/Claude is not installed/)
    await waitFor(() => expect(claudeChecks()).toBe(2))
    // Refused again while that check runs: it is joined, not started over.
    await userEvent.click(start)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expect(claudeChecks()).toBe(2)
  }
)

/** Starts a session from the form, as the engineer does. */
const startFromForm = async (
  canvas: Pick<ReturnType<typeof within>, "findByRole" | "getByRole">,
  userEvent: {
    type: (element: Element, text: string) => Promise<void>
    click: (element: Element) => Promise<void>
  }
) => {
  await userEvent.type(await canvas.findByRole("textbox", { name: "First prompt" }), "Wire it")
  const start = await canvas.findByRole("button", { name: "Start Claude session" })
  await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
  await userEvent.click(start)
  await canvas.findByRole("heading", { name: "Wire it", level: 1 }, { timeout: 5000 })
}

/** A creation the Agent Manager answers with `start`, as how the session got into a workstream. */
const startedWith = (start: StartedSession["workstream"]) =>
  ({
    client: () => ({
      projects,
      sessions,
      calls: {
        createSession: async () => ({
          ...created(5, { title: "Wire it" }),
          ...(start === undefined ? {} : { workstream: start })
        })
      }
    })
  }) satisfies Partial<AppParameters>

NewSession.test(
  "a session started in a new workstream shows it once the Coordinator's feed has it",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      // The Agent Manager's write reached the Coordinator at cursor 2; the
      // page's feed has not seen it yet.
      app: startedWith({ type: "attached", workstreamId: coreWorkstream.id, cursor: 2 })
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    await startFromForm(canvas, userEvent)
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    // Not "none" because the feed is behind.
    await expect(bar.getByText("Not known yet")).toBeInTheDocument()
    const { coordinator } = loadedApp(loaded)
    coordinator.append({ type: "workstream", workstream: coreWorkstream })
    coordinator.append({
      type: "session_attached",
      attachment: { sessionId: sessionId(5), workstreamId: coreWorkstream.id, attachedAt: now }
    })
    await bar.findByRole("link", { name: coreWorkstream.title })
  }
)

NewSession.test(
  "a start whose reply was lost is not known, never in none",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: startedWith({ type: "failed", reason: "unconfirmed" })
    }
  },
  async ({ canvas, userEvent }) => {
    await startFromForm(canvas, userEvent)
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    await expect(bar.getByText("Not known yet")).toBeInTheDocument()
    await expect(bar.queryByText("None")).toBeNull()
  }
)

NewSession.test(
  "a start that wrote nothing is in none, and says why",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: startedWith({ type: "failed", reason: "listener" })
    }
  },
  async ({ canvas, userEvent }) => {
    await startFromForm(canvas, userEvent)
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    await expect(await bar.findByText("None")).toBeInTheDocument()
    await expect(
      bar.getByText(/The Agent Manager could not reach the Workstream Coordinator/)
    ).toBeInTheDocument()
  }
)

/** Creating a workstream, from the sidebar's New workstream. */
export const NewWorkstream = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: "/workstreams/new",
      client: () => ({ projects, sessions, coordinator: { workstreams } })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "New workstream", level: 1 })
    await canvas.findByRole("link", { name: coreWorkstream.title })
  }
})

NewWorkstream.test(
  "creating one opens its page, and the sidebar lists it in the backlog",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), "Import the records")
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Brief (optional)" }),
      "Move the markdown records into the Coordinator."
    )
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    await canvas.findByRole("heading", { name: "Import the records", level: 1 }, { timeout: 5000 })
    await canvas.findByText("Move the markdown records into the Coordinator.")
    await expect(canvas.getByText("Backlog", { selector: "main span" })).toBeInTheDocument()
    await expect(canvas.getByRole("link", { name: "Import the records" })).toHaveAttribute(
      "aria-current",
      "page"
    )
  }
)

NewWorkstream.test(
  "Retry after a lost reply creates it once, and keeps a title changed meanwhile",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects,
          sessions,
          coordinator: { workstreams, intercept: loseReplies(["CreateWorkstream"]) }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, userEvent }) => {
    const title = canvas.getByRole("textbox", { name: "Title" })
    await userEvent.type(title, "Import")
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    const retry = await canvas.findByRole("button", { name: "Retry" })
    await userEvent.type(title, " the records")
    await userEvent.click(retry)
    // Retry sends what was submitted, under its key: made once.
    await canvas.findByRole("heading", { name: "Import", level: 1 }, { timeout: 5000 })
    const sidebar = within(canvas.getByRole("complementary", { name: "Projects and sessions" }))
    await expect(sidebar.getAllByRole("link", { name: "Import" })).toHaveLength(1)
    // The newer title waits in the form.
    await userEvent.click(sidebar.getByRole("link", { name: "New workstream" }))
    await expect(await canvas.findByRole("textbox", { name: "Title" })).toHaveValue(
      "Import the records"
    )
  }
)

NewWorkstream.test(
  "Retry clears the form only if the whole draft is still what was created",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects,
          sessions,
          coordinator: { workstreams, intercept: loseReplies(["CreateWorkstream"]) }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), "Import")
    const brief = canvas.getByRole("textbox", { name: "Brief (optional)" })
    await userEvent.type(brief, "Move them.")
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    const retry = await canvas.findByRole("button", { name: "Retry" })
    // Only the brief changes: title and brief are one draft, kept whole.
    await userEvent.type(brief, " All of them.")
    await userEvent.click(retry)
    await canvas.findByRole("heading", { name: "Import", level: 1 }, { timeout: 5000 })
    const sidebar = within(canvas.getByRole("complementary", { name: "Projects and sessions" }))
    await userEvent.click(sidebar.getByRole("link", { name: "New workstream" }))
    await expect(await canvas.findByRole("textbox", { name: "Title" })).toHaveValue("Import")
    await expect(canvas.getByRole("textbox", { name: "Brief (optional)" })).toHaveValue(
      "Move them. All of them."
    )
  }
)

// The creation commits and the feed shows it; its answer waits for the test.
let answerCreation: PromiseWithResolvers<void> | undefined
const heldAnswer = (rpc: Parameters<NonNullable<FakeCoordinatorOptions["intercept"]>>[0]) => ({
  CreateWorkstream: ((input, options) =>
    Effect.tap(rpc.CreateWorkstream(input, options), () =>
      Effect.promise(() => answerCreation!.promise)
    )) satisfies typeof rpc.CreateWorkstream
})

NewWorkstream.test(
  "a creation answered after the engineer set off elsewhere leaves them there",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => {
          answerCreation = Promise.withResolvers()
          return { projects, sessions, coordinator: { workstreams, intercept: heldAnswer } }
        }
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), "Left behind")
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    const sidebar = within(canvas.getByRole("complementary", { name: "Projects and sessions" }))
    await sidebar.findByRole("link", { name: "Left behind" })
    // The engineer sets off, and the answer comes before the page has changed.
    sidebar.getByRole("link", { name: "Desktop packaging" }).click()
    answerCreation!.resolve()
    await canvas.findByRole("heading", { name: "Desktop packaging", level: 1 }, { timeout: 5000 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    await expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent("Desktop packaging")
  }
)

// Answered as made, while the feed drops; the feed shows it only when the test says.
const late = workstream(77, { title: "Shown late", stage: "backlog" })

NewWorkstream.test(
  "a creation the feed has not shown waits on the form, then opens once it shows",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects,
          sessions,
          coordinator: {
            workstreams,
            dropFeedsOn: ["CreateWorkstream"],
            handlers: {
              CreateWorkstream: () => Effect.succeed({ workstream: late, cursor: 99 })
            }
          }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), "Shown late")
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    await canvas.findByText("Created. The Workstream Coordinator's feed has not shown it yet.")
    await expect(canvas.getByRole("heading", { name: "New workstream", level: 1 })).toBeVisible()
    loadedApp(loaded).coordinator.append({ type: "workstream", workstream: late })
    await canvas.findByRole("heading", { name: "Shown late", level: 1 }, { timeout: 5000 })
  }
)

/**
 * The Workstream Coordinator gone after the page read it: the notice says so
 * and offers Retry, the sidebar's workstreams are what the cache last read,
 * muted, and the sessions are there as ever (0027).
 */
export const CoordinatorUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({ projects, sessions, coordinator: { workstreams } })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas, loaded }) {
    const sidebar = await canvas.findByRole("complementary", { name: "Projects and sessions" })
    await within(sidebar).findByRole("link", { name: coreWorkstream.title }, { timeout: 5000 })
    loadedApp(loaded).coordinator.setConnection({ status: "retrying" })
    await waitFor(() =>
      expect(canvas.getByRole("status", { name: "Workstream Coordinator" })).toHaveTextContent(
        "The Workstream Coordinator does not answer."
      )
    )
  }
})

CoordinatorUnavailable.test(
  "keeps sessions and the cached workstreams, and offers Retry",
  noSnapshot,
  async ({ canvas }) => {
    const sidebar = canvas.getByRole("complementary", { name: "Projects and sessions" })
    await expect(within(sidebar).getByText("Coordinator unavailable")).toBeInTheDocument()
    await expect(sidebar).toHaveTextContent("Add the projects page")
    await expect(canvas.getByRole("button", { name: "Retry now" })).toBeEnabled()
    await expect(canvas.getByRole("status", { name: "Workstream Coordinator" })).toHaveTextContent(
      "The Workstream Coordinator does not answer."
    )
  }
)

/**
 * The desktop could not start the Coordinator: why, and Start, beside the
 * sessions, which work without it.
 */
export const CoordinatorFailed = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({ projects, sessions, coordinator: { connection: { status: "retrying" } } }),
      host: [
        { state: "running", version: "0.1.0" },
        {
          coordinator: fixed({
            state: "failed",
            problem:
              "The Workstream Coordinator stopped as it started, 3 times. See its log at /Users/engineer/Library/Logs/Kunkodo/workstream-coordinator.log."
          }),
          startCoordinator: fn(async () => {})
        }
      ]
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await canvas.findByRole("button", { name: "Start Coordinator" }, { timeout: 5000 })
  }
})

CoordinatorFailed.test(
  "starts it from the notice",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Start Coordinator" }))
    await expect(loadedApp(loaded).host.config.desktop?.startCoordinator).toHaveBeenCalledOnce()
  }
)

export const Session = meta.story({
  ...appStory,
  parameters: { app: { path: `/sessions/${sessionId(1)}` } satisfies Partial<AppParameters> },
  async play({ canvas }) {
    await expect(
      await canvas.findByRole("heading", { name: "Add the projects page" }, { timeout: 5000 })
    ).toBeInTheDocument()
    await expect(
      canvas.getByRole("link", { name: /Add the projects page/, current: "page" })
    ).toBeInTheDocument()
  }
})

export const Settings = meta.story({
  ...appStory,
  parameters: { app: { path: "/settings" } satisfies Partial<AppParameters> },
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "Settings" })).toBeInTheDocument()
  }
})

// A save the Agent Manager answers when a test settles it.
const saving = held<Parameters<AppClient["setAgentDefaultMode"]>, AgentDefaults>()

Settings.test(
  "keeps a save locked across pages until it is answered",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({ projects, sessions, calls: { setAgentDefaultMode: saving.fn } })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, canvasElement, userEvent }) => {
    const codex = () => within(canvas.getByRole("region", { name: "Codex" }))
    const select = () => codex().getByRole("combobox", { name: "Default mode" })
    await waitFor(() => expect(select()).toHaveTextContent("Workspace"))
    await userEvent.click(select())
    await userEvent.click(await findOption(canvasElement, /^Read only/))
    await userEvent.click(codex().getByRole("button", { name: "Save" }))
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    // Still saving, and locked: no newer choice for the answer to overwrite.
    await expect(codex().getByRole("button", { name: "Saving…" })).toBeInTheDocument()
    await expect(select()).toBeDisabled()
    saving.resolve({ mode: "read-only", standardMode: "workspace" })
    await expect(await codex().findByText("Saved.")).toBeInTheDocument()
    await expect(select()).toHaveTextContent("Read only")
    // A choice after the answer stays.
    await userEvent.click(select())
    await userEvent.click(await findOption(canvasElement, /^Workspace, never ask/))
    await expect(select()).toHaveTextContent("Workspace, never ask")
    await expect(codex().getByText("Not saved yet.")).toBeInTheDocument()
  }
)

const readDefaultsNow = async ({
  agent
}: Parameters<AppClient["getAgentDefaults"]>[0]): Promise<AgentDefaults> =>
  agent === "claude" ? defaults.claude : defaults.codex
const readDefaults = fn(readDefaultsNow)
const startSession = fn(
  (_input: Parameters<AppClient["createSession"]>[0]) => new Promise<never>(() => {})
)

Settings.test(
  "an older read does not overwrite a saved mode",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects,
          sessions,
          calls: {
            getAgentDefaults: readDefaults,
            setAgentDefaultMode: async ({ mode }) => ({ mode, standardMode: "workspace" }),
            createSession: startSession
          }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, canvasElement, loaded, userEvent }) => {
    const codex = () => within(canvas.getByRole("region", { name: "Codex" }))
    const select = () => codex().getByRole("combobox", { name: "Default mode" })
    await waitFor(() => expect(select()).toHaveTextContent("Workspace"))
    // A reconnection asks for the defaults again; that read is slow, and
    // answers as the Agent Manager read it before the save.
    const slow: Array<() => void> = []
    readDefaults.mockImplementation(
      (input) => new Promise((resolve) => slow.push(() => resolve(readDefaultsNow(input))))
    )
    const { setConnection } = loadedApp(loaded)
    setConnection({ status: "retrying" })
    setConnection({ status: "live" })
    await userEvent.click(select())
    await userEvent.click(await findOption(canvasElement, /^Read only/))
    await userEvent.click(codex().getByRole("button", { name: "Save" }))
    await expect(await codex().findByText("Saved.")).toBeInTheDocument()
    // The read that began before the save answers after it.
    readDefaults.mockImplementation(readDefaultsNow)
    for (const answer of slow.splice(0)) answer()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expect(select()).toHaveTextContent("Read only")
    // And a new session starts in the mode saved.
    await userEvent.click(canvas.getByRole("link", { name: "New session in kunkodo" }))
    await userEvent.click(await canvas.findByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Read only")
    await userEvent.type(canvas.getByRole("textbox", { name: "First prompt" }), "Review")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await waitFor(() =>
      expect(startSession.mock.calls.at(-1)?.[0]).toMatchObject({ mode: "read-only" })
    )
  }
)

Settings.test(
  "keeps an unsaved choice across pages",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const codex = () => within(canvas.getByRole("region", { name: "Codex" }))
    await waitFor(() =>
      expect(codex().getByRole("combobox", { name: "Default mode" })).toHaveTextContent("Workspace")
    )
    await userEvent.click(codex().getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await findOption(canvasElement, /^Read only/))
    await expect(codex().getByText("Not saved yet.")).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    // Still chosen, and still marked.
    await expect(codex().getByRole("combobox", { name: "Default mode" })).toHaveTextContent(
      "Read only"
    )
    await expect(codex().getByText("Not saved yet.")).toBeInTheDocument()
  }
)

/** The first run: no projects yet, and neither agent ready, each saying what to do. */
export const FirstRun = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        status: {
          codex: { found: false, requiredVersion: "0.177.4", loggedIn: false },
          claude: { ...readyStatus.claude, loggedIn: false }
        }
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await expect(
      await canvas.findByRole("heading", { name: "Welcome to Kunkodo" })
    ).toBeInTheDocument()
    const warnings = await canvas.findByRole("list", { name: "Agent warnings" })
    // What is wrong, and what to do about it.
    await waitFor(() =>
      expect(warnings).toHaveTextContent(
        "Codex is not installed. Install version 0.177.4 or later, then check again."
      )
    )
    await expect(warnings).toHaveTextContent("Run `claude` in a terminal and log in")
  }
})

FirstRun.test(
  "clears each warning once its agent is ready",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const { setStatus } = loadedApp(loaded)
    const warnings = canvas.getByRole("list", { name: "Agent warnings" })
    // The engineer installs Codex in a terminal and comes back to the window.
    setStatus("codex", readyStatus.codex)
    window.dispatchEvent(new Event("focus"))
    await waitFor(() => expect(warnings).not.toHaveTextContent("Codex"))
    // And logs Claude in, then asks.
    setStatus("claude", readyStatus.claude)
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await waitFor(() => expect(canvas.queryByRole("list", { name: "Agent warnings" })).toBeNull())
  }
)

/** An address with no page. */
export const NotFound = meta.story({
  ...appStory,
  parameters: { app: { path: "/nowhere" } satisfies Partial<AppParameters> },
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "Nothing here" })).toBeInTheDocument()
  }
})

// Opened at an address with no page, as from a notification or a link: there
// is nothing to go back to, so it goes Home.
NotFound.test(
  "Go back goes Home when nothing is behind it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Go back" }))
    const home = await canvas.findByRole("heading", { name: "Sessions" })
    await waitFor(() => expect(home).toHaveFocus())
  }
)

// Reached from another page: going back returns to it, not Home.
NotFound.test(
  "Go back returns to the page before",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: { path: ["/projects", "/nowhere"] } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Go back" }))
    const previous = await canvas.findByRole("heading", { name: "Projects" })
    await waitFor(() => expect(previous).toHaveFocus())
  }
)

// Asking for the session fails; asking again takes a moment, as over a slow connection.
const lookUp = fn(async (_input: Parameters<AppClient["getSession"]>[0]): Promise<never> => {
  if (lookUp.mock.calls.length > 1) await new Promise((resolve) => setTimeout(resolve, 200))
  throw { _tag: "RpcClientError" }
})

/** A session the Agent Manager could not be asked for, with Retry. */
export const SessionLookupFailed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/sessions/${sessionId(5)}`,
      client: () => ({ projects, sessions, calls: { getSession: lookUp } })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Could not load the session" })
    await canvas.findByRole("button", { name: "Retry" })
  }
})

SessionLookupFailed.test(
  "says it could not ask, and Retry keeps focus through a second failure",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    // Says it failed, not that it is still loading.
    const heading = canvas.getByRole("heading", { level: 1 })
    await expect(heading).toHaveTextContent("Could not load the session")
    // Not known to be missing: the Agent Manager could not be asked.
    await expect(heading.closest("[data-session-page]")).toHaveTextContent(
      "the Agent Manager could not be asked"
    )
    await expect(canvas.queryByRole("heading", { name: "No such session" })).toBeNull()
    // Not a dead end, and the keyboard stays where it was, through a second failure.
    const retry = canvas.getByRole("button", { name: "Retry" })
    await userEvent.click(retry)
    await waitFor(() => expect(lookUp).toHaveBeenCalledTimes(2))
    await expect(retry).toHaveTextContent("Retrying…")
    // Loading again while it asks, on the same heading.
    await expect(heading).toHaveTextContent("Loading the session…")
    await expect(retry).toHaveFocus()
    // Exactly "Retry": "Retrying…" contains it.
    await waitFor(() => expect(retry).toHaveTextContent(/^Retry$/))
    await expect(heading).toHaveTextContent("Could not load the session")
    await expect(retry).toHaveFocus()
  }
)

SessionLookupFailed.test(
  "Retry waits for the connection and says why",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const retry = canvas.getByRole("button", { name: "Retry" })
    loadedApp(loaded).setConnection({ status: "retrying" })
    // Waits for the connection, and says why.
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"))
    await expect(retry).toHaveAccessibleDescription(/does not answer/)
    // Still failed, not loading: nothing is being asked.
    await expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Could not load the session"
    )
  }
)

export const SessionMissing = meta.story({
  ...appStory,
  parameters: { app: { path: `/sessions/${sessionId(9)}` } satisfies Partial<AppParameters> },
  async play({ canvas }) {
    // The Agent Manager said so.
    await expect(
      await canvas.findByRole("heading", { name: "No such session" })
    ).toBeInTheDocument()
  }
})

const startAgentManager = fn(async () => {})

export const AgentManagerStopped = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: "/projects",
      client: () => ({ projects, sessions, connection: { status: "unproven", step: "token" } }),
      host: [{ state: "stopped" }, { startAgentManager }]
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    // In the main area, with what to do.
    const notice = await canvas.findByText("The Agent Manager is stopped.")
    await expect(notice.closest("#connection-notice")).toHaveTextContent(
      "Start it here, or with Start Agent Manager in the app's menu."
    )
    await expect(
      await canvas.findByRole("button", { name: "Register" })
    ).toHaveAccessibleDescription("Not connected to the Agent Manager.")
  }
})

AgentManagerStopped.test(
  "starts the Agent Manager from the notice",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    // The desktop app's own start, from the notice.
    await userEvent.click(canvas.getByRole("button", { name: "Start Agent Manager" }))
    await waitFor(() => expect(startAgentManager).toHaveBeenCalledOnce())
  }
)
