import type { CoordinatorClient } from "@kunkodo/client"
import {
  type EventRecord,
  type MachineId,
  type Session,
  SessionNotFound,
  StoreError
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { appStory, loadedApp, type AppParameters } from "../test/appStory.tsx"
import { type FakeCoordinatorOptions, holdReplies, loseRequests } from "../test/fakeCoordinator.ts"
import { now, project, session, sessionId } from "../test/fixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { staleCheck } from "../test/evidenceFixtures.ts"
import { eventId, subscriptionId } from "../test/forgeFixtures.ts"
import { adasLaptop, gracesLaptop, team } from "../test/teamFixtures.ts"
import {
  checkedEntries,
  checkerSession,
  coreAttachments,
  coreEntries,
  entryId,
  workstreams
} from "../test/workstreamFixtures.ts"
import { InboxPage } from "./InboxPage.tsx"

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

/** The checked interval with two decisions and a report. */
const checkedItem = async (canvas: Canvas) => {
  const items = await canvas.findByRole("region", { name: "Decisions to review" })
  const [report] = await within(items).findAllByRole("article", { name: "Checked turn 7" })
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

/** Two checked intervals and a flagged decision in an open interval. */
export const WithItems = meta.story({
  ...appStory,
  async play({ canvas }) {
    await heading(canvas)
    const item = await checkedItem(canvas)
    await item.findByText("Step 4 is done: the read path.")
  }
})

WithItems.test(
  "lists each item's decisions with why they need review, newest interval first",
  noSnapshot,
  async ({ canvas }) => {
    const items = within(canvas.getByRole("region", { name: "Decisions to review" }))
    const articles = items.getAllByRole("article")
    await expect(articles.map((article) => article.getAttribute("aria-labelledby"))).toHaveLength(3)
    await expect(within(articles[0]!).getByRole("heading")).toHaveTextContent(
      "Decisions awaiting a check"
    )
    const item = await checkedItem(canvas)
    await expect(item.getByRole("checkbox", { name: "Index the log by cursor" })).toBeChecked()
    await expect(item.getByRole("checkbox", { name: "Keep second timestamps" })).toBeChecked()
    await expect(item.getByText("The checker could not corroborate it.")).toBeVisible()
    await expect(
      item.getByText("An agent superseded an approved decision:", { exact: false })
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
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
    await expect(item.getByRole("checkbox", { name: "Tell the agent" })).toBeChecked()
    await userEvent.type(item.getByRole("textbox", { name: "Comment (optional)" }), "Show a test.")
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    const app = loadedApp(loaded)
    await waitFor(() =>
      expect(
        [...app.client.coordinator.events.values()].filter(
          (event) => event.delivery.type === "delivered"
        )
      ).toHaveLength(2)
    )
    await expect([...app.client.coordinator.events.values()][0]?.event).toMatchObject({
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
    const unchecked = within(items.getAllByRole("article")[0]!)
    await expect(unchecked.queryByRole("checkbox", { name: "Tell the agent" })).toBeNull()
    await expect(
      unchecked.getByText("Its session is closed, so its agent cannot be told.")
    ).toBeVisible()
  }
)

/** One decision unticked and a comment written: the review covers what is left. */
export const ReviewingSelection = meta.story({
  ...appStory,
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await checkedItem(canvas)
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    await userEvent.type(
      item.getByRole("textbox", { name: "Comment (optional)" }),
      "The index waits for a query that needs it."
    )
  }
})

ReviewingSelection.test(
  "Tell the agent's help names the one decision selected",
  noSnapshot,
  async ({ canvas }) => {
    const item = await checkedItem(canvas)
    await expect(item.getByText(/the decision is told of a dispute/)).toBeVisible()
    await expect(item.queryByText(/these decisions/)).toBeNull()
  }
)

ReviewingSelection.test(
  "with nothing selected, neither verdict can be sent",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Approve 2" }))
    await waitFor(() => expect(item.getAllByText("Approving…")).toHaveLength(2))
  }
})

ReviewPending.test(
  "the decisions under review are left out of the next one, on the workstream page too",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    await waitFor(() => expect(item.getAllByRole("button", { name: "Retry" })).toHaveLength(2))
  }
})

