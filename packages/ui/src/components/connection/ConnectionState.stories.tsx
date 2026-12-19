import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { ConnectionState } from "./ConnectionState.tsx"

const meta = preview.meta({
  component: ConnectionState,
  args: {
    connection: { status: "live" },
    list: "live",
    agentManager: { state: "running", version: "0.1.0" }
  },
  decorators: [
    (Story) => (
      <div className="w-64 bg-sidebar p-2">
        <Story />
      </div>
    )
  ]
})

export const Live = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Connected")
    await expect(canvas.queryByTestId("session-list")).toBeNull()
  }
})

export const Starting = meta.story({
  args: {
    connection: { status: "retrying" },
    list: "retrying",
    agentManager: { state: "starting" }
  }
})

export const Unproven = meta.story({
  args: {
    connection: { status: "unproven", step: "listener" },
    list: "retrying",
    agentManager: {
      state: "failed",
      problem: "Something else listens at 127.0.0.1:7420. Stop it, or set another port."
    }
  },
  async play({ canvas }) {
    // Plain words, not the client's own names for its states.
    await expect(canvas.getByRole("status")).not.toHaveTextContent(/unproven|listener|retrying/)
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Cannot connect")
  }
})

export const InABrowser = meta.story({ args: { agentManager: undefined } })

export const Stopped = meta.story({
  args: {
    connection: { status: "unproven", step: "token" },
    list: "retrying",
    agentManager: { state: "stopped" }
  },
  async play({ canvas }) {
    await expect(canvas.getByTestId("agent-manager")).toHaveTextContent("stopped")
    await expect(canvas.queryByTestId("connection")).toBeNull()
  }
})
