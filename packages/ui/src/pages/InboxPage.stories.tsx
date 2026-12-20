import { StoreError } from "@kunkodo/protocol"
import { Effect } from "effect"
import { expect, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { appStory, loadedApp, type AppParameters } from "../test/appStory.tsx"
import { type FakeCoordinatorOptions, holdReplies, loseRequests } from "../test/fakeCoordinator.ts"
import { now, project, session } from "../test/fixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import {
  checkedEntries,
  checkerSession,
  coreAttachments,
  entryId,
  workstreams
} from "../test/workstreamFixtures.ts"
import { InboxPage, inboxAsLastRead } from "./InboxPage.tsx"

const projects = [project(1, { name: "kunkodo" })]
const reporting = session(1, { title: "Build the store", agent: "codex", state: "running" })
const closed = session(2, { title: "Spike retries", closedAt: now - 600_000 })
const checker = session(20, checkerSession)
const sessions = [reporting, closed, checker]

/** The whole app at the inbox, over a Coordinator whose log has `coordinator`. */
const at = (
  coordinator: FakeCoordinatorOptions = {},
  client: { readonly sessions?: typeof sessions } = {}
) =>
  ({
    path: "/inbox",
    client: () => ({
      projects,
      sessions: client.sessions ?? sessions,
      coordinator: {
        workstreams,
        entries: checkedEntries,
        attachments: coreAttachments,
        ...coordinator
      }
    })
  }) satisfies AppParameters

const meta = preview.meta({
  component: InboxPage,
  parameters: { layout: "fullscreen", app: at() }
})

type Canvas = Pick<ReturnType<typeof within>, "findByRole" | "getByRole">

const heading = (canvas: Canvas) =>
  canvas.findByRole("heading", { name: "Inbox", level: 1 }, { timeout: 5000 })

/** The newest report's item, with its check and two decisions. */
const reportItem = async (canvas: Canvas) => {
  const items = await canvas.findByRole("region", { name: "Decisions to review" })
  const [report] = await within(items).findAllByRole("article", { name: "Report" })
  return within(report!)
}

/** An entry of the workstream page's log, once the page shows it. */
const entryOnPage = (n: number) =>
  waitFor(
    () => {
      const element = document.getElementById(`entry-${entryId(n)}`)
      if (element === null) throw new Error("Not there yet.")
      return within(element)
    },
    { timeout: 5000 }
  )

/**
 * Two reports, each with the decisions its session wrote since the one
 * before that wait for review, newest first: the second with its check, one
 * result not corroborated, the other a supersede of an approved decision,
 * and a finding no decision declares. A flagged decision waits for its
 * session's report.
 */
export const WithItems = meta.story({
  ...appStory,
  async play({ canvas }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await item.findByText("Step 4 is done: the read path.")
  }
})

WithItems.test(
  "lists each item's decisions with why they need review, newest report first",
  noSnapshot,
  async ({ canvas }) => {
    const items = within(canvas.getByRole("region", { name: "Decisions to review" }))
    const articles = items.getAllByRole("article")
    await expect(articles.map((article) => article.getAttribute("aria-labelledby"))).toHaveLength(3)
    await expect(within(articles[0]!).getByRole("heading")).toHaveTextContent(
      "Decisions not reported yet"
    )
    const item = await reportItem(canvas)
    await expect(item.getByRole("checkbox", { name: "Index the log by cursor" })).toBeChecked()
    await expect(item.getByRole("checkbox", { name: "Keep second timestamps" })).toBeChecked()
    await expect(item.getByText("The checker could not corroborate it.")).toBeVisible()
    await expect(
      item.getByText("An agent superseded a decision you had approved:", { exact: false })
    ).toBeVisible()
    await expect(item.getByText(/legacy_status/)).toBeVisible()
    // The check's results, and the decisions to the log.
    const results = within(item.getByRole("list", { name: "Results" }))
    await expect(results.getByText("Corroborated")).toBeVisible()
    await expect(results.getByText("Unsupported")).toBeVisible()
    await expect(item.getAllByRole("link", { name: "In the log" })[0]).toHaveAttribute(
      "href",
      `/workstreams/${workstreams[0]!.id}#entry-${entryId(10)}`
    )
  }
)

WithItems.test(
  "one review covers the selection, and the item leaves once each decision is reviewed",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    await userEvent.type(
      item.getByRole("textbox", { name: "Comment (optional)" }),
      "Indexed later."
    )
    await userEvent.click(item.getByRole("button", { name: "Approve 1" }))
    // The one approved leaves the item; the other stays, selected.
    await waitFor(() =>
      expect(item.queryByRole("checkbox", { name: "Index the log by cursor" })).toBeNull()
    )
    await expect(item.getByRole("checkbox", { name: "Keep second timestamps" })).not.toBeChecked()
    const app = loadedApp(loaded)
    const written = [...app.client.coordinator.entries.values()].filter(
      (entry) => entry.body.type === "review" && entry.body.text === "Indexed later."
    )
    await expect(written).toHaveLength(1)
    await expect(written[0]!.body).toMatchObject({ verdict: "approve", targets: [entryId(10)] })
    // The comment emptied with its confirmation.
    await expect(item.getByRole("textbox", { name: "Comment (optional)" })).toHaveValue("")
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    await userEvent.click(item.getByRole("button", { name: "Approve 1" }))
    await waitFor(() => expect(canvas.getAllByRole("article")).toHaveLength(2))
  }
)

