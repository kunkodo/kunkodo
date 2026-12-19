import { AgentCliMissing } from "@kunkodo/protocol"
import { createMemoryHistory } from "@tanstack/react-router"
import { expect, waitFor, within } from "storybook/test"
import preview from "../.storybook/preview.ts"
import { App } from "./App.tsx"
import { fakeClient, fakeHost } from "./test/fakeClient.ts"
import {
  defaults,
  now,
  project,
  projectId,
  readyStatus,
  session,
  sessionId
} from "./test/fixtures.ts"

const projects = [project(1, { name: "kunkodo" }), project(2, { name: "website" })]
const sessions = [
  session(1, { title: "Add the projects page", state: "running" }),
  session(2, { title: "Fix the reconnect loop", agent: "codex", pendingPermissions: 1 }),
  session(3, { title: "Spike: Streamdown", closedAt: now }),
  session(4, { projectId: projectId(2), title: "Update the pricing table", agent: "codex" })
]

/**
 * The whole app over a fake client, at `path`; or at the last of several
 * paths, with the others behind it in the history.
 */
const app = (
  path: string | readonly [string, ...string[]],
  options: Parameters<typeof fakeClient>[0] = { projects, sessions }
) => {
  const { client, putSession, setStatus, setConnection } = fakeClient(options)
  const host = fakeHost()
  return {
    host,
    client,
    putSession,
    setStatus,
    setConnection,
    element: (
      <App
        config={host.config}
        client={client}
        history={createMemoryHistory({
          initialEntries: typeof path === "string" ? [path] : [...path]
        })}
      />
    )
  }
}

const meta = preview.meta({
  component: App,
  parameters: { layout: "fullscreen" }
})

export const Home = meta.story({
  render: () => app("/").element,
  async play({ canvas, userEvent }) {
    const sidebar = await canvas.findByRole("complementary", { name: "Projects and sessions" })
    await expect(sidebar).toHaveTextContent("Add the projects page")
    await expect(await canvas.findByRole("heading", { name: "Sessions" })).toBeInTheDocument()
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Connected")
    await expect(canvas.getByTestId("agent-manager")).toHaveTextContent("running, version 0.1.0")
    await userEvent.click(canvas.getAllByRole("link", { name: /Fix the reconnect loop/ })[0]!)
    await expect(
      await canvas.findByRole("heading", { name: "Fix the reconnect loop" }, { timeout: 5000 })
    ).toBeInTheDocument()
  }
})

export const ProjectsPage = meta.story({
  render: () => app("/projects").element,
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "Projects" })).toBeInTheDocument()
    await expect(await canvas.findByTestId("project-list")).toHaveTextContent("1 open session")
  }
})

export const NewSession = meta.story({
  render: () => app(`/projects/${projectId(1)}/new`).element,
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "New session" })).toBeInTheDocument()
    // Prefetched by the route, for both agents.
    await waitFor(() =>
      expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Ask")
    )
  }
})

export const Session = meta.story({
  render: () => app(`/sessions/${sessionId(1)}`).element,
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
  render: () => app("/settings").element,
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "Settings" })).toBeInTheDocument()
  }
})

let firstRun: ReturnType<typeof app> | undefined
export const FirstRun = meta.story({
  render: () => {
    firstRun = app("/", {
      status: {
        codex: { found: false, requiredVersion: "0.177.4", loggedIn: false },
        claude: { ...readyStatus.claude, loggedIn: false }
      }
    })
    return firstRun.element
  },
  async play({ canvas, userEvent }) {
    if (firstRun === undefined) throw new Error("The story has not rendered.")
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
    // The engineer installs Codex in a terminal and comes back to the window.
    firstRun.setStatus("codex", readyStatus.codex)
    window.dispatchEvent(new Event("focus"))
    await waitFor(() => expect(warnings).not.toHaveTextContent("Codex"))
    // And logs Claude in, then asks.
    firstRun.setStatus("claude", readyStatus.claude)
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await waitFor(() => expect(canvas.queryByRole("list", { name: "Agent warnings" })).toBeNull())
  }
})

// A client and host of their own each time a story renders, for its play
// function to drive and read.
let current: ReturnType<typeof app> | undefined
const renderFresh = () => {
  current = app("/", { projects, sessions })
  return current.element
}
const rendered = () => {
  if (current === undefined) throw new Error("The story has not rendered.")
  return current
}

