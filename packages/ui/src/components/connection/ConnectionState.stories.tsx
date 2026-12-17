import preview from "../../../.storybook/preview.ts"
import { ConnectionState } from "./ConnectionState.tsx"

const meta = preview.meta({
  component: ConnectionState,
  args: {
    connection: { status: "live" },
    list: "live",
    sessions: 3,
    agentManager: { state: "running", version: "0.1.0" }
  }
})

export const Live = meta.story()

export const Starting = meta.story({
  args: {
    connection: { status: "retrying" },
    list: "retrying",
    sessions: 0,
    agentManager: { state: "starting" }
  }
})

export const Unproven = meta.story({
  args: {
    connection: { status: "unproven", step: "listener" },
    list: "retrying",
    sessions: 2,
    agentManager: {
      state: "failed",
      problem: "Something else listens at 127.0.0.1:7420. Stop it, or set another port."
    }
  }
})

export const InABrowser = meta.story({ args: { agentManager: undefined } })
