import { NotGitRepository, ProjectHasOpenSessions } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { project, projectId } from "../test/fixtures.ts"
import { loadRouter, withRouter } from "../test/withRouter.tsx"
import { ProjectsView } from "./ProjectsPage.tsx"

const meta = preview.meta({
  component: ProjectsView,
  parameters: { layout: "fullscreen" },
  loaders: [loadRouter],
  decorators: [withRouter],
  args: {
    projects: [
      {
        project: project(1, { name: "kunkodo", path: "/Users/engineer/code/kunkodo" }),
        openSessions: 2
      },
      {
        project: project(2, { name: "website", path: "/Users/engineer/code/website" }),
        openSessions: 0
      }
    ],
    ready: true,
    onRegister: fn(async () => {}),
    onRemove: fn(async () => {})
  }
})

export const Projects = meta.story({
  async play({ canvas, args, userEvent }) {
    const remove = canvas.getByRole("button", { name: "Remove website" })
    await userEvent.click(remove)
    // Confirmed on the row first, the keyboard on the safe choice.
    await expect(args.onRemove).not.toHaveBeenCalled()
    const confirm = canvas.getByRole("group", { name: "Remove website" })
    await expect(within(confirm).getByRole("button", { name: "Keep" })).toHaveFocus()
    await userEvent.keyboard("{Escape}")
    await expect(canvas.queryByRole("group", { name: "Remove website" })).toBeNull()
    await expect(remove).toHaveFocus()
    await userEvent.click(remove)
    await userEvent.click(canvas.getByRole("button", { name: "Remove project" }))
    await expect(args.onRemove).toHaveBeenCalledWith(projectId(2))
    // The row's button goes with the row: focus lands on the list's heading.
    await waitFor(() =>
      expect(canvas.getByRole("heading", { name: "Registered projects" })).toHaveFocus()
    )
  }
})

export const OpenSessions = meta.story({
  async play({ canvas, args, userEvent }) {
    const remove = canvas.getByRole("button", { name: "Remove kunkodo" })
    // The Agent Manager would refuse: Remove waits, and says why.
    await expect(remove).toHaveAttribute("aria-disabled", "true")
    await expect(remove).toHaveAccessibleDescription("Close its 2 open sessions first.")
    await userEvent.click(remove)
    await expect(args.onRemove).not.toHaveBeenCalled()
  }
})

export const RemoveRefused = meta.story({
  args: {
    // A session opened elsewhere since the list was read.
    onRemove: fn(async (id) => {
      throw new ProjectHasOpenSessions({ projectId: id })
    })
  },
  async play({ canvas, userEvent }) {
    const remove = canvas.getByRole("button", { name: "Remove website" })
    await userEvent.click(remove)
    await userEvent.click(canvas.getByRole("button", { name: "Remove project" }))
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "The project has open sessions. Close them first."
    )
    await expect(remove).toHaveFocus()
  }
})

export const Narrow = meta.story({
  args: {
    projects: [
      {
        project: project(1, {
          name: "kunkodo-with-a-long-name",
          path: "/Users/engineer/code/clients/acme/monorepo/packages/kunkodo-with-a-long-name"
        }),
        openSessions: 0
      }
    ]
  },
  decorators: [
    (Story) => (
      <div className="w-[22rem] border">
        <Story />
      </div>
    )
  ],
  async play({ canvas }) {
    // The name keeps its room, and the whole path can be read.
    const name = canvas.getByText("kunkodo-with-a-long-name", { selector: "span" })
    await expect(name.getBoundingClientRect().width).toBeGreaterThan(120)
    const path = canvas.getByText(/monorepo\/packages/)
    await expect(path.scrollWidth).toBeLessThanOrEqual(path.clientWidth)
    await expect(path.getBoundingClientRect().width).toBeGreaterThan(120)
  }
})

export const Register = meta.story({
  async play({ canvas, args, userEvent }) {
    const register = canvas.getByRole("button", { name: "Register" })
    await userEvent.click(register)
    await expect(canvas.getByText("Give the folder's path.")).toBeInTheDocument()
    await expect(args.onRegister).not.toHaveBeenCalled()
    const folder = canvas.getByRole("textbox", { name: "Folder" })
    // The field to fix takes the keyboard.
    await expect(folder).toHaveFocus()
    await userEvent.type(folder, "/Users/engineer/code/notes")
    await userEvent.tab()
    // The folder's name is a suggestion, not a value.
    const name = canvas.getByRole("textbox", { name: "Name (optional)" })
    await expect(name).toHaveValue("")
    await expect(name).toHaveAttribute("placeholder", "notes")
    await userEvent.click(register)
    await expect(args.onRegister).toHaveBeenCalledWith({
      name: "notes",
      path: "/Users/engineer/code/notes"
    })
    await waitFor(() => expect(folder).toHaveValue(""))
    // Ready for the next one.
    await expect(folder).toHaveFocus()
  }
})