export const Badge = meta.story({
  render: renderFresh,
  async play({ canvas }) {
    const { host, putSession } = rendered()
    await canvas.findByRole("heading", { name: "Sessions" })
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
})

export const NoticeClicked = meta.story({
  render: renderFresh,
  async play({ canvas }) {
    const { host } = rendered()
    await canvas.findByRole("heading", { name: "Sessions" })
    host.clickNotice(sessionId(2))
    const heading = await canvas.findByRole(
      "heading",
      { name: "Fix the reconnect loop", level: 1 },
      { timeout: 5000 }
    )
    // Focus follows the navigation to the new page's heading.
    await waitFor(() => expect(heading).toHaveFocus())
    await expect(document.title).toBe("Fix the reconnect loop · Kunkodo")
  }
})

// Opened at an address with no page, as from a notification or a link: there
// is nothing to go back to, so it goes Home.
export const NotFound = meta.story({
  render: () => app("/nowhere").element,
  async play({ canvas, userEvent }) {
    await expect(await canvas.findByRole("heading", { name: "Nothing here" })).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Go back" }))
    const home = await canvas.findByRole("heading", { name: "Sessions" })
    await waitFor(() => expect(home).toHaveFocus())
  }
})

// Reached from another page: going back returns to it, not Home.
export const NotFoundAfterAPage = meta.story({
  render: () => app(["/projects", "/nowhere"]).element,
  async play({ canvas, userEvent }) {
    await expect(await canvas.findByRole("heading", { name: "Nothing here" })).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Go back" }))
    const previous = await canvas.findByRole("heading", { name: "Projects" })
    await waitFor(() => expect(previous).toHaveFocus())
  }
})

// Creating a session navigates to it as soon as the Agent Manager answers; the
// list feed brings its row a moment later, or much later when it is slow.
let created: ReturnType<typeof app> | undefined
export const JustCreated = meta.story({
  render: () => {
    created = app(`/projects/${projectId(1)}/new`, {
      projects,
      sessions,
      calls: {
        // Answered, but the list does not bring it.
        createSession: async ({ title }) => {
          const {
            pendingPermissions: _p,
            pendingQuestions: _q,
            ...made
          } = session(5, title === undefined ? {} : { title })
          return made
        },
        getSession: () => new Promise<never>(() => {})
      }
    })
    return created.element
  },
  async play({ canvas, userEvent }) {
    if (created === undefined) throw new Error("The story has not rendered.")
    await userEvent.type(
      await canvas.findByRole("textbox", { name: "Title (optional)" }),
      "Wire the chat"
    )
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    // Shown from the creation's answer, before the list has it.
    const heading = await canvas.findByRole("heading", { name: "Wire the chat", level: 1 })
    await expect(canvas.queryByRole("heading", { name: "No such session" })).toBeNull()
    created.putSession(session(5, { title: "Wire the chat", state: "running" }))
    await waitFor(() => expect(heading).toHaveTextContent("Wire the chat"))
  }
})

let asks = 0
export const SessionNotListedYet = meta.story({
  render: () => {
    asks = 0
    return app(`/sessions/${sessionId(5)}`, {
      projects,
      sessions,
      calls: {
        getSession: async () => {
          // Asking again takes a moment, as over a slow connection.
          if (++asks > 1) await new Promise((resolve) => setTimeout(resolve, 200))
          throw { _tag: "RpcClientError" }
        }
      }
    }).element
  },
  async play({ canvas, userEvent }) {
    const loading = await canvas.findByRole("heading", { name: "Loading the session…" })
    // Not known to be missing: the Agent Manager could not be asked.
    await waitFor(() =>
      expect(loading.closest("[data-session-page]")).toHaveTextContent(
        "the Agent Manager could not be asked"
      )
    )
    await expect(canvas.queryByRole("heading", { name: "No such session" })).toBeNull()
    // Not a dead end, and the keyboard stays where it was, through a second failure.
    const retry = canvas.getByRole("button", { name: "Retry" })
    await userEvent.click(retry)
    await waitFor(() => expect(asks).toBe(2))
    await expect(retry).toHaveTextContent("Retrying…")
    await expect(retry).toHaveFocus()
    await waitFor(() => expect(retry).toHaveTextContent("Retry"))
    await expect(retry).toHaveFocus()
  }
})

let lookup: ReturnType<typeof app> | undefined
export const SessionLookupOffline = meta.story({
  render: () => {
    lookup = app(`/sessions/${sessionId(5)}`, {
      projects,
      sessions,
      calls: {
        getSession: async () => {
          throw { _tag: "RpcClientError" }
        }
      }
    })
    return lookup.element
  },
  async play({ canvas }) {
    const retry = await canvas.findByRole("button", { name: "Retry" })
    lookup?.setConnection({ status: "retrying" })
    // Waits for the connection, and says why.
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"))
    await expect(retry).toHaveAccessibleDescription(/does not answer/)
  }
})

export const SessionMissing = meta.story({
  render: () => app(`/sessions/${sessionId(9)}`).element,
  async play({ canvas }) {
    // The Agent Manager said so.
    await expect(
      await canvas.findByRole("heading", { name: "No such session" })
    ).toBeInTheDocument()
  }
})

let leaving: (ReturnType<typeof app> & { finish: () => void }) | undefined
export const LeftWhileCreating = meta.story({
  render: () => {
    const answer = Promise.withResolvers<void>()
    const opened = app(`/projects/${projectId(1)}/new`, {
      projects,
      sessions,
      calls: {
        createSession: async () => {
          await answer.promise
          const {
            pendingPermissions: _p,
            pendingQuestions: _q,
            ...made
          } = session(5, {
            title: "Made meanwhile"
          })
          return made
        }
      }
    })
    leaving = { ...opened, finish: () => answer.resolve() }
    return opened.element
  },
  async play({ canvas, userEvent }) {
    if (leaving === undefined) throw new Error("The story has not rendered.")
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    leaving.finish()
    // The engineer stays where they went.
    await new Promise((resolve) => setTimeout(resolve, 300))
    await expect(canvas.getByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument()
    await expect(canvas.queryByRole("heading", { name: "Made meanwhile" })).toBeNull()
  }
})

let saving: PromiseWithResolvers<void> | undefined
export const SavingWhileAway = meta.story({
  render: () =>
    app("/settings", {
      projects,
      sessions,
      calls: {
        setAgentDefaultMode: async ({ mode }) => {
          saving = Promise.withResolvers()
          await saving.promise
          return { mode, standardMode: "workspace" }
        }
      }
    }).element,
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    const codex = () => within(canvas.getByRole("region", { name: "Codex" }))
    const select = () => codex().getByRole("combobox", { name: "Default mode" })
    await waitFor(() => expect(select()).toHaveTextContent("Workspace"))
    await userEvent.click(select())
    await userEvent.click(await page.findByRole("option", { name: /^Read only/ }))
    await userEvent.click(codex().getByRole("button", { name: "Save" }))
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    // Still saving, and locked: no newer choice for the answer to overwrite.
    await expect(codex().getByRole("button", { name: "Saving…" })).toBeInTheDocument()
    await expect(select()).toBeDisabled()
    saving?.resolve()
    await expect(await codex().findByText("Saved.")).toBeInTheDocument()
    await expect(select()).toHaveTextContent("Read only")
    // A choice after the answer stays.
    await userEvent.click(select())
    await userEvent.click(await page.findByRole("option", { name: /^Workspace, never ask/ }))
    await expect(select()).toHaveTextContent("Workspace, never ask")
    await expect(codex().getByText("Not saved yet.")).toBeInTheDocument()
  }
})

let again: (ReturnType<typeof app> & { finish: () => void }) | undefined
export const SameFormOpenedAgain = meta.story({
  render: () => {
    const answer = Promise.withResolvers<void>()
    const opened = app(`/projects/${projectId(1)}/new`, {
      projects,
      sessions,
      calls: {
        createSession: async () => {
          await answer.promise
          const {
            pendingPermissions: _p,
            pendingQuestions: _q,
            ...made
          } = session(5, { title: "The first" })
          return made
        }
      }
    })
    again = { ...opened, finish: () => answer.resolve() }
    return opened.element
  },
  async play({ canvas, userEvent }) {
    if (again === undefined) throw new Error("The story has not rendered.")
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("heading", { name: "Settings", level: 1 })
    // Back to a new form, at the same address, for another session.
    await userEvent.click(canvas.getByRole("link", { name: "New session in kunkodo" }))
    const title = await canvas.findByRole("textbox", { name: "Title (optional)" })
    await userEvent.type(title, "The second")
    again.finish()
    await new Promise((resolve) => setTimeout(resolve, 300))
    // The first form's answer does not take the engineer away from this one.
    await expect(canvas.getByRole("heading", { name: "New session", level: 1 })).toBeInTheDocument()
    await expect(canvas.getByRole("textbox", { name: "Title (optional)" })).toHaveValue(
      "The second"
    )
  }
})

// Reads of the defaults that the reconnection starts, held until the story lets them answer.
let stale:
  | (ReturnType<typeof app> & { hold: boolean; release: () => void; made: Array<unknown> })
  | undefined
export const OlderReadAfterSave = meta.story({
  render: () => {
    const held: Array<() => void> = []
    const made: Array<unknown> = []
    const opened = app("/settings", {
      projects,
      sessions,
      calls: {
        getAgentDefaults: ({ agent }) => {
          const answer = agent === "claude" ? defaults.claude : defaults.codex
          if (stale?.hold !== true) return Promise.resolve(answer)
          // As the Agent Manager read it before the save.
          return new Promise((resolve) => held.push(() => resolve(answer)))
        },
        setAgentDefaultMode: async ({ mode }) => ({ mode, standardMode: "workspace" }),
        createSession: async (input) => {
          made.push(input)
          return new Promise<never>(() => {})
        }
      }
    })
    stale = {
      ...opened,
      hold: false,
      made,
      release: () => {
        for (const answer of held.splice(0)) answer()
      }
    }
    return opened.element
  },
  async play({ canvas, canvasElement, userEvent }) {
    if (stale === undefined) throw new Error("The story has not rendered.")
    const page = within(canvasElement.ownerDocument.body)
    const codex = () => within(canvas.getByRole("region", { name: "Codex" }))
    const select = () => codex().getByRole("combobox", { name: "Default mode" })
    await waitFor(() => expect(select()).toHaveTextContent("Workspace"))
    // A reconnection asks for the defaults again; that read is slow.
    stale.hold = true
    stale.setConnection({ status: "retrying" })
    stale.setConnection({ status: "live" })
    await userEvent.click(select())
    await userEvent.click(await page.findByRole("option", { name: /^Read only/ }))
    await userEvent.click(codex().getByRole("button", { name: "Save" }))
    await expect(await codex().findByText("Saved.")).toBeInTheDocument()
    // The read that began before the save answers after it.
    stale.hold = false
    stale.release()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expect(select()).toHaveTextContent("Read only")
    // And a new session starts in the mode saved.
    await userEvent.click(canvas.getByRole("link", { name: "New session in kunkodo" }))
    await userEvent.click(await canvas.findByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Read only")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await waitFor(() => expect(stale?.made.at(-1)).toMatchObject({ mode: "read-only" }))
  }
})

let statusChecks = 0
export const RefusedTwiceWhileChecking = meta.story({
  render: () => {
    statusChecks = 0
    return app(`/projects/${projectId(1)}/new`, {
      projects,
      sessions,
      calls: {
        // The first check says ready; the ones after take a long while.
        getAgentStatus: ({ agent }) => {
          if (agent !== "claude") return Promise.resolve(readyStatus.codex)
          return ++statusChecks === 1 ? Promise.resolve(readyStatus.claude) : new Promise(() => {})
        },
        createSession: async () => {
          throw new AgentCliMissing({ agent: "claude", requiredVersion: "2.1.326" })
        }
      }
    }).element
  },
  async play({ canvas, userEvent }) {
    const start = await canvas.findByRole("button", { name: "Start Claude session" })
    await waitFor(() => expect(start).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(start)
    await canvas.findByText(/Claude is not installed/)
    await waitFor(() => expect(statusChecks).toBe(2))
    // Refused again while that check runs: it is joined, not started over.
    await userEvent.click(start)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expect(statusChecks).toBe(2)
  }
})

export const UnsavedSettingsKept = meta.story({
  render: () => app("/settings").element,
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    const codex = () => within(canvas.getByRole("region", { name: "Codex" }))
    await waitFor(() =>
      expect(codex().getByRole("combobox", { name: "Default mode" })).toHaveTextContent("Workspace")
    )
    await userEvent.click(codex().getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await page.findByRole("option", { name: /^Read only/ }))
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
})

let starts = 0
export const AgentManagerStopped = meta.story({
  render: () => {
    starts = 0
    const { client } = fakeClient({
      projects,
      sessions,
      connection: { status: "unproven", step: "token" }
    })
    return (
      <App
        config={
          fakeHost(
            { state: "stopped" },
            {
              startAgentManager: async () => {
                starts++
              }
            }
          ).config
        }
        client={client}
        history={createMemoryHistory({ initialEntries: ["/projects"] })}
      />
    )
  },
  async play({ canvas, userEvent }) {
    // In the main area, with what to do.
    const notice = await canvas.findByText("The Agent Manager is stopped.")
    await expect(notice.closest("[role=status]")).toHaveTextContent(
      "Start it here, or with Start Agent Manager in the app's menu."
    )
    await expect(
      await canvas.findByRole("button", { name: "Register" })
    ).toHaveAccessibleDescription("Not connected to the Agent Manager.")
    // The desktop app's own start, from the notice.
    await userEvent.click(canvas.getByRole("button", { name: "Start Agent Manager" }))
    await waitFor(() => expect(starts).toBe(1))
  }
})
