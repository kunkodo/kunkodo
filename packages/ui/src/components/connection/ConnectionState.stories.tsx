import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { ConnectionState } from "./ConnectionState.tsx"

/**
 * The sidebar's footer, as `Sidebar` lays it out, at the sidebar's default
 * width (260px) or the `footerWidth` a story asks for.
 */
const footer =
  "flex flex-col gap-2 border-t border-sidebar-border bg-sidebar p-2 text-sidebar-foreground"

const meta = preview.meta({
  component: ConnectionState,
  args: {
    connection: { status: "live" },
    list: "live",
    agentManager: { state: "running", version: "0.1.0" }
  },
  decorators: [
    (Story, { parameters }) => (
      <div
        data-testid="footer"
        className={footer}
        style={{ width: Number(parameters["footerWidth"] ?? 260) }}
      >
        <Story />
      </div>
    )
  ]
})

export const Connected = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Connected to the Agent Manager")
    await expect(canvas.getByTestId("connection")).toHaveTextContent(/^Connected$/)
    await expect(canvas.getByTestId("connection-detail")).toHaveTextContent("v0.1.0")
  }
})

export const ConnectedInABrowser = meta.story({
  args: { agentManager: undefined },
  async play({ canvas }) {
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Connected")
    await expect(canvas.queryByTestId("connection-detail")).toBeNull()
  }
})

export const SessionListNotUpdating = meta.story({
  args: { list: "failed" },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Session list not updating")
    await expect(canvas.getByTitle(/could not be read/)).toBeInTheDocument()
  }
})

/** The app's boot: the main process starts the Agent Manager while the page waits. */
export const Starting = meta.story({
  args: {
    connection: { status: "connecting" },
    list: "connecting",
    agentManager: { state: "starting" }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Starting Agent Manager…")
  }
})

export const Reconnecting = meta.story({
  args: { connection: { status: "retrying" }, list: "retrying" },
  async play({ canvas }) {
    // Said once: the list is implied while the connection is down.
    await expect(canvas.getByRole("status")).toHaveTextContent("Reconnecting…")
    await expect(canvas.getByTestId("footer")).not.toHaveTextContent(/session list/i)
  }
})

export const CannotConnect = meta.story({
  args: { connection: { status: "unproven", step: "listener" }, list: "retrying" },
  async play({ canvas }) {
    // Plain words, not the client's own names for its states.
    await expect(canvas.getByTestId("footer")).not.toHaveTextContent(/unproven|listener|retrying/)
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Cannot connect")
  }
})

const problem =
  "Something else listens at 127.0.0.1:7420, and has for a while now. Stop it, or set another port in the settings."

export const NotRunning = meta.story({
  args: {
    connection: { status: "unproven", step: "listener" },
    list: "retrying",
    agentManager: { state: "failed", problem }
  },
  async play({ canvas }) {
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Agent Manager not running")
    // Why is the notice's to say.
    await expect(canvas.getByTestId("footer")).not.toHaveTextContent(/127\.0\.0\.1/)
  }
})

export const Stopped = meta.story({
  args: {
    connection: { status: "unproven", step: "token" },
    list: "retrying",
    agentManager: { state: "stopped" }
  },
  async play({ canvas }) {
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Agent Manager stopped")
    await expect(canvas.getByTestId("footer")).not.toHaveTextContent(/Cannot connect/)
  }
})

/** The longest phrase, at the sidebar's narrowest: one line, all of it shown. */
export const NotRunningNarrow = meta.story({
  args: {
    connection: { status: "unproven", step: "listener" },
    list: "retrying",
    agentManager: { state: "failed", problem }
  },
  parameters: { footerWidth: 200 },
  async play({ canvas }) {
    await expect(canvas.getByTestId("connection")).toHaveTextContent("Agent Manager not running")
    await expect(whole(canvas.getByRole("status"))).toBe(true)
  }
})

/**
 * Whether the phrase is shown whole, on one line of text-xs: its text is no
 * wider than its box. An ellipsis shows at the smallest shortfall, which
 * `scrollWidth`, rounded, does not see.
 */
const whole = (status: HTMLElement) => {
  const text = status.querySelector("[data-testid=connection]")!.getBoundingClientRect()
  const box = status.getBoundingClientRect()
  return box.height <= 16 && text.width <= box.width
}

/** A detail at the sidebar's narrowest: it is cut short, never the phrase. */
export const NarrowWithDetail = meta.story({
  args: { list: "retrying" },
  parameters: { footerWidth: 200 },
  async play({ canvas }) {
    await expect(whole(canvas.getByRole("status"))).toBe(true)
    const detail = canvas.getByTestId("connection-detail")
    await expect(detail).toHaveTextContent("session list reconnecting…")
    await expect(detail.scrollWidth).toBeGreaterThan(detail.clientWidth)
  }
})
