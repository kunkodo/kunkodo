import { expect, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { ConnectionState, type ConnectionStateProps } from "./ConnectionState.tsx"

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
  }
})

SessionListNotUpdating.test(
  "says why in the tooltip",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.hover(canvas.getByTestId("connection-row"))
    await expect(await tooltip()).toHaveTextContent(
      /^Session list not updating: it could not be read$/
    )
  }
)

/** The app's boot: the main process starts the Agent Manager while the page waits. */
export const Starting = meta.story({
  args: {
    connection: { status: "connecting" },
    list: "connecting",
    agentManager: { state: "starting" }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Starting… the Agent Manager")
    await expect(canvas.getByTestId("connection")).toHaveTextContent(/^Starting…$/)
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

export const Failed = meta.story({
  args: {
    connection: { status: "unproven", step: "listener" },
    list: "retrying",
    agentManager: { state: "failed", problem }
  },
  async play({ canvas }) {
    await expect(canvas.getByTestId("connection")).toHaveTextContent(/^Agent Manager failed$/)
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

/** Every state the row can show, one of each phrase and detail. */
const everyLine: readonly ConnectionStateProps[] = [
  {
    connection: { status: "live" },
    list: "live",
    agentManager: { state: "running", version: "0.1.0" }
  },
  { connection: { status: "live" }, list: "connecting" },
  { connection: { status: "live" }, list: "retrying" },
  { connection: { status: "live" }, list: "failed" },
  { connection: { status: "retrying" }, list: "retrying", agentManager: { state: "stopped" } },
  {
    connection: { status: "retrying" },
    list: "retrying",
    agentManager: { state: "failed", problem }
  },
  { connection: { status: "connecting" }, list: "connecting", agentManager: { state: "starting" } },
  {
    connection: { status: "connecting" },
    list: "connecting",
    agentManager: { state: "restarting", from: "0.0.9" }
  },
  { connection: { status: "retrying" }, list: "retrying", agentManager: { state: "stopping" } },
  { connection: { status: "connecting" }, list: "connecting" },
  { connection: { status: "retrying" }, list: "retrying" },
  { connection: { status: "unproven", step: "listener" }, list: "retrying" }
]

/** Every phrase the row can show, at the sidebar's narrowest. */
export const EveryPhraseNarrow = meta.story({
  parameters: { footerWidth: 200 },
  render: () => (
    <>
      {everyLine.map((props, index) => (
        <ConnectionState key={index} {...props} />
      ))}
    </>
  )
})

/**
 * The room a phrase leaves at the row's end on every platform. Linux's
 * Chromium rounds each glyph's advance to a whole pixel, so a phrase is up to
 * about 6px wider there than on macOS: with 8px to spare on macOS it still
 * fits on Linux, and a phrase too long for either fails on both.
 */
const spare = 8

EveryPhraseNarrow.test(
  "shows every phrase whole, with room to spare",
  noSnapshot,
  async ({ canvas }) => {
    const statuses = canvas.getAllByRole("status")
    await expect(statuses.map((status) => status.textContent)).toEqual([
      "Connected to the Agent Manager",
      "Connected to the Agent Manager",
      "Connected to the Agent Manager",
      "Session list not updating",
      "Agent Manager stopped",
      "Agent Manager failed",
      "Starting… the Agent Manager",
      "Updating… the Agent Manager",
      "Stopping… the Agent Manager",
      "Connecting… to the Agent Manager",
      "Reconnecting… to the Agent Manager",
      "Cannot connect to the Agent Manager"
    ])
    for (const status of statuses) {
      const phrase = status.querySelector("[data-testid=connection]")!
      await expect({ phrase: phrase.textContent, whole: whole(status) }).toEqual({
        phrase: phrase.textContent,
        whole: true
      })
      // A detail takes the rest of the row; without one, the row's end is the limit.
      const row = status.closest("[data-testid=connection-row]")!
      if (row.querySelector("[data-testid=connection-detail]") === null) {
        const room = row.getBoundingClientRect().right - phrase.getBoundingClientRect().right
        await expect({ phrase: phrase.textContent, roomy: room >= spare }).toEqual({
          phrase: phrase.textContent,
          roomy: true
        })
      }
    }
  }
)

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

/** The tooltip, in the page's portal rather than the story's canvas. */
const tooltip = () =>
  within(document.body).findByTestId("connection-tooltip", undefined, { timeout: 3000 })

/**
 * The whole line, in a tooltip, over a detail cut short at the sidebar's
 * narrowest. Open from the start rather than hovered: Chromatic's browser did
 * not open it on a simulated hover (build 22), though Vitest's Chromium does.
 */
export const WholeLineInATooltip = meta.story({
  args: { list: "retrying", defaultTooltipOpen: true },
  parameters: { footerWidth: 200 },
  async play({ args }) {
    // The tests start with it closed and open it themselves.
    if (args.defaultTooltipOpen !== true) return
    // Once it has faded in.
    const popup = await tooltip()
    await waitFor(() => expect(popup).toBeVisible())
  }
})

/** No tooltip in the page. */
const closed = () =>
  waitFor(() => expect(within(document.body).queryByTestId("connection-tooltip")).toBeNull())

WholeLineInATooltip.test(
  "hovering shows the whole line, for sight only, until Escape",
  { ...noSnapshot, args: { defaultTooltipOpen: false } },
  async ({ canvas, userEvent }) => {
    const row = canvas.getByTestId("connection-row")
    await expect(within(document.body).queryByTestId("connection-tooltip")).toBeNull()
    await userEvent.hover(row)
    const popup = await tooltip()
    await expect(popup).toHaveTextContent(
      /^Connected to the Agent Manager: session list reconnecting…$/
    )
    // Not announced: the row's phrase stays the one live region, and nothing
    // points a screen reader at the tooltip or a native title.
    await expect(within(document.body).getAllByRole("status")).toHaveLength(1)
    await expect(popup.closest("[role=status], [aria-live]")).toBeNull()
    await expect(row).not.toHaveAttribute("aria-describedby")
    await expect(row).not.toHaveAttribute("title")
    await userEvent.keyboard("{Escape}")
    await closed()
  }
)

WholeLineInATooltip.test(
  "the keyboard opens it too, and Escape closes it",
  { ...noSnapshot, args: { defaultTooltipOpen: false } },
  async ({ canvas, userEvent }) => {
    const row = canvas.getByTestId("connection-row")
    await expect(within(document.body).queryByTestId("connection-tooltip")).toBeNull()
    await userEvent.tab()
    await expect(row).toHaveFocus()
    await expect(await tooltip()).toHaveTextContent(
      /^Connected to the Agent Manager: session list reconnecting…$/
    )
    await userEvent.keyboard("{Escape}")
    await closed()
    await expect(row).toHaveFocus()
  }
)
