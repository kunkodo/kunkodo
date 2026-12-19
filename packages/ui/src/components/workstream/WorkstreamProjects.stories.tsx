import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { now, project, projectId, sessionId } from "../../test/fixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { loadRouter, withRouter } from "../../test/withRouter.tsx"
import { projectsWaitingForAgentManager } from "../../lib/workstreamProjects.ts"
import { WorkstreamProjects } from "./WorkstreamProjects.tsx"

const kunkodo = project(1, { name: "kunkodo" })
const api = project(2, { name: "api" })
const oldTool = project(3, { name: "old-tool", removedAt: now })

const meta = preview.meta({
  component: WorkstreamProjects,
  loaders: [loadRouter],
  decorators: [
    (Story) => (
      <div className="w-[640px] border p-3">
        <Story />
      </div>
    ),
    withRouter
  ],
  args: { touched: { projects: [], unplaced: [] }, waiting: undefined }
})

/**
 * A workstream whose sessions are in several projects: each with its count
 * and a new session there; a removed project, one the Agent Manager has not
 * listed, and a session on another machine.
 */
export const SeveralProjects = meta.story({
  args: {
    touched: {
      projects: [
        { projectId: api.id, project: api, sessions: 1 },
        { projectId: kunkodo.id, project: kunkodo, sessions: 2 },
        { projectId: oldTool.id, project: oldTool, sessions: 1 },
        { projectId: projectId(9), project: undefined, sessions: 1 }
      ],
      unplaced: [sessionId(9)]
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("list", { name: "Projects" })).toBeInTheDocument()
  }
})

SeveralProjects.test(
  "links each listed project to a new session there, and none for the others",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: "New session in kunkodo" })).toHaveAttribute(
      "href",
      `/projects/${kunkodo.id}/new`
    )
    await expect(canvas.getByRole("link", { name: "New session in api" })).toBeInTheDocument()
    await expect(canvas.getAllByRole("link")).toHaveLength(2)
    await expect(canvas.getByText("2 sessions")).toBeInTheDocument()
    await expect(canvas.getByText(/A project not known yet/)).toBeInTheDocument()
    await expect(
      canvas.getByText("1 session whose project is not known (not on this machine)")
    ).toBeInTheDocument()
  }
)

/** No session in the workstream, with both feeds live: none, and how one comes. */
export const NoneYet = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByText(/^None yet/)).toBeInTheDocument()
  }
})

/** A feed not caught up and nothing found yet: that, not "none". */
export const FeedsNotLive = meta.story({
  args: { waiting: projectsWaitingForAgentManager },
  async play({ canvas }) {
    await expect(canvas.getByText(projectsWaitingForAgentManager)).toBeInTheDocument()
    await expect(canvas.queryByText(/^None yet/)).toBeNull()
  }
})

/** A feed not caught up, with what is known so far: shown, and said to be incomplete. */
export const IncompleteWhileFeedsCatchUp = meta.story({
  args: {
    waiting: projectsWaitingForAgentManager,
    touched: { projects: [{ projectId: kunkodo.id, project: kunkodo, sessions: 1 }], unplaced: [] }
  },
  async play({ canvas }) {
    await expect(canvas.getByText(projectsWaitingForAgentManager)).toBeInTheDocument()
    await expect(canvas.getByRole("list", { name: "Projects" })).toBeInTheDocument()
  }
})
