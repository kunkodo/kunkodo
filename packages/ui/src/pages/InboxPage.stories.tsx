import type { CoordinatorClient } from "@kunkodo/client"
import { type Session, SessionNotFound, StoreError } from "@kunkodo/protocol"
import { Effect } from "effect"
import { expect, fn, waitFor, within } from "storybook/test"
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

type Coordinator = typeof CoordinatorClient.Service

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

ReviewReplyLost.test(
  "once another client reviews a decision of it, Retry is refused, writes nothing, and can be dismissed",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    loadedApp(loaded).coordinator.append({
      type: "entry",
      entry: {
        id: entryId(60),
        workstreamId: workstreams[0]!.id,
        author: { type: "person", name: "Reviewer" },
        createdAt: now,
        body: { type: "review", verdict: "dispute", targets: [entryId(10)], text: "Not yet." }
      }
    })
    const item = await reportItem(canvas)
    await userEvent.click(item.getAllByRole("link", { name: "In the log" })[0]!)
    const entry = await entryOnPage(11)
    await userEvent.click(entry.getByRole("button", { name: "Retry" }))
    await expect(await entry.findByRole("alert")).toHaveTextContent(
      /reviewed some of these decisions since/
    )
    await expect(entry.queryByRole("button", { name: "Retry" })).toBeNull()
    await expect(entry.getByText("Declared")).toBeVisible()
    await userEvent.click(entry.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(entry.queryByRole("alert")).toBeNull())
    await expect((await entryOnPage(10)).getByText("Disputed")).toBeVisible()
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

/** An `intercept` whose first review the Coordinator could not store; the rest go through. */
const refuseFirst = (rpc: Coordinator): Partial<Coordinator> => {
  let refused = false
  const writeEntry = (input: never, options: never) =>
    refused
      ? (rpc.WriteEntry as (input: never, options: never) => Effect.Effect<unknown, unknown>)(
          input,
          options
        )
      : Effect.suspend(() => {
          refused = true
          return Effect.fail(new StoreError({ message: "disk full" }))
        })
  return { WriteEntry: writeEntry } as Partial<Coordinator>
}

ReviewFailed.test(
  "Retry of the failed review is refused once a decision of it was reviewed since",
  {
    ...noSnapshot,
    parameters: { ...noSnapshot.parameters, app: at({ handlers: {}, intercept: refuseFirst }) }
  },
  async ({ canvas, userEvent }) => {
    const item = await reportItem(canvas)
    // One of the two disputed on its own since.
    await userEvent.click(item.getAllByRole("link", { name: "In the log" })[0]!)
    const entry = await entryOnPage(10)
    await userEvent.click(entry.getByRole("button", { name: "Review…" }))
    await userEvent.click(entry.getByRole("button", { name: "Dispute" }))
    await entry.findByText("Disputed")
    // The failed approval stays on the other, and cannot undo that dispute.
    const other = await entryOnPage(11)
    await userEvent.click(other.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(other.getByRole("alert")).toHaveTextContent(/reviewed some of these decisions since/)
    )
    await expect(other.queryByRole("button", { name: "Retry" })).toBeNull()
    await expect(entry.getByText("Disputed")).toBeVisible()
    await expect(other.getByText("Declared")).toBeVisible()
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
    // Both deliveries failed, not still under way.
    const list = within(await canvas.findByRole("list", { name: "Agents not told yet" }))
    await waitFor(() => expect(list.getAllByText(/The agent could not be told/)).toHaveLength(2))
  }
})

AgentNotTold.test(
  "the inbox keeps each agent not told, by its decision, until it is dismissed",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const list = within(await canvas.findByRole("list", { name: "Agents not told yet" }))
    await waitFor(() => expect(list.getAllByRole("listitem")).toHaveLength(2))
    await expect(list.getByRole("link", { name: "Index the log by cursor" })).toBeVisible()
    await expect(list.getAllByText(/The agent could not be told/)).toHaveLength(2)
    await userEvent.click(list.getAllByRole("button", { name: "Dismiss" })[0]!)
    await waitFor(() => expect(list.getAllByRole("listitem")).toHaveLength(1))
  }
)

AgentNotTold.test(
  "the decision in the log says so too, with a retry of its own",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getAllByRole("link", { name: "Index the log by cursor" })[0]!)
    const entry = await entryOnPage(10)
    await entry.findByText("Your dispute: The agent could not be told.")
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
  async play({ canvas, loaded, userEvent }) {
    await heading(canvas)
    const item = await reportItem(canvas)
    const box = item.getByRole("textbox", { name: "Comment (optional)" })
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    await userEvent.type(box, "First.")
    await userEvent.click(item.getByRole("button", { name: "Approve 1" }))
    await userEvent.type(box, " And more.")
    held.release()
    // The write's own confirmation, not the feed's row, which can come first.
    const { coordinator } = loadedApp(loaded).client
    await waitFor(() =>
      expect(coordinator.decisionWrites.getSnapshot()[0]?.status).toBe("confirmed")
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

/** Session 1's decisions before its report arrives: under the session, not a report. */
const beforeReport = checkedEntries.filter(
  (entry) => entry.id !== entryId(12) && entry.id !== entryId(13)
)

export const BeforeTheReport = meta.story({
  ...appStory,
  parameters: { app: at({ entries: beforeReport }) },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByRole("checkbox", { name: "Keep second timestamps" })
  }
})

BeforeTheReport.test(
  "the engineer's choices stay as the report arrives, and go to no other item",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const item = within(
      canvas.getByRole("checkbox", { name: "Keep second timestamps" }).closest("article")!
    )
    await userEvent.click(item.getByRole("checkbox", { name: "Tell the agent" }))
    await userEvent.type(item.getByRole("textbox", { name: "Comment (optional)" }), "Kept.")
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    const { coordinator } = loadedApp(loaded)
    for (const n of [12, 13])
      coordinator.append({
        type: "entry",
        entry: checkedEntries.find((entry) => entry.id === entryId(n))!
      })
    const report = await reportItem(canvas)
    await report.findByRole("checkbox", { name: "Index the log by cursor" })
    await expect(report.getByRole("checkbox", { name: "Index the log by cursor" })).toBeChecked()
    await expect(report.getByRole("checkbox", { name: "Keep second timestamps" })).not.toBeChecked()
    await expect(report.getByRole("checkbox", { name: "Tell the agent" })).not.toBeChecked()
    const kept = report.getByRole("textbox", { name: "Comment (optional)" })
    await expect(kept).toHaveValue("Kept.")
    const others = canvas
      .getAllByRole("textbox", { name: "Comment (optional)" })
      .filter((box) => box !== kept)
    await expect(others.length).toBeGreaterThan(0)
    for (const box of others) await expect(box).toHaveValue("")
  }
)

