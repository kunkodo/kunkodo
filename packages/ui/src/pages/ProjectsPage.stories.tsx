import { NotGitRepository, ProjectHasOpenSessions } from "@kunkodo/protocol"
import { expect, fn, waitFor } from "storybook/test"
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
    await expect(args.onRemove).toHaveBeenCalledWith(projectId(2))
    // The row's button goes with the row: focus lands on the list's heading.
    await waitFor(() =>
      expect(canvas.getByRole("heading", { name: "Registered projects" })).toHaveFocus()
    )
  }
})

export const RemoveRefused = meta.story({
  args: {
    onRemove: fn(async (id) => {
      throw new ProjectHasOpenSessions({ projectId: id })
    })
  },
  async play({ canvas, userEvent }) {
    const remove = canvas.getByRole("button", { name: "Remove kunkodo" })
    await userEvent.click(remove)
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "The project has open sessions. Close them first."
    )
    await expect(remove).toHaveFocus()
  }
})

export const Register = meta.story({
  async play({ canvas, args, userEvent }) {
    const register = canvas.getByRole("button", { name: "Register" })
    await userEvent.click(register)
    await expect(canvas.getByText("Give the folder's path.")).toBeInTheDocument()
    await expect(args.onRegister).not.toHaveBeenCalled()
    const folder = canvas.getByRole("textbox", { name: "Folder" })
    await userEvent.type(folder, "/Users/engineer/code/notes")
    await userEvent.tab()
    // The folder's name is a suggestion, not a value.
    const name = canvas.getByRole("textbox", { name: "Name" })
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
    await expect(canvas.getByRole("textbox", { name: "Name" })).toHaveValue("first")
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
    await userEvent.type(canvas.getByRole("textbox", { name: "Name" }), "notes")
    const register = canvas.getByRole("button", { name: "Register" })
    await userEvent.click(register)
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "/tmp/notes is not a git repository."
    )
    await expect(register).toHaveFocus()
  }
})

export const FolderPicker = meta.story({
  args: { pickFolder: fn(async () => "/Users/engineer/code/kunkodo-docs") },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Choose…" }))
    await expect(canvas.getByRole("textbox", { name: "Folder" })).toHaveValue(
      "/Users/engineer/code/kunkodo-docs"
    )
    await expect(canvas.getByRole("textbox", { name: "Name" })).toHaveAttribute(
      "placeholder",
      "kunkodo-docs"
    )
  }
})

export const NoProjects = meta.story({ args: { projects: [] } })

export const Loading = meta.story({ args: { projects: [], ready: false } })