ReviewReplyLost.test(
  "Retry sends the same review once, and its agents are told once",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const item = await checkedItem(canvas)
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
        [...app.client.coordinator.events.values()].filter(
          (event) => event.delivery.type === "delivered"
        )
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
    const item = await checkedItem(canvas)
    await userEvent.click(item.getAllByRole("link", { name: "In the log" })[0]!)
    const entry = await entryOnPage(11)
    await userEvent.click(entry.getByRole("button", { name: "Retry" }))
    await expect(await entry.findByRole("alert")).toHaveTextContent(
      /some of these decisions were reviewed since/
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
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Approve 2" }))
    await waitFor(() => expect(item.getAllByRole("alert")).toHaveLength(2))
  }
})

ReviewFailed.test(
  "Dismiss clears the failed review from each decision",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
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
      expect(other.getByRole("alert")).toHaveTextContent(
        /some of these decisions were reviewed since/
      )
    )
    await expect(other.queryByRole("button", { name: "Retry" })).toBeNull()
    await expect(entry.getByText("Disputed")).toBeVisible()
    await expect(other.getByText("Declared")).toBeVisible()
  }
)

/** A dispute confirmed, and telling its agents failed: each with Dismiss. */
export const AgentNotTold = meta.story({
  ...appStory,
  parameters: {
    app: at({ eventDelivery: { type: "undelivered", reason: "session_closed", at: 0 } })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await checkedItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    // The item goes with the review; what became of the events stays on the
    // workstream page, under each decision.
    await waitFor(() => expect(canvas.getAllByRole("article")).toHaveLength(2))
    // Both deliveries failed, not still under way.
    const list = within(await canvas.findByRole("list", { name: "Agents not told yet" }))
    await waitFor(() =>
      expect(list.getAllByText(/The agent could not be told/).length).toBeGreaterThanOrEqual(2)
    )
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
    await userEvent.click(list.getAllByRole("button", { name: /^Dismiss the event for/ })[0]!)
    await waitFor(() => expect(list.getAllByRole("listitem")).toHaveLength(1))
  }
)

AgentNotTold.test(
  "the decision in the log says so too, with a dismissal of its own",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getAllByRole("link", { name: "Index the log by cursor" })[0]!)
    const entry = await entryOnPage(10)
    await entry.findByText("Your dispute: The agent could not be told. Its session closed.")
    await expect(entry.getByRole("button", { name: /^Dismiss the event for/ })).toBeVisible()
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
    await checkedItem(canvas)
    const app = loadedApp(loaded)
    app.coordinator.loseConnection()
    await app.coordinator.retriedWhileAway()
    await canvas.findByText(
      "The Workstream Coordinator is unavailable. The inbox may be out of date."
    )
  }
})

export const AgentManagerStopped = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...at(),
      client: () => ({
        ...at().client(),
        list: "stopped",
        connection: { status: "retrying" }
      }),
      host: [{ state: "stopped" }]
    } satisfies AppParameters
  },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByText("The Agent Manager is stopped. The inbox may be out of date.")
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
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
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
    const item = await checkedItem(canvas)
    await expect(item.getByRole("textbox", { name: "Comment (optional)" })).toHaveValue(
      "First. And more."
    )
  }
)

/** The open interval before its check arrives. */
const beforeCheck = checkedEntries.filter((entry) => entry.id !== entryId(13))

export const BeforeTheCheck = meta.story({
  ...appStory,
  parameters: { app: at({ entries: beforeCheck }) },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByRole("checkbox", { name: "Keep second timestamps" })
  }
})