/** Each lookup of a session the list lacks: by default, never answered. */
const lookups = fn((): Promise<Session> => new Promise<never>(() => {}))

/** The session list not read yet: the sessions items come from are named as just that. */
export const SessionsNotRead = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...at(),
      client: () => ({
        ...at({}, { sessions: [] }).client(),
        sessionsUnread: true,
        calls: { getSession: lookups }
      })
    }
  },
  async play({ canvas }) {
    await heading(canvas)
    await reportItem(canvas)
  }
})

SessionsNotRead.test(
  "says a session, asks nothing yet, and the badge counts the items",
  noSnapshot,
  async ({ canvas, loaded }) => {
    await expect(lookups).not.toHaveBeenCalled()
    const { host } = loadedApp(loaded)
    await waitFor(() => expect(host.badges.at(-1)).toBe(3))
    await expect(canvas.queryByText("a session not on this machine")).toBeNull()
    await expect(canvas.getAllByText("a session").length).toBeGreaterThan(0)
  }
)

/**
 * A decision arrived before its session's row: the list is read, but the
 * session is not in it yet, and the Agent Manager has not answered.
 */
export const SessionNotListedYet = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...at(),
      client: () => ({
        ...at({}, { sessions: [closed, checker] }).client(),
        calls: { getSession: () => new Promise<never>(() => {}) }
      })
    }
  },
  async play({ canvas }) {
    await heading(canvas)
    await reportItem(canvas)
  }
})

SessionNotListedYet.test(
  "names it a session until the Agent Manager says it has none",
  noSnapshot,
  async ({ canvas }) => {
    const item = await reportItem(canvas)
    await expect(item.getByText("a session")).toBeVisible()
    await expect(canvas.queryByText("a session not on this machine")).toBeNull()
  }
)

/** Only the report's decisions, reviewed: nothing left to review, and their agents not told. */
const onlyTheReport = checkedEntries.filter(
  (entry) => entry.id !== entryId(2) && entry.id !== entryId(14)
)

export const OnlyAgentsNotTold = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...at({ entries: onlyTheReport }),
      client: () => ({
        ...at({ entries: onlyTheReport }).client(),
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
    const list = within(await canvas.findByRole("list", { name: "Agents not told yet" }))
    await waitFor(() => expect(list.getAllByText(/The agent could not be told/)).toHaveLength(2))
  }
})

OnlyAgentsNotTold.test(
  "does not say nothing waits while an agent is not told",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.queryByRole("article")).toBeNull()
    await expect(canvas.queryByText("Nothing waits for you.")).toBeNull()
  }
)

/** A summary of the reporting session as `GetSession` answers with it. */
const asSession = (fields: Partial<Session> = {}): Session => {
  const { pendingPermissions: _p, pendingQuestions: _q, ...rest } = reporting
  return { ...rest, ...fields }
}

/** The story's client, with `GetSession` answering as given. */
const lookingUp = (getSession: () => Promise<Session>) => ({
  ...noSnapshot,
  parameters: {
    ...noSnapshot.parameters,
    app: {
      ...at(),
      client: () => ({
        ...at({}, { sessions: [closed, checker] }).client(),
        calls: { getSession }
      })
    }
  }
})

SessionNotListedYet.test(
  "names it as the Agent Manager has it",
  lookingUp(async () => asSession()),
  async ({ canvas }) => {
    const item = await reportItem(canvas)
    await expect(await item.findByRole("link", { name: "Build the store" })).toBeVisible()
  }
)

SessionNotListedYet.test(
  "says it is not on this machine once the Agent Manager has no such session",
  lookingUp(async () => {
    throw new SessionNotFound({ sessionId: reporting.id })
  }),
  async ({ canvas }) => {
    const item = await reportItem(canvas)
    await expect(await item.findByText("a session not on this machine")).toBeVisible()
  }
)

let lateAnswer: PromiseWithResolvers<Session> | undefined

SessionNotListedYet.test(
  "takes the list's row once it comes, whatever the lookup answers later",
  lookingUp(() => (lateAnswer = Promise.withResolvers<Session>()).promise),
  async ({ canvas, loaded }) => {
    const item = await reportItem(canvas)
    await waitFor(() => expect(lateAnswer).toBeDefined())
    loadedApp(loaded).putSession(reporting)
    await expect(await item.findByRole("link", { name: "Build the store" })).toBeVisible()
    lateAnswer!.resolve(asSession({ title: "An older title" }))
    await expect(item.getByRole("link", { name: "Build the store" })).toBeVisible()
    await expect(item.queryByText("An older title")).toBeNull()
  }
)
