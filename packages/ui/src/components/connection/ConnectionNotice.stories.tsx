import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { connectionProblem } from "../../lib/connection.ts"
import { ConnectionNotice } from "./ConnectionNotice.tsx"

const meta = preview.meta({
  component: ConnectionNotice,
  args: { problem: connectionProblem({ status: "connecting" }, { state: "starting" }) }
})

export const Starting = meta.story()

export const Stopped = meta.story({
  args: { problem: connectionProblem({ status: "unproven", step: "token" }, { state: "stopped" }) },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Choose Start Agent Manager in the app's menu"
    )
  }
})

export const Failed = meta.story({
  args: {
    problem: connectionProblem(
      { status: "retrying" },
      {
        state: "failed",
        problem: "Something else listens at 127.0.0.1:7420. Stop it, or set another port."
      }
    )
  }
})

export const NotAnswering = meta.story({
  args: {
    problem: connectionProblem({ status: "retrying" }, { state: "running", version: "0.1.0" })
  }
})

export const Connected = meta.story({
  args: { problem: undefined },
  async play({ canvas }) {
    await expect(canvas.queryByRole("status")).toBeNull()
  }
})