BeforeTheCheck.test(
  "the engineer's choices stay as the check arrives, and go to no other item",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const item = within(
      canvas.getByRole("checkbox", { name: "Keep second timestamps" }).closest("article")!
    )
    await userEvent.click(item.getByRole("checkbox", { name: "Tell the agent" }))
    await userEvent.type(item.getByRole("textbox", { name: "Comment (optional)" }), "Kept.")
    await userEvent.click(item.getByRole("checkbox", { name: "Keep second timestamps" }))
    const { coordinator } = loadedApp(loaded)
    coordinator.append({
      type: "entry",
      entry: checkedEntries.find((entry) => entry.id === entryId(13))!
    })
    const report = await checkedItem(canvas)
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
        ...at(
          {
            attachments: [
              ...coreAttachments,
              {
                sessionId: closed.id,
                workstreamId: workstreams[0]!.id,
                attachedAt: now - 3_000_000
              }
            ]
          },
          { sessions: [] }
        ).client(),
        sessionsUnread: true,
        calls: { getSession: lookups }
      })
    }
  },
  async play({ canvas }) {
    await heading(canvas)
    await checkedItem(canvas)
  }
})

SessionsNotRead.test(
  "shows a stale inbox count until the local session list is ready",
  noSnapshot,
  async ({ canvas, loaded }) => {
    await expect(lookups).not.toHaveBeenCalled()
    const { host } = loadedApp(loaded)
    await waitFor(() => expect(host.badges.at(-1)).toBe(3))
    await expect(canvas.getByRole("link", { name: /Inbox.*may be out of date/i })).toBeVisible()
    await expect(canvas.queryByText("a session not on this machine")).toBeNull()
    await expect(canvas.getAllByText("a session").length).toBeGreaterThan(0)
  }
)

SessionsNotRead.test(
  "sets the decision alert baseline after the session list catches up",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        ...at(),
        client: () => ({ ...at({}, { sessions: [] }).client(), sessionsUnread: true })
      }
    }
  },
  async ({ canvas, loaded }) => {
    const app = loadedApp(loaded)
    await waitFor(() => expect(app.host.badges.at(-1)).toBe(2))
    for (const summary of sessions) app.putSession(summary)
    app.finishSessionList()
    await waitFor(() => expect(app.host.badges.at(-1)).toBe(3))
    await expect(canvas.queryByText(/The inbox is catching up/)).toBeNull()
    await expect(app.host.notices).toHaveLength(0)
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
    await checkedItem(canvas)
  }
})

SessionNotListedYet.test(
  "names it a session until the Agent Manager says it has none",
  noSnapshot,
  async ({ canvas }) => {
    const item = await checkedItem(canvas)
    await expect(item.getByText("a session")).toBeVisible()
    await expect(canvas.queryByText("a session not on this machine")).toBeNull()
  }
)

/** A reviewed interval whose agent has yet to be told. */
const onlyTheInterval = checkedEntries.filter(
  (entry) => entry.id !== entryId(2) && entry.id !== entryId(14)
)