WithItems.test(
  "a dispute of the selection tells the agent of each decision once confirmed",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const item = await reportItem(canvas)
    await expect(item.getByRole("checkbox", { name: "Tell the agent" })).toBeChecked()
    await userEvent.type(item.getByRole("textbox", { name: "Comment (optional)" }), "Show a test.")
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    const app = loadedApp(loaded)
    await waitFor(() =>
      expect(
        app.client.coordinator.decisionEvents
          .getSnapshot()
          .filter((event) => event.status === "confirmed")
      ).toHaveLength(2)
    )
    await expect(app.client.coordinator.decisionEvents.getSnapshot()[0]?.event).toMatchObject({
      type: "decision_disputed",
      reason: "Show a test."
    })
  }
)

WithItems.test(
  "a flagged decision from a closed session says its agent cannot be told",
  noSnapshot,
  async ({ canvas }) => {
    const items = within(canvas.getByRole("region", { name: "Decisions to review" }))
    const unreported = within(items.getAllByRole("article")[0]!)
    await expect(unreported.queryByRole("checkbox", { name: "Tell the agent" })).toBeNull()
    await expect(
      unreported.getByText("Its session is closed, so its agent cannot be told.")
    ).toBeVisible()
  }
)

/** One decision unticked and a comment written: the review covers what is left. */
export const ReviewingSelection = meta.story({
  ...appStory,
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    await userEvent.type(
      item.getByRole("textbox", { name: "Comment (optional)" }),
      "The index waits for a query that needs it."
    )
  }
})

ReviewingSelection.test(
  "with nothing selected, neither verdict can be sent",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("checkbox", { name: "Index the log by cursor" }))
    await expect(item.getByRole("button", { name: "Approve 0" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(item.getByRole("button", { name: "Dispute 0" })).toHaveAttribute(
      "title",
      "Select at least one decision."
    )
  }
)

/** A review of both decisions waiting for the Coordinator's answer: each says so. */
export const ReviewPending = meta.story({
  ...appStory,
  parameters: { app: at({ handlers: { WriteEntry: () => Effect.never } }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Approve 2" }))
    await waitFor(() => expect(item.getAllByText("Approving…")).toHaveLength(2))
  }
})

ReviewPending.test(
  "the decisions under review are left out of the next one, on the workstream page too",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const item = await reportItem(canvas)
    await expect(item.getByRole("checkbox", { name: "Index the log by cursor" })).toBeDisabled()
    await expect(item.getByRole("button", { name: "Approve 0" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await userEvent.click(item.getAllByRole("link", { name: "In the log" })[0]!)
    const declared = await entryOnPage(10)
    await expect(declared.getByText("Approving…")).toBeVisible()
    await expect(declared.getByRole("button", { name: "Review…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
)

/** The review was sent and no reply came: each decision says so, with Retry. */
export const ReviewReplyLost = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: loseRequests(["WriteEntry"]) }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    await waitFor(() => expect(item.getAllByRole("button", { name: "Retry" })).toHaveLength(2))
  }
})

ReviewReplyLost.test(
  "Retry sends the same review once, and its agents are told once",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const item = await reportItem(canvas)
    await userEvent.click(item.getAllByRole("button", { name: "Retry" })[0]!)
    await waitFor(() =>
      expect(item.queryByRole("checkbox", { name: "Index the log by cursor" })).toBeNull()
    )
    const app = loadedApp(loaded)
    const reviews = [...app.client.coordinator.entries.values()].filter(
      (entry) => entry.body.type === "review" && entry.body.targets.includes(entryId(10))
    )
    await expect(reviews).toHaveLength(1)
    await waitFor(() =>
      expect(
        app.client.coordinator.decisionEvents
          .getSnapshot()
          .filter((event) => event.status === "confirmed")
      ).toHaveLength(2)
    )
  }
)

/** The review answered while the feed dropped: sent, and not shown yet. */
export const ReviewUnconfirmed = meta.story({
  ...appStory,
  parameters: { app: at({ dropFeedsOn: ["WriteEntry"] }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Approve 2" }))
    await waitFor(
      () =>
        expect(
          item.getAllByText("Review sent. The Workstream Coordinator's feed has not shown it yet.")
        ).toHaveLength(2),
      { timeout: 5000 }
    )
  }
})

/** The Coordinator could not store the review: each decision says so, with Retry and Dismiss. */
export const ReviewFailed = meta.story({
  ...appStory,
  parameters: {
    app: at({
      handlers: { WriteEntry: () => Effect.fail(new StoreError({ message: "disk full" })) }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Approve 2" }))
    await waitFor(() => expect(item.getAllByRole("alert")).toHaveLength(2))
  }
})

ReviewFailed.test(
  "Dismiss clears the failed review from each decision",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const item = await reportItem(canvas)
    await userEvent.click(item.getAllByRole("button", { name: "Dismiss" })[0]!)
    await waitFor(() => expect(item.queryAllByRole("alert")).toHaveLength(0))
    await expect(item.getByRole("checkbox", { name: "Index the log by cursor" })).toBeChecked()
  }
)

/** A dispute confirmed, and telling its agents failed: each with Tell the agent again. */
export const AgentNotTold = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...at(),
      client: () => ({
        ...at().client(),
        calls: {
          sendEvent: async () => {
            throw new StoreError({ message: "The Agent Manager's store is locked." })
          }
        }
      })
    }
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    // The item goes with the review; what became of the events stays on the
    // workstream page, under each decision.
    await waitFor(() => expect(canvas.getAllByRole("article")).toHaveLength(2))
  }
})

AgentNotTold.test(
  "the decision's page says the agent was not told, with a retry of its own",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getAllByRole("link", { name: "Workstream Coordinator core" })[0]!)
    const entry = await entryOnPage(10)
    await entry.findByText("The agent could not be told.")
    await expect(entry.getByRole("button", { name: "Tell the agent again" })).toBeVisible()
  }
)

