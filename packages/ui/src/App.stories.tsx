import { createMemoryHistory } from "@tanstack/react-router"
import { expect, waitFor } from "storybook/test"
import preview from "../.storybook/preview.ts"
import { App } from "./App.tsx"
import { fakeClient, fakeHost } from "./test/fakeClient.ts"
import { now, project, projectId, session, sessionId } from "./test/fixtures.ts"

const projects = [project(1, { name: "kunkodo" }), project(2, { name: "website" })]
const sessions = [
  session(1, { title: "Add the projects page", state: "running" }),
  session(2, { title: "Fix the reconnect loop", agent: "codex", pendingPermissions: 1 }),
  session(3, { title: "Spike: Streamdown", closedAt: now }),
  session(4, { projectId: projectId(2), title: "Update the pricing table", agent: "codex" })
]

/** The whole app over a fake client, at `path`. */
const app = (path: string, options: Parameters<typeof fakeClient>[0] = { projects, sessions }) => {
  const { client, putSession } = fakeClient(options)
  const host = fakeHost()
  return {
    host,
    putSession,
    element: (
      <App
        config={host.config}
        client={client}
        history={createMemoryHistory({ initialEntries: [path] })}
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
    await expect(canvas.getByTestId("connection")).toHaveTextContent("live")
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

export const FirstRun = meta.story({
  render: () =>
    app("/", {
      status: { codex: { found: false, requiredVersion: "0.177.4", loggedIn: false } }
    }).element,
  async play({ canvas }) {
    await expect(
      await canvas.findByRole("heading", { name: "Welcome to Kunkodo" })
    ).toBeInTheDocument()
    await expect(await canvas.findByRole("list", { name: "Agent warnings" })).toHaveTextContent(
      "Codex is not installed."
    )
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

export const NotFound = meta.story({
  render: () => app("/nowhere").element,
  async play({ canvas }) {
    await expect(await canvas.findByRole("heading", { name: "Nothing here" })).toBeInTheDocument()
  }
})

// Creating a session navigates to it as soon as the Agent Manager answers; the
// list feed brings its row a moment later.
let created: ReturnType<typeof app> | undefined
export const JustCreated = meta.story({
  render: () => {
    created = app(`/sessions/${sessionId(5)}`, { projects, sessions })
    return created.element
  },
  async play({ canvas }) {
    if (created === undefined) throw new Error("The story has not rendered.")
    const loading = await canvas.findByRole("heading", { name: "Loading the session…" })
    await waitFor(() => expect(loading).toHaveFocus())
    await expect(canvas.queryByRole("heading", { name: "No such session" })).toBeNull()
    created.putSession(session(5, { title: "Wire the chat" }))
    const heading = await canvas.findByRole("heading", { name: "Wire the chat", level: 1 })
    // The heading was replaced; the keyboard stays on the page's heading.
    await waitFor(() => expect(heading).toHaveFocus())
  }
})