export const OnlyAgentsNotTold = meta.story({
  ...appStory,
  parameters: {
    app: at({
      entries: onlyTheInterval,
      eventDelivery: { type: "undelivered", reason: "session_closed", at: 0 }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const item = await checkedItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Dispute 2" }))
    const list = within(await canvas.findByRole("list", { name: "Agents not told yet" }))
    await waitFor(() =>
      expect(list.getAllByText(/The agent could not be told/).length).toBeGreaterThanOrEqual(2)
    )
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
    const item = await checkedItem(canvas)
    await expect(await item.findByRole("link", { name: "Build the store" })).toBeVisible()
  }
)

SessionNotListedYet.test(
  "says it is not on this machine once the Agent Manager has no such session",
  lookingUp(async () => {
    throw new SessionNotFound({ sessionId: reporting.id })
  }),
  async ({ canvas }) => {
    const item = await checkedItem(canvas)
    await expect(await item.findByText("a session not on this machine")).toBeVisible()
  }
)

let lateAnswer: PromiseWithResolvers<Session> | undefined

SessionNotListedYet.test(
  "takes the list's row once it comes, whatever the lookup answers later",
  lookingUp(() => (lateAnswer = Promise.withResolvers<Session>()).promise),
  async ({ canvas, loaded }) => {
    const item = await checkedItem(canvas)
    await waitFor(() => expect(lateAnswer).toBeDefined())
    loadedApp(loaded).putSession(reporting)
    await expect(await item.findByRole("link", { name: "Build the store" })).toBeVisible()
    lateAnswer!.resolve(asSession({ title: "An older title" }))
    await expect(item.getByRole("link", { name: "Build the store" })).toBeVisible()
    await expect(item.queryByText("An older title")).toBeNull()
  }
)

// A stale item (evidence-pointers-jira 0003, 0015): approved decisions a
// turn upended, as a checker found, under that turn.

const staleChecker = session(21, {
  title: "Check of turn 8",
  agent: "claude",
  closedAt: now - 120_000,
  checker: { turn: 8, reportingSessionId: reporting.id, workstreamId: workstreams[0]!.id }
})

/** The core log, where decision 3 is approved, and Claude's check of turn 8 that upended it. */
const staleAt = () =>
  at({ entries: [...coreEntries, staleCheck] }, { sessions: [...sessions, staleChecker] })

const staleItem = async (canvas: Canvas) => {
  const items = await canvas.findByRole("region", { name: "Decisions to review" })
  return within(await within(items).findByRole("article", { name: "Upended by turn 8" }))
}

/**
 * Approved decisions a turn upended, under the session and turn that did it:
 * the checker's verdict and reason, each decision stale with why, and the
 * same review as any other item.
 */
export const StaleItem = meta.story({
  ...appStory,
  parameters: { app: staleAt() },
  async play({ canvas }) {
    await heading(canvas)
    const item = await staleItem(canvas)
    await item.findByRole("list", { name: "Verdicts on approved decisions" })
  }
})

StaleItem.test(
  "says the turn and session that upended it, the verdict, and the stale status",
  noSnapshot,
  async ({ canvas }) => {
    const item = await staleItem(canvas)
    await expect(
      item.getByText(/The checker found that turn 8 of/, { selector: "span" })
    ).toHaveTextContent(
      "The checker found that turn 8 of Build the store upended approved decisions, in"
    )
    await expect(item.getByText("Upended")).toBeVisible()
    await expect(item.getByText("Stale")).toBeVisible()
    const reasons = within(item.getByRole("list", { name: "Why it needs review" }))
    await expect(reasons.getByRole("link", { name: "See the check" })).toBeVisible()
    await expect(item.getByRole("checkbox", { name: "Keep millisecond timestamps" })).toBeChecked()
  }
)

StaleItem.test(
  "counts in the sidebar as one item, and leaves once approved again",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const region = within(canvas.getByRole("region", { name: "Decisions to review" }))
    const count = region.getAllByRole("article").length
    const sidebar = within(canvas.getByRole("navigation", { name: "Pages" }))
    await expect(sidebar.getByRole("link", { name: /Inbox/ })).toHaveTextContent(
      `${count} ${count === 1 ? "item" : "items"}`
    )
    const item = await staleItem(canvas)
    await userEvent.click(item.getByRole("button", { name: "Approve 1" }))
    await waitFor(() =>
      expect(region.queryByRole("article", { name: "Upended by turn 8" })).toBeNull()
    )
    const written = [...loadedApp(loaded).client.coordinator.entries.values()].findLast(
      (row) => row.body.type === "review"
    )
    await expect(written?.body).toMatchObject({ verdict: "approve", targets: [entryId(3)] })
    await expect(sidebar.getByRole("link", { name: /Inbox/ })).toHaveTextContent(
      `${count - 1} ${count - 1 === 1 ? "item" : "items"}`
    )
  }
)

const adasSession = coreAttachments.map((attachment) => ({
  ...attachment,
  machineId: attachment.sessionId === reporting.id ? adasLaptop.id : gracesLaptop.id
}))

/**
 * On a team, from another machine of the engineer's own: its sessions'
 * decisions wait here too, named by that machine, and a teammate's do not.
 */
export const FromMyOtherMachine = meta.story({
  ...appStory,
  parameters: { app: at({ team, attachments: adasSession }, { sessions: [] }) },
  async play({ canvas }) {
    await heading(canvas)
    const item = await checkedItem(canvas)
    await item.findByRole("link", { name: "your session on ada-travel" })
  }
})

FromMyOtherMachine.test(
  "leaves out the decisions of a session no machine of the engineer's has",
  noSnapshot,
  async ({ canvas }) => {
    const items = within(canvas.getByRole("region", { name: "Decisions to review" }))
    await expect(items.queryByText("Retry reads three times")).toBeNull()
    await expect(items.queryByText(/grace-macbook/)).toBeNull()
  }
)

/** The team revoked this machine: the inbox as last read, with why. */
export const Revoked = meta.story({
  ...appStory,
  parameters: { app: at({ team, attachments: adasSession }) },
  async play({ canvas, loaded }) {
    await heading(canvas)
    await checkedItem(canvas)
    const app = loadedApp(loaded)
    app.coordinator.loseConnection()
    app.coordinator.setConnection({ status: "revoked" })
    await canvas.findByText(/^This machine was revoked by the Workstream Coordinator/)
  }
})

Revoked.test(
  "reviews nothing, and marks the sidebar's count and leaves the badge at it",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const item = await checkedItem(canvas)
    await expect(item.getByRole("button", { name: /^Approve/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    const link = canvas.getByRole("link", { name: /^Inbox \d/ })
    await expect(link).toHaveTextContent(/may be out of date/)
    const shown = Number(/(\d+)\?/.exec(link.textContent ?? "")?.[1])
    await expect(loadedApp(loaded).host.badges.at(-1)).toBe(shown)
  }
)

/** A dispute that reached no agent, for a session on the machine. */
const untold = (n: number, machineId: MachineId) => ({
  attachment: {
    sessionId: sessionId(n),
    workstreamId: workstreams[0]!.id,
    attachedAt: now,
    machineId
  },
  event: {
    id: eventId(n),
    subscriber: { type: "session", sessionId: sessionId(n) },
    subscriptionId: subscriptionId(n),
    event: {
      type: "decision_disputed",
      workstreamId: workstreams[0]!.id,
      decisionId: entryId(2),
      author: { type: "person", name: "Engineer" },
      reason: "Status belongs in a column."
    },
    createdAt: now,
    delivery: { type: "undelivered", at: now, reason: "session_closed" }
  } satisfies EventRecord
})
const hers = untold(30, gracesLaptop.id)
const mine = untold(31, adasLaptop.id)

Empty.test(
  "leaves a teammate's agents that were not told to the teammate",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        team,
        entries: [],
        subscriptions: [],
        attachments: [hers.attachment],
        events: [hers.event]
      })
    }
  },
  async ({ canvas }) => {
    await expect(canvas.getByText("Nothing waits for you.")).toBeVisible()
    await expect(canvas.queryByRole("region", { name: "Agents not told yet" })).toBeNull()
  }
)

OnlyAgentsNotTold.test(
  "lists those of every machine of the engineer's, and of no other's",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        team,
        entries: onlyTheInterval,
        eventDelivery: { type: "undelivered", reason: "session_closed", at: 0 },
        attachments: [...adasSession, hers.attachment, mine.attachment],
        events: [hers.event, mine.event]
      })
    }
  },
  async ({ canvas }) => {
    const list = canvas.getByRole("list", { name: "Agents not told yet" })
    await expect(within(list).getByRole("link", { name: /ada-travel/ })).toBeVisible()
    await expect(within(list).queryByRole("link", { name: /grace-macbook/ })).toBeNull()
  }
)