/** Sessions waiting for a permission or an answer, as links to them. */
export const WithRequests = meta.story({
  ...appStory,
  parameters: {
    app: at(
      { entries: [] },
      {
        sessions: [
          session(1, {
            title: "Build the store",
            agent: "codex",
            state: "requires_action",
            pendingPermissions: 2
          }),
          session(3, { title: "Write the docs", pendingQuestions: 1 }),
          closed
        ]
      }
    )
  },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByRole("link", { name: "Write the docs" })
  }
})

WithRequests.test("each request links to its session", noSnapshot, async ({ canvas }) => {
  const list = within(canvas.getByRole("list", { name: "Sessions waiting for you" }))
  await expect(list.getByText(/2 permission requests/)).toBeVisible()
  await expect(list.getByText(/1 question/)).toBeVisible()
  await expect(list.getByRole("link", { name: "Build the store" })).toHaveAttribute(
    "href",
    `/sessions/${reporting.id}`
  )
  await expect(list.queryByText("Spike retries")).toBeNull()
})

/** Nothing waits for the engineer. */
export const Empty = meta.story({
  ...appStory,
  parameters: { app: at({ entries: [] }) },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByText("Nothing waits for you.")
  }
})

/** The Coordinator unreachable and nothing read: loading, and said to be as last read. */
export const Loading = meta.story({
  ...appStory,
  parameters: { app: at({ connection: { status: "retrying" } }) },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByText("Loading the inbox…")
  }
})

/** The Coordinator gone after the log was read: the items as last read, said so. */
export const Cached = meta.story({
  ...appStory,
  async play({ canvas, loaded }) {
    await heading(canvas)
    await reportItem(canvas)
    const app = loadedApp(loaded)
    app.coordinator.loseConnection()
    await app.coordinator.retriedWhileAway()
    await canvas.findByText(inboxAsLastRead)
  }
})

Cached.test(
  "the sidebar's count says it may be out of date, and no review can be sent",
  noSnapshot,
  async ({ canvas }) => {
    const sidebar = within(canvas.getByRole("navigation", { name: "Pages" }))
    await expect(sidebar.getByRole("link", { name: /Inbox/ })).toHaveTextContent(
      /may be out of date/
    )
    const item = await reportItem(canvas)
    await expect(item.getByRole("button", { name: "Approve 2" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
)

/** A review held while the engineer types more: the newer comment stays once it lands. */
const held = holdReplies(["WriteEntry"])

export const CommentChangedWhileSending = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: held.intercept }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    const box = item.getByRole("textbox", { name: "Comment (optional)" })
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    await userEvent.type(box, "First.")
    await userEvent.click(item.getByRole("button", { name: "Approve 1" }))
    await userEvent.type(box, " And more.")
    held.release()
    await waitFor(() =>
      expect(item.queryByRole("checkbox", { name: "Index the log by cursor" })).toBeNull()
    )
  }
})

CommentChangedWhileSending.test(
  "keeps what was typed after sending",
  noSnapshot,
  async ({ canvas }) => {
    const item = await reportItem(canvas)
    await expect(item.getByRole("textbox", { name: "Comment (optional)" })).toHaveValue(
      "First. And more."
    )
  }
)