export const RegisterWithOwnName = meta.story({
  async play({ canvas, args, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Folder" }), "/tmp/repository")
    // Into the name field from the folder field, and type: nothing is added.
    await userEvent.tab()
    await userEvent.keyboard("first")
    await expect(canvas.getByRole("textbox", { name: "Name (optional)" })).toHaveValue("first")
    await userEvent.click(canvas.getByRole("button", { name: "Register" }))
    await expect(args.onRegister).toHaveBeenCalledWith({ name: "first", path: "/tmp/repository" })
  }
})

export const RegisterRefused = meta.story({
  args: {
    onRegister: fn(async ({ path }) => {
      throw new NotGitRepository({ path })
    })
  },
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Folder" }), "/tmp/notes")
    await userEvent.type(canvas.getByRole("textbox", { name: "Name (optional)" }), "notes")
    const register = canvas.getByRole("button", { name: "Register" })
    await userEvent.click(register)
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "/tmp/notes is not a git repository."
    )
    await expect(register).toHaveFocus()
    // About that path: editing it clears it.
    await userEvent.type(canvas.getByRole("textbox", { name: "Folder" }), "-repo")
    await expect(canvas.queryByRole("alert")).toBeNull()
  }
})

export const LockedWhileRegistering = meta.story({
  args: { onRegister: fn(() => new Promise<never>(() => {})) },
  async play({ canvas, userEvent }) {
    const folder = canvas.getByRole("textbox", { name: "Folder" })
    await userEvent.type(folder, "/tmp/first")
    await userEvent.click(canvas.getByRole("button", { name: "Register" }))
    await expect(canvas.getByRole("button", { name: "Registering…" })).toBeInTheDocument()
    // A second path typed now would be cleared with the first once it is registered.
    await userEvent.type(folder, "/tmp/second")
    await expect(folder).toHaveValue("/tmp/first")
  }
})

export const NotConnected = meta.story({
  args: { unavailable: "Not connected to the Agent Manager." },
  async play({ canvas }) {
    await expect(canvas.getByRole("button", { name: "Register" })).toHaveAccessibleDescription(
      "Not connected to the Agent Manager."
    )
    await expect(canvas.getByRole("button", { name: "Remove website" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

export const FolderPicker = meta.story({
  args: { pickFolder: fn(async () => "/Users/engineer/code/kunkodo-docs") },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Choose…" }))
    await expect(canvas.getByRole("textbox", { name: "Folder" })).toHaveValue(
      "/Users/engineer/code/kunkodo-docs"
    )
    await expect(canvas.getByRole("textbox", { name: "Name (optional)" })).toHaveAttribute(
      "placeholder",
      "kunkodo-docs"
    )
  }
})

export const NoProjects = meta.story({ args: { projects: [] } })

export const Loading = meta.story({ args: { projects: [], ready: false } })

/** The page, with a button that opens a session in the website project meanwhile. */
function SessionOpensMeanwhile(props: React.ComponentProps<typeof ProjectsView>) {
  const [open, setOpen] = useState(0)
  return (
    <>
      <ProjectsView
        {...props}
        projects={[
          {
            project: project(2, { name: "website", path: "/Users/engineer/code/website" }),
            openSessions: open
          }
        ]}
      />
      <button type="button" onClick={() => setOpen(1)}>
        A session opens
      </button>
    </>
  )
}

export const BlockedWhileConfirming = meta.story({
  render: (args) => <SessionOpensMeanwhile {...args} />,
  async play({ canvas, args, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Remove website" }))
    await userEvent.click(canvas.getByRole("button", { name: "A session opens" }))
    const confirm = canvas.getByRole("button", { name: "Remove project" })
    await expect(confirm).toHaveAccessibleDescription("Close its open session first.")
    await userEvent.click(confirm)
    await expect(args.onRemove).not.toHaveBeenCalled()
  }
})
