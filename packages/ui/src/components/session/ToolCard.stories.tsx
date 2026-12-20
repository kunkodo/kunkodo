import { expect, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { patch, tool } from "../../test/chatFixtures.ts"
import { ToolCard } from "./ToolCard.tsx"
import { loadPatch } from "../../test/preload.ts"

const meta = preview.meta({ component: ToolCard, args: { call: tool() } })

export const Command = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByText("Run the tests"))
    await expect(canvas.getByText("pnpm test")).toBeVisible()
    await expect(canvas.getByText("12 tests passed")).toBeVisible()
  }
})

export const Diff = meta.story({
  loaders: [loadPatch],
  args: {
    call: tool({
      kind: "edit",
      title: "Update config",
      rawInput: { file_path: "src/config.ts" },
      content: [
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/project/src/config.ts" }],
          patch: { format: "git_patch", text: patch }
        }
      ]
    })
  },
  async play({ canvas, userEvent }) {
    await expect(canvas.queryByLabelText("Changed paths")).toBeNull()
    await userEvent.click(canvas.getByText("Update config"))
    const code = await canvas.findByRole(
      "group",
      { name: "Diff for /project/src/config.ts" },
      {
        timeout: 5000
      }
    )
    await expect(code).toHaveTextContent("export const color")
    await waitFor(() => expect(code.querySelector(".session-diff-token")).not.toBeNull())
  }
})

export const KindsAndStatuses = meta.story({
  render: () => (
    <div className="space-y-2">
      {[
        ["read", "completed"],
        ["delete", "failed"],
        ["move", "cancelled"],
        ["search", "in_progress"],
        ["fetch", "pending"],
        ["other", "paused"],
        ["switch_mode", "completed"],
        ["think", "completed"]
      ].map(([kind, status]) => (
        <ToolCard
          key={kind}
          call={tool({ kind: kind!, status: status!, title: `${kind} example` })}
        />
      ))}
    </div>
  ),
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByText("delete example"))
    await expect(canvas.getByText("Failed", { exact: true })).toBeVisible()
    await expect(canvas.getByText("Cancelled", { exact: true })).toBeVisible()
    await expect(canvas.getByText("In progress", { exact: true })).toBeVisible()
    await expect(canvas.getByText("Paused", { exact: true })).toBeVisible()
    await expect(canvas.getByText("Pending", { exact: true })).toBeVisible()
  }
})
