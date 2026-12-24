import type { CoordinatorClient, FeedStatus } from "@kunkodo/client"
import {
  anyJiraSite,
  type Entry,
  type EventRecord,
  forgeItemRefOf,
  type Link,
  type MachineId,
  makeLink,
  sourceTrustRequired,
  StoreError,
  subscriberSession,
  SubscriptionId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { useState } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { AppContextProvider } from "../AppContext.tsx"
import { subscriptionsUnchecked } from "../hooks/useDecisions.ts"
import { useInbox } from "../hooks/useInbox.ts"
import { appStory, loadedApp, type AppParameters, type LoadedApp } from "../test/appStory.tsx"
import { fakeChat, settable } from "../test/fakeClient.ts"
import {
  type FakeCoordinatorOptions,
  holdReplies,
  loseReplies,
  loseRequests,
  workstreamId
} from "../test/fakeCoordinator.ts"
import { now, project, session, sessionId } from "../test/fixtures.ts"
import {
  commit,
  commitRead,
  eventId,
  giteaIssue,
  giteaIssueRead,
  jiraIssueRead,
  pullRequest,
  pullRequestRead
} from "../test/forgeFixtures.ts"
import {
  evidenceEntry,
  holdsCheck,
  openedAndMerged,
  pointerEntries,
  staleCheck
} from "../test/evidenceFixtures.ts"
import { held } from "../test/held.ts"
import { ada, adasDesk, adasLaptop, grace, gracesLaptop, team } from "../test/teamFixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import {
  projectsAsLastRead,
  projectsWaitingForAgentManager,
  projectsWaitingForCoordinator
} from "../lib/workstreamProjects.ts"
import {
  checkedEntries,
  checkerSession,
  coreAttachments,
  coreEntries,
  coreWorkstream,
  entryId,
  workstream,
  workstreams
} from "../test/workstreamFixtures.ts"
import { WorkstreamPage } from "./WorkstreamPage.tsx"
import { findOption } from "../test/options.ts"

const projects = [project(1, { name: "kunkodo" })]
const sessions = [session(1, { title: "Build the store", agent: "codex", state: "running" })]

/** The whole app at the core workstream's page, over a Coordinator that has `coordinator`. */
const at = (coordinator: FakeCoordinatorOptions = {}, path = `/workstreams/${coreWorkstream.id}`) =>
  ({
    path,
    client: () => ({
      projects,
      sessions,
      coordinator: {
        workstreams,
        entries: coreEntries,
        attachments: coreAttachments,
        ...coordinator
      }
    })
  }) satisfies AppParameters

const meta = preview.meta({
  component: WorkstreamPage,
  parameters: { layout: "fullscreen", app: at() }
})

const heading = (canvas: Pick<ReturnType<typeof within>, "findByRole">) =>
  canvas.findByRole("heading", { name: coreWorkstream.title, level: 1 }, { timeout: 5000 })

const stageControl = (canvas: Pick<ReturnType<typeof within>, "getByRole">) =>
  canvas.getByRole("combobox", { name: "Stage" })

const chooseStage = async (
  canvas: Pick<ReturnType<typeof within>, "getByRole">,
  userEvent: { click: (element: Element) => Promise<void> },
  label: "Backlog" | "Active" | "Done"
) => {
  const stage = stageControl(canvas)
  await waitFor(() => expect(stage).toBeEnabled())
  await userEvent.click(stage)
  await userEvent.click(await findOption(stage, label))
}

/** An entry of the log, by the fixture's number. */
const decision = (canvasElement: HTMLElement, id: number) =>
  within(canvasElement.ownerDocument.getElementById(`entry-${entryId(id)}`)!)

/** Reviews a decision of the log as the engineer does: Review…, a comment, and the verdict. */
const review = async (
  canvasElement: HTMLElement,
  userEvent: {
    click: (element: Element) => Promise<void>
    type: (element: Element, text: string) => Promise<void>
  },
  id: number,
  verdict: "Approve" | "Dispute",
  comment = ""
) => {
  const entry = decision(canvasElement, id)
  await userEvent.click(entry.getByRole("button", { name: "Review…" }))
  if (comment !== "")
    await userEvent.type(entry.getByRole("textbox", { name: "Comment (optional)" }), comment)
  await userEvent.click(entry.getByRole("button", { name: verdict }))
}

/**
 * The core workstream: its stage, brief and links, its sessions (one on this
 * machine, one not), and a log with a note, a report, and a decision in each
 * status, one still needing review, one superseded, and the engineer's reviews.
 */
export const Loaded = meta.story({
  ...appStory,
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByRole("list", { name: "Log" })
    // Its sessions, named from the Agent Manager's list.
    const attached = await canvas.findByRole("list", { name: "Sessions" })
    await within(attached).findByRole("link", { name: /Build the store/ })
  }
})

function InboxCount() {
  const { count, entryStatus, ready } = useInbox()
  return (
    <output aria-label="Inbox count">
      {count}, {entryStatus}, {ready ? "ready" : "cached"}
    </output>
  )
}

function InboxFeedProbe({ app }: { readonly app: LoadedApp }) {
  const coordinator = app.client.coordinator!
  const [entryState] = useState(() =>
    settable({ ...coordinator.entryState.getSnapshot(), status: "live" as FeedStatus })
  )
  const client = { ...app.client, coordinator: { ...coordinator, entryState: entryState.store } }
  return (
    <AppContextProvider value={{ client, config: app.host.config }}>
      <InboxCount />
      <button
        type="button"
        onClick={() => entryState.set({ ...entryState.store.getSnapshot(), status: "retrying" })}
      >
        Disconnect entry feed
      </button>
    </AppContextProvider>
  )
}

Loaded.test(
  "marks the inbox count as cached when the entry feed disconnects",
  {
    ...noSnapshot,
    render: (_, { loaded }) => {
      const app = loadedApp(loaded)
      return (
        <>
          {app.element}
          <InboxFeedProbe app={app} />
        </>
      )
    }
  },
  async ({ canvas, userEvent }) => {
    const count = canvas.getByRole("status", { name: "Inbox count" })
    await waitFor(() => expect(count).toHaveTextContent("1, live, ready"))
    await userEvent.click(canvas.getByRole("button", { name: "Disconnect entry feed" }))
    await waitFor(() => expect(count).toHaveTextContent("1, retrying, cached"))
  }
)

Loaded.test(
  "shows each decision's status, what supersedes it, and its session and turn",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await expect(declared.getByText("Declared")).toBeInTheDocument()
    await expect(declared.getByText("Needs review")).toBeInTheDocument()
    await expect(declared.getByText(/turn 3/)).toBeInTheDocument()
    await expect(decision(canvasElement, 3).getByText("Approved")).toBeInTheDocument()
    await expect(
      decision(canvasElement, 3).getByText(/a session not on this machine/)
    ).toBeInTheDocument()
    await expect(decision(canvasElement, 5).getByText("Disputed")).toBeInTheDocument()
    const superseded = decision(canvasElement, 7)
    const badge = superseded.getByText("Superseded", { exact: true })
    const oldChoice = superseded.getByText("Poll the Coordinator every second", { exact: true })
    const currentChoice = decision(canvasElement, 8).getByText(
      "Follow the Coordinator's change feed",
      {
        exact: true
      }
    )
    await expect(badge).toHaveStyle({ textDecorationLine: "none" })
    await expect(oldChoice).toHaveStyle({ color: getComputedStyle(badge).color })
    await expect(oldChoice).not.toHaveStyle({ color: getComputedStyle(currentChoice).color })
    await expect(superseded.getByText(/Superseded by/)).toBeVisible()
    // No review of a decision that is superseded for good.
    await expect(superseded.queryByRole("button", { name: "Review…" })).toBeNull()
    await userEvent.click(
      superseded.getByRole("button", { name: "Follow the Coordinator's change feed" })
    )
    await expect(canvasElement.ownerDocument.getElementById(`entry-${entryId(8)}`)).toHaveFocus()
    // The entry's session is a link to it.
    await userEvent.click(declared.getByRole("link", { name: "Build the store" }))
    await canvas.findByRole("heading", { name: "Build the store", level: 1 }, { timeout: 5000 })
  }
)

Loaded.test(
  "approving a decision writes the engineer's review, and the status follows the log",
  noSnapshot,
  async ({ canvasElement, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await review(canvasElement, userEvent, 2, "Approve")
    await waitFor(() => expect(declared.getByText("Approved")).toBeInTheDocument())
    await expect(declared.queryByText("Needs review")).toBeNull()
    // The review is in the log, by the engineer.
    const log = within(canvasElement.ownerDocument.querySelector("[aria-label=Log]")!)
    await expect(log.getAllByRole("heading", { name: "Approval" })).toHaveLength(2)
  }
)

Loaded.test(
  "a note is added to the log and the box is emptied",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const box = canvas.getByRole("textbox", { name: "Note" })
    await userEvent.type(box, "Paging waits for the backlog.")
    await userEvent.click(canvas.getByRole("button", { name: "Add note" }))
    await canvas.findByText("Paging waits for the backlog.")
    await waitFor(() => expect(box).toHaveValue(""))
  }
)

/**
 * Reviewing a decision: the comment, which a dispute takes as its reason,
 * and "Tell the agent", on, before it is sent.
 */
export const Disputing = meta.story({
  ...appStory,
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await userEvent.click(decision(canvasElement, 2).getByRole("button", { name: "Review…" }))
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Comment (optional)" }),
      "Status belongs in a column."
    )
  }
})

Disputing.test(
  "writes the dispute with its reason, and the decision is disputed",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await expect(canvas.getByRole("textbox", { name: "Comment (optional)" })).toHaveAttribute(
      "maxlength",
      "100000"
    )
    await expect(declared.getByRole("checkbox", { name: "Tell the agent" })).toBeChecked()
    await userEvent.click(declared.getByRole("button", { name: "Dispute" }))
    await waitFor(() => expect(declared.getByText("Disputed")).toBeInTheDocument())
    await canvas.findByText("Status belongs in a column.")
    // Its session is told, once the dispute is confirmed.
    await declared.findByText("Your dispute: The agent was told.")
  }
)

Disputing.test(
  "waits for the deciding session's subscription before sending a dispute",
  noSnapshot,
  async ({ canvasElement, loaded, userEvent }) => {
    const app = loadedApp(loaded)
    const { coordinator } = app.client
    const original = coreEntries.find((entry) => entry.id === entryId(2))!
    const entry = { ...original, id: entryId(90), createdAt: now }
    const release = app.coordinator.holdProjection("subscriptions")
    let releaseNext: (() => void) | undefined
    try {
      const cursor = app.coordinator.append({ type: "entry", entry })
      app.coordinator.append({
        type: "subscription",
        subscription: {
          id: SubscriptionId.make("01a28005-0000-7000-8000-000000000090"),
          subscriber: { type: "session", sessionId: sessionId(1) },
          target: { type: "decision", decisionId: entry.id, workstreamId: entry.workstreamId },
          createdBy: entry.author,
          createdAt: now
        }
      })
      await waitFor(() => expect(coordinator.entries.has(entry.id)).toBe(true))
      await expect(coordinator.subscriptionState.getSnapshot().status).toBe("live")
      await expect(coordinator.subscriptionState.getSnapshot().position!.last.cursor).toBeLessThan(
        cursor
      )
      const fresh = await waitFor(() => {
        const row = decision(canvasElement, 90)
        row.getByRole("button", { name: "Review…" })
        return row
      })
      await userEvent.click(fresh.getByRole("button", { name: "Review…" }))
      const dispute = fresh.getByRole("button", { name: "Dispute" })
      await expect(dispute).toHaveAttribute("aria-disabled", "true")
      await expect(dispute).toHaveAttribute(
        "title",
        "Waiting for the Workstream Coordinator's subscriptions to catch up."
      )
      await userEvent.click(dispute)
      await expect(coordinator.decisionWrites.getSnapshot()).toHaveLength(0)

      releaseNext = app.coordinator.holdProjection("subscriptions")
      release()
      await waitFor(() =>
        expect(coordinator.subscriptionState.getSnapshot().position!.last.cursor).toBe(cursor)
      )
      await expect(dispute).toHaveAttribute("aria-disabled", "true")
      releaseNext()
      await expect(await fresh.findByRole("checkbox", { name: "Tell the agent" })).toBeChecked()
      await userEvent.click(dispute)
      await fresh.findByText("Your dispute: The agent was told.")
    } finally {
      release()
      releaseNext?.()
    }
  }
)

Disputing.test(
  "approving with a comment writes the comment in the approval",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await userEvent.click(declared.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(declared.getByText("Approved")).toBeInTheDocument())
    await canvas.findByText("Status belongs in a column.")
    // An approval tells no agent.
    await expect(declared.queryByText(/The agent was told/)).toBeNull()
  }
)

Disputing.test(
  "unticking Tell the agent sends the dispute and no event",
  noSnapshot,
  async ({ canvasElement, loaded, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await userEvent.click(declared.getByRole("checkbox", { name: "Tell the agent" }))
    await userEvent.click(declared.getByRole("button", { name: "Dispute" }))
    await waitFor(() => expect(declared.getByText("Disputed")).toBeInTheDocument())
    await expect([...loadedApp(loaded).client.coordinator.events.values()]).toHaveLength(0)
  }
)

Disputing.test(
  "the comment empties once the review is confirmed, unless it changed meanwhile",
  noSnapshot,
  async ({ canvasElement, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await userEvent.click(declared.getByRole("button", { name: "Dispute" }))
    await waitFor(() => expect(declared.getByText("Disputed")).toBeInTheDocument())
    await userEvent.click(declared.getByRole("button", { name: "Review…" }))
    await expect(declared.getByRole("textbox", { name: "Comment (optional)" })).toHaveValue("")
  }
)

/** An approval waiting for the Coordinator's answer. */
export const Approving = meta.story({
  ...appStory,
  parameters: { app: at({ handlers: { WriteEntry: () => Effect.never } }) },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Approve")
    await canvas.findByText("Approving…")
  }
})

Approving.test(
  "no other review of the decision is sent meanwhile",
  noSnapshot,
  async ({ canvasElement }) => {
    await expect(
      decision(canvasElement, 2).getByRole("button", { name: "Review…" })
    ).toHaveAttribute("aria-disabled", "true")
  }
)

/** The Coordinator could not store the review: said as such, with Retry and Dismiss. */
export const ReviewRefused = meta.story({
  ...appStory,
  parameters: {
    app: at({
      handlers: { WriteEntry: () => Effect.fail(new StoreError({ message: "disk full" })) }
    })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Approve")
    await canvas.findByRole("alert")
  }
})

ReviewRefused.test(
  "the decision stays declared, and Dismiss clears the failure",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "The Workstream Coordinator could not read or write its data."
    )
    await expect(canvas.getByRole("button", { name: "Retry" })).toBeInTheDocument()
    await expect(decision(canvasElement, 2).getByText("Declared")).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    await expect(
      decision(canvasElement, 2).getByRole("button", { name: "Review…" })
    ).not.toHaveAttribute("aria-disabled", "true")
  }
)

/** The Coordinator refused the review for good: said as such, with Dismiss and no Retry. */
export const ReviewRejected = meta.story({
  ...appStory,
  parameters: {
    app: at({
      handlers: {
        WriteEntry: ({ workstreamId: id }) =>
          Effect.fail(new WorkstreamNotFound({ workstreamId: id }))
      }
    })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Approve")
    await canvas.findByRole("alert")
  }
})

ReviewRejected.test("offers no Retry", noSnapshot, async ({ canvas }) => {
  await expect(canvas.getByRole("alert")).toHaveTextContent("the workstream no longer exists")
  await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
  await expect(canvas.getByRole("button", { name: "Dismiss" })).toBeInTheDocument()
})

/** The review was sent and its reply lost: it may have been written, so Retry is offered. */
export const ReviewReplyLost = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: loseReplies(["WriteEntry"]) }) },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Approve")
    await canvas.findByRole("button", { name: "Retry" })
  }
})

ReviewReplyLost.test(
  "Retry sends the same review under the same key, which writes it once",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    const log = within(canvasElement.ownerDocument.querySelector("[aria-label=Log]")!)
    // The fixture's approval, and this one: once, though it was sent twice.
    await expect(log.getAllByRole("heading", { name: "Approval" })).toHaveLength(2)
    await expect(decision(canvasElement, 2).getByText("Approved")).toBeInTheDocument()
  }
)

/** Editing the workstream: its title, brief and links. */
export const Editing = meta.story({
  ...appStory,
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await canvas.findByRole("form", { name: "Edit workstream" })
  }
})

Editing.test(
  "limits the brief, link fields and number of links",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        workstreams: [
          {
            ...coreWorkstream,
            links: Array.from({ length: 99 }, (_, i) => ({ kind: "path", target: `link-${i}` }))
          },
          ...workstreams.slice(1)
        ]
      })
    }
  },
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("textbox", { name: "Brief" })).toHaveAttribute(
      "maxlength",
      "100000"
    )
    const add = canvas.getByRole("button", { name: "Add link" })
    await userEvent.click(add)
    await expect(add).toHaveAttribute("aria-disabled", "true")
    await expect(
      canvas.getByRole("textbox", { name: "Link 100: address or path" })
    ).toHaveAttribute("maxlength", "2048")
    await expect(canvas.getByRole("textbox", { name: "Link 100: label" })).toHaveAttribute(
      "maxlength",
      "200"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Remove link 100" }))
    await expect(add).not.toHaveAttribute("aria-disabled", "true")
  }
)

Editing.test(
  "saves only what changed, and the page and the sidebar follow",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const title = canvas.getByRole("textbox", { name: "Title" })
    await userEvent.clear(title)
    await userEvent.type(title, "Coordinator core")
    await userEvent.click(canvas.getByRole("button", { name: "Add link" }))
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Link 3: address or path" }),
      "apps/workstream-coordinator"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("heading", { name: "Coordinator core", level: 1 })
    await expect(canvas.getByText("apps/workstream-coordinator")).toBeInTheDocument()
    const sidebar = canvas.getByRole("complementary", { name: "Projects and sessions" })
    await within(sidebar).findByRole("link", { name: "Coordinator core" })
    await expect(stageControl(canvas)).toHaveTextContent("Active")
  }
)

Editing.test(
  "detects a link's kind from its address, and keeps a kind the engineer chose",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Add link" }))
    const kind = canvas.getByRole("combobox", { name: "Link 3: kind" })
    await expect(kind).toHaveTextContent("Detect")
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Link 3: address or path" }),
      "https://gitea.example.test/team/app/pulls/9"
    )
    await expect(kind).toHaveTextContent("Detect: Pull request")
    // A stored link that its address would detect as it is says Detect too.
    await expect(canvas.getByRole("combobox", { name: "Link 1: kind" })).toHaveTextContent(
      "Detect: Pull request"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Add link" }))
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Link 4: address or path" }),
      "https://github.com/kunkodo/kunkodo/issues/3"
    )
    const chosen = canvas.getByRole("combobox", { name: "Link 4: kind" })
    await userEvent.click(chosen)
    await userEvent.click(await findOption(chosen, "Web page"))
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    const links = await canvas.findByRole("list", { name: "Links" })
    await expect(await within(links).findByText("team/app#9")).toHaveClass("font-mono")
    // Kept as a web page: shown by its address, not as an issue.
    await expect(
      within(links).getByRole("button", { name: "https://github.com/kunkodo/kunkodo/issues/3" })
    ).toBeInTheDocument()
  }
)

/** An edit waiting for the Coordinator's answer: shown over the record, the editor open meanwhile. */
export const EditPending = meta.story({
  ...appStory,
  parameters: { app: at({ handlers: { UpdateWorkstream: () => Effect.never } }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), " (revised)")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText("Saving…")
  }
})

/** The Coordinator refused the edit: the record as it was, the editor with what was typed, and why. */
export const EditRefused = meta.story({
  ...appStory,
  parameters: {
    app: at({
      handlers: { UpdateWorkstream: () => Effect.fail(new StoreError({ message: "disk full" })) }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), " (revised)")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("alert")
  }
})

/**
 * A link refused, with an entry's kind and no entry's id: the editor stays
 * open with everything typed, and says why.
 */
export const EditLinkRefused = meta.story({
  ...appStory,
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Brief" }), " More.")
    await userEvent.click(canvas.getByRole("button", { name: "Add link" }))
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Link 3: address or path" }),
      "the feed decision"
    )
    await userEvent.click(canvas.getByRole("combobox", { name: "Link 3: kind" }))
    await userEvent.click(await findOption(canvasElement, "Entry"))
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("alert")
  }
})

EditLinkRefused.test(
  "keeps every change typed, and saves them all once the link is corrected",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("form", { name: "Edit workstream" })).toBeInTheDocument()
    await expect(canvas.getByRole("textbox", { name: "Brief" })).toHaveValue(
      `${coreWorkstream.brief} More.`
    )
    const target = canvas.getByRole("textbox", { name: "Link 3: address or path" })
    await expect(target).toHaveValue("the feed decision")
    await userEvent.clear(target)
    await userEvent.type(target, entryId(8))
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    const links = await canvas.findByRole("list", { name: "Links" })
    await within(links).findByRole("link", { name: "Follow the Coordinator's change feed" })
    await expect(
      canvas.getByText(/Agents write through the Agent Manager's MCP server\. More\./)
    ).toBeInTheDocument()
    await expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull()
    await expect(canvas.queryByRole("alert")).toBeNull()
  }
)

/** The edit sent, its reply lost: Retry, with the editor still open. */
export const EditReplyLost = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: loseReplies(["UpdateWorkstream"]) }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), " (revised)")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("button", { name: "Retry" })
  }
})

EditReplyLost.test("Retry confirms the same edit", noSnapshot, async ({ canvas, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
  await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
  await canvas.findByRole("heading", { name: `${coreWorkstream.title} (revised)`, level: 1 })
})

EditReplyLost.test(
  "after leaving and coming back, Retry still says newer changes are not in it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("link", { name: "Inbox and checker" }))
    await canvas.findByRole("heading", { name: "Inbox and checker", level: 1 })
    await userEvent.click(
      await canvas.findByRole("link", { name: `${coreWorkstream.title} (revised)` })
    )
    await canvas.findByRole("heading", { name: `${coreWorkstream.title} (revised)`, level: 1 })
    await userEvent.click(await canvas.findByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Brief" }), " More.")
    await canvas.findByText(/Retry sends the version you saved/)
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    await canvas.findByText(/The earlier version was saved/)
    await expect(canvas.getByRole("textbox", { name: "Brief" })).toHaveValue(
      `${coreWorkstream.brief} More.`
    )
  }
)

const editHeld = holdReplies(["UpdateWorkstream"])
const titleBox = (canvas: Pick<ReturnType<typeof within>, "getByRole">) =>
  canvas.getByRole("textbox", { name: "Title" })

/**
 * Typed into while its save was answered: the saved version shows, and the
 * editor stays open with the newer changes, which it says are not saved yet.
 */
export const EditChangedWhileSaving = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: editHeld.intercept }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(titleBox(canvas), " (revised)")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText("Saving…")
    await userEvent.type(titleBox(canvas), " again")
    editHeld.release()
    await canvas.findByRole("heading", { name: `${coreWorkstream.title} (revised)`, level: 1 })
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await expect(titleBox(canvas)).toHaveValue(`${coreWorkstream.title} (revised) again`)
    await canvas.findByText(/The earlier version was saved/)
  }
})

EditChangedWhileSaving.test(
  "keeps the newer changes, and Save sends them",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await canvas.findByRole("heading", { name: `${coreWorkstream.title} (revised)`, level: 1 })
    await expect(titleBox(canvas)).toHaveValue(`${coreWorkstream.title} (revised) again`)
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("heading", {
      name: `${coreWorkstream.title} (revised) again`,
      level: 1
    })
    await expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull()
    await expect(canvas.queryByText(/The earlier version was saved/)).toBeNull()
  }
)

const editWrite = fn<(input: Parameters<Coordinator["UpdateWorkstream"]>[0]) => void>()
const loseEditReply = (rpc: Coordinator): Pick<Coordinator, "UpdateWorkstream"> => {
  const lost = loseReplies(["UpdateWorkstream"])(rpc) as Pick<Coordinator, "UpdateWorkstream">
  return {
    UpdateWorkstream: (input, options) => {
      editWrite(input)
      return lost.UpdateWorkstream(input, options)
    }
  }
}

/**
 * Changed after its reply was lost: Retry sends the version first submitted,
 * under its key, and says the newer changes wait for Save.
 */
export const EditChangedBeforeRetry = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: loseEditReply }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(titleBox(canvas), " (revised)")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("button", { name: "Retry" })
    await userEvent.type(titleBox(canvas), " again")
    await canvas.findByText(/Retry sends the version you saved/)
  }
})

EditChangedBeforeRetry.test(
  "Retry saves the original under its key, and the newer changes stay for Save",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await canvas.findByRole("heading", { name: `${coreWorkstream.title} (revised)`, level: 1 })
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    await expect(titleBox(canvas)).toHaveValue(`${coreWorkstream.title} (revised) again`)
    await canvas.findByText(/The earlier version was saved/)
    await expect(editWrite).toHaveBeenCalledTimes(2)
    const [first, retried] = editWrite.mock.calls.map(([input]) => input)
    await expect(retried).toEqual(first)
    await expect(retried).toMatchObject({ title: `${coreWorkstream.title} (revised)` })
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("heading", {
      name: `${coreWorkstream.title} (revised) again`,
      level: 1
    })
    await expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull()
  }
)

const linkHeld = holdReplies(["UpdateWorkstream"])

/**
 * A link added while the previous save was sent, with its label typed and no
 * address yet: the save answered, the editor stays open with the new row.
 */
export const EditLinkAddedWhileSaving = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: linkHeld.intercept }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Link 1: label" }), " revised")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText("Saving…")
    await userEvent.click(canvas.getByRole("button", { name: "Add link" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Link 3: label" }), "Review notes")
    linkHeld.release()
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await canvas.findByText(/The earlier version was saved/)
  }
})

EditLinkAddedWhileSaving.test(
  "keeps the half-entered link, and Save sends it once it has an address",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("form", { name: "Edit workstream" })).toBeInTheDocument()
    await expect(canvas.getByRole("textbox", { name: "Link 3: label" })).toHaveValue("Review notes")
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Link 3: address or path" }),
      "docs/review.md"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    const links = await canvas.findByRole("list", { name: "Links" })
    await within(links).findByText("Review notes")
    await expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull()
  }
)

const renameElsewhere = (
  loaded: Parameters<typeof loadedApp>[0],
  fields: { readonly title?: string; readonly links?: ReadonlyArray<Link> }
) =>
  loadedApp(loaded).coordinator.append({
    type: "workstream",
    workstream: { ...coreWorkstream, ...fields, updatedAt: now + 60_000 }
  })

Editing.test(
  "after a title save, a later Save of the brief leaves a rename made elsewhere",
  {
    ...noSnapshot,
    parameters: { ...noSnapshot.parameters, app: at({ intercept: editHeld.intercept }) }
  },
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.type(titleBox(canvas), " revised")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText("Saving…")
    await userEvent.type(canvas.getByRole("textbox", { name: "Brief" }), " More.")
    editHeld.release()
    await canvas.findByText(/The earlier version was saved/)
    renameElsewhere(loaded, { title: "Renamed elsewhere" })
    await canvas.findByRole("heading", { name: "Renamed elsewhere", level: 1 })
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText(/Agents write through the Agent Manager's MCP server\. More\./)
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent("Renamed elsewhere")
  }
)

Editing.test(
  "after a link save, a later Save of the brief leaves links changed elsewhere",
  {
    ...noSnapshot,
    parameters: { ...noSnapshot.parameters, app: at({ intercept: editHeld.intercept }) }
  },
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Link 1: label" }), " revised")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText("Saving…")
    await userEvent.type(canvas.getByRole("textbox", { name: "Brief" }), " More.")
    editHeld.release()
    await canvas.findByText(/The earlier version was saved/)
    renameElsewhere(loaded, { links: [makeLink({ target: "docs/elsewhere.md" })] })
    const links = () => canvas.getByRole("list", { name: "Links" })
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText(/Agents write through the Agent Manager's MCP server\. More\./)
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await expect(within(links()).getByText("docs/elsewhere.md")).toBeInTheDocument()
    await expect(within(links()).getAllByRole("listitem")).toHaveLength(1)
  }
)

Editing.test(
  "after Retry saves the title, a later Save of the brief leaves a rename made elsewhere",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({ intercept: loseReplies(["UpdateWorkstream"]) })
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.type(titleBox(canvas), " revised")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("button", { name: "Retry" })
    await userEvent.type(canvas.getByRole("textbox", { name: "Brief" }), " More.")
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await canvas.findByText(/The earlier version was saved/)
    renameElsewhere(loaded, { title: "Renamed elsewhere" })
    await canvas.findByRole("heading", { name: "Renamed elsewhere", level: 1 })
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText(/Agents write through the Agent Manager's MCP server\. More\./)
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent("Renamed elsewhere")
  }
)

Editing.test(
  "Retry keeps a link added since with only its label, and says it waits for Save",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({ intercept: loseReplies(["UpdateWorkstream"]) })
    }
  },
  async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Link 1: label" }), " revised")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("button", { name: "Retry" })
    await userEvent.click(canvas.getByRole("button", { name: "Add link" }))
    const label = canvas.getByRole("textbox", { name: "Link 3: label" })
    await userEvent.type(label, "Review notes")
    await canvas.findByText(/Retry sends the version you saved/)
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await canvas.findByText(/The earlier version was saved/)
    await expect(canvas.getByRole("form", { name: "Edit workstream" })).toBeInTheDocument()
    await expect(canvas.getByRole("textbox", { name: "Link 3: label" })).toHaveValue("Review notes")
  }
)

export const StageChoices = meta.story({
  ...appStory,
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const stage = stageControl(canvas)
    await waitFor(() => expect(stage).toBeEnabled())
    await userEvent.click(stage)
    await within(stage.ownerDocument.body).findByRole("listbox", { name: "Stage" })
  }
})

type Coordinator = typeof CoordinatorClient.Service
const stageWrite = fn<(input: Parameters<Coordinator["UpdateWorkstream"]>[0]) => void>()
const trackStageWrites = (rpc: Coordinator): Pick<Coordinator, "UpdateWorkstream"> => ({
  UpdateWorkstream: (input, options) => {
    stageWrite(input)
    return rpc.UpdateWorkstream(input, options)
  }
})

export const StageChanged = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: trackStageWrites }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await chooseStage(canvas, userEvent, "Done")
    await canvas.findByRole("button", { name: "Done (3)" })
    await waitFor(() => expect(canvas.queryByText("Saving stage…")).toBeNull())
  }
})

StageChanged.test(
  "sends only the stage and moves the workstream to the folded Done list",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(stageWrite).toHaveBeenCalledExactlyOnceWith({
      workstreamId: coreWorkstream.id,
      stage: "done",
      idempotencyKey: expect.any(String)
    })
    await expect(stageControl(canvas)).toHaveTextContent("Done")
    await expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull()
    const sidebar = within(canvas.getByRole("complementary", { name: "Projects and sessions" }))
    await expect(sidebar.queryByRole("link", { name: coreWorkstream.title })).toBeNull()
    await userEvent.click(sidebar.getByRole("button", { name: "Done (3)" }))
    await expect(sidebar.getByRole("link", { name: coreWorkstream.title })).toBeVisible()
  }
)

Loaded.test(
  "stage folds are remembered across navigation",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Active (2)" }))
    await userEvent.click(canvas.getByRole("button", { name: "Backlog (2)" }))
    await userEvent.click(canvas.getByRole("button", { name: "Done (2)" }))
    await userEvent.click(canvas.getByRole("link", { name: "Agent Manager core" }))
    await canvas.findByRole("heading", { name: "Agent Manager core", level: 1 })
    for (const label of ["Active (2)", "Backlog (2)"]) {
      await expect(canvas.getByRole("button", { name: label })).toHaveAttribute(
        "aria-expanded",
        "false"
      )
    }
    await expect(canvas.getByRole("button", { name: "Done (2)" })).toHaveAttribute(
      "aria-expanded",
      "true"
    )
  }
)

export const StagePending = meta.story({
  ...appStory,
  parameters: { app: at({ handlers: { UpdateWorkstream: () => Effect.never } }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await chooseStage(canvas, userEvent, "Backlog")
    await canvas.findByText("Saving stage…")
  }
})

StagePending.test(
  "shows the pending choice after leaving and reopening the workstream",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("link", { name: "Inbox and checker" }))
    await canvas.findByRole("heading", { name: "Inbox and checker", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: coreWorkstream.title }))
    await heading(canvas)
    await expect(stageControl(canvas)).toHaveTextContent("Backlog")
    await expect(canvas.getByText("Saving stage…")).toBeVisible()
  }
)

const firstStageWrite = held<[], void>()
const firstStageReply = held<[], void>()
const secondStageWrite = held<[], void>()
const waitForRelease = (release: () => Promise<void>) =>
  Effect.tryPromise({
    try: release,
    catch: () => new StoreError({ message: "The test hold failed" })
  }).pipe(Effect.orDie)

Loaded.test(
  "an earlier stage arriving in the feed and replying late leaves the newer choice in place",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        intercept: (rpc) => ({
          UpdateWorkstream: (input, options) =>
            Effect.gen(function* () {
              const first = input.stage === "backlog"
              yield* waitForRelease(first ? firstStageWrite.fn : secondStageWrite.fn)
              const answer = yield* rpc.UpdateWorkstream(input, options)
              if (first) yield* waitForRelease(firstStageReply.fn)
              return answer
            })
        })
      })
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    const coordinator = loadedApp(loaded).client.coordinator!
    await chooseStage(canvas, userEvent, "Backlog")
    await chooseStage(canvas, userEvent, "Done")
    await waitFor(() => expect(firstStageWrite.fn).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(secondStageWrite.fn).toHaveBeenCalledTimes(1))
    firstStageWrite.resolve()
    await waitFor(() => expect(firstStageReply.fn).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(coordinator.workstreams.get(coreWorkstream.id)?.stage).toBe("backlog")
    )
    await expect(stageControl(canvas)).toHaveTextContent("Done")
    await expect(canvas.getByText("Saving stage…")).toBeVisible()
    firstStageReply.resolve()
    secondStageWrite.resolve()
    await waitFor(() => expect(canvas.queryByText("Saving stage…")).toBeNull())
    await expect(coordinator.workstreams.get(coreWorkstream.id)?.stage).toBe("done")
    await expect(stageControl(canvas)).toHaveTextContent("Done")
  }
)

export const StageRefused = meta.story({
  ...appStory,
  parameters: {
    app: at({
      handlers: { UpdateWorkstream: () => Effect.fail(new StoreError({ message: "disk full" })) }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await chooseStage(canvas, userEvent, "Backlog")
    await canvas.findByRole("alert")
  }
})

StageRefused.test("shows the recorded stage and the refusal", noSnapshot, async ({ canvas }) => {
  await expect(stageControl(canvas)).toHaveTextContent("Active")
  await expect(canvas.getByRole("alert")).toHaveTextContent("could not read or write its data")
  await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
})

export const StageReplyLost = meta.story({
  ...appStory,
  parameters: {
    app: at({
      intercept: (rpc) => trackStageWrites({ ...rpc, ...loseReplies(["UpdateWorkstream"])(rpc) })
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await chooseStage(canvas, userEvent, "Backlog")
    await canvas.findByRole("button", { name: "Retry" })
  }
})

StageReplyLost.test(
  "Retry waits for the connection and uses the original input and key",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const { coordinator } = loadedApp(loaded)
    const retry = canvas.getByRole("button", { name: "Retry" })
    await expect(canvas.getByRole("alert")).toHaveTextContent("No reply came")
    coordinator.setConnection({ status: "retrying" })
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"))
    coordinator.setConnection({ status: "live" })
    await waitFor(() => expect(retry).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(retry)
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    await expect(stageWrite).toHaveBeenCalledTimes(2)
    await expect(stageWrite.mock.calls[1]).toEqual(stageWrite.mock.calls[0])
    await expect(stageControl(canvas)).toHaveTextContent("Backlog")
  }
)

export const StageUnconfirmedWhileFeedsCatchUp = meta.story({
  ...appStory,
  parameters: {
    app: at({
      dropFeedsOn: ["UpdateWorkstream"],
      intercept: (rpc) => ({
        ReadChanges: (input, options) =>
          input.afterCursor === undefined ? rpc.ReadChanges(input, options) : Effect.never
      }),
      handlers: {
        UpdateWorkstream: () =>
          Effect.succeed({ workstream: { ...coreWorkstream, stage: "backlog" }, cursor: 99 })
      }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await chooseStage(canvas, userEvent, "Backlog")
    await canvas.findByText("Stage saved. The Workstream Coordinator's feed has not shown it yet.")
  }
})

StageUnconfirmedWhileFeedsCatchUp.test(
  "keeps the choice visible and blocks changes while the feeds catch up",
  noSnapshot,
  async ({ canvas }) => {
    await expect(stageControl(canvas)).toHaveTextContent("Backlog")
    await expect(stageControl(canvas)).toBeDisabled()
    await expect(stageControl(canvas)).toHaveAttribute(
      "title",
      "Waiting for the Workstream Coordinator's record to catch up."
    )
    await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
  }
)

const everyKind = {
  ...coreWorkstream,
  links: [
    makeLink({ target: "https://github.com/kunkodo/kunkodo/pull/5", label: "The pull request" }),
    makeLink({ target: "https://gitea.example.test/team/app/issues/12" }),
    makeLink({ target: "https://github.com/kunkodo/kunkodo/commit/a314c78d0e2f" }),
    makeLink({ target: "https://example.test/design", label: "Design notes" }),
    makeLink({ target: "packages/protocol/src/Workstream.ts" }),
    makeLink({ target: workstreams[4]!.id, kind: "workstream" }),
    makeLink({ target: entryId(8), kind: "entry", label: "The feed decision" }),
    makeLink({ target: entryId(3), kind: "entry" }),
    // Not in this Coordinator's record: named by the end of its id.
    makeLink({ target: workstreamId(99), kind: "workstream" }),
    // Written before links had a kind: a web page, as it was then.
    { kind: "url", target: "https://github.com/kunkodo/kunkodo/issues/4" },
    // A kind from a later version: its label and target.
    { kind: "dataset", target: "s3://benchmarks/runs/42", label: "Benchmark run" }
  ]
}

/**
 * A link of every kind, each with its icon: forge items by repository and
 * number or short sha, a workstream and entries by their titles, one not
 * known yet, an old link and a later version's kind by their targets.
 */
export const LinksOfEveryKind = meta.story({
  ...appStory,
  parameters: { app: at({ workstreams: [everyKind, ...workstreams.slice(1)] }) },
  async play({ canvas }) {
    await heading(canvas)
    const links = canvas.getByRole("list", { name: "Links" })
    await within(links).findByRole("link", { name: "The feed decision" })
  }
})

LinksOfEveryKind.test(
  "names each kind for a screen reader, and goes to a linked workstream and entry",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const links = canvas.getByRole("list", { name: "Links" })
    const items = within(links).getAllByRole("listitem")
    await expect(items.map((item) => item.textContent)).toEqual([
      "Pull request: The pull requestkunkodo/kunkodo#5",
      "Issue: team/app#12",
      "Commit: kunkodo/kunkodo@a314c78",
      "Web page: Design noteshttps://example.test/design",
      "Path: packages/protocol/src/Workstream.ts",
      "Workstream: Agent Manager core",
      "Entry: The feed decisionFollow the Coordinator's change feed",
      "Entry: Keep millisecond timestamps",
      `Workstream: Workstream …${workstreamId(99).slice(-8)}`,
      "Web page: https://github.com/kunkodo/kunkodo/issues/4",
      "dataset: Benchmark runs3://benchmarks/runs/42"
    ])
    await expect(within(links).getByRole("link", { name: "The feed decision" })).toHaveAttribute(
      "href",
      `/workstreams/${coreWorkstream.id}#entry-${entryId(8)}`
    )
    await userEvent.click(within(links).getByRole("button", { name: "The pull request" }))
    const dialog = await within(canvasElement.ownerDocument.body).findByRole("dialog", {
      name: "Open external link?"
    })
    await expect(dialog).toHaveTextContent("https://github.com/kunkodo/kunkodo/pull/5")
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    await userEvent.click(within(links).getByRole("link", { name: "Agent Manager core" }))
    await canvas.findByRole("heading", { name: "Agent Manager core", level: 1 })
  }
)

// Kinds of a later version, named as an object's own properties are, and as
// the editor's choice to detect a kind is.
const laterKinds = {
  ...coreWorkstream,
  links: [
    { kind: "constructor", target: "s3://runs/1", label: "Run one" },
    { kind: "toString", target: "s3://runs/2" },
    { kind: "__proto__", target: "s3://runs/3" },
    { kind: "detect", target: "s3://runs/4" }
  ]
}

Loaded.test(
  "shows a kind it does not know by its name, with the plain link icon, whatever the name",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({ workstreams: [laterKinds, ...workstreams.slice(1)] })
    }
  },
  async ({ canvas }) => {
    const links = await canvas.findByRole("list", { name: "Links" })
    const items = within(links).getAllByRole("listitem")
    await expect(items.map((item) => item.textContent)).toEqual([
      "constructor: Run ones3://runs/1",
      "toString: s3://runs/2",
      "__proto__: s3://runs/3",
      "detect: s3://runs/4"
    ])
    for (const item of items) {
      await expect(item.querySelector("svg")).toHaveClass("lucide-link")
    }
  }
)

Editing.test(
  "keeps a later version's kind named detect, which is not detecting a kind",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({ workstreams: [laterKinds, ...workstreams.slice(1)] })
    }
  },
  async ({ canvas, userEvent }) => {
    const kind = canvas.getByRole("combobox", { name: "Link 4: kind" })
    await expect(kind).toHaveTextContent("detect")
    await expect(kind).not.toHaveTextContent("Detect")
    await userEvent.type(canvas.getByRole("textbox", { name: "Link 4: label" }), "Run four")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    const links = await canvas.findByRole("list", { name: "Links" })
    await waitFor(() =>
      expect(within(links).getAllByRole("listitem")[3]).toHaveTextContent(
        "detect: Run fours3://runs/4"
      )
    )
    await expect(within(links).getAllByRole("listitem")[0]).toHaveTextContent(
      "constructor: Run ones3://runs/1"
    )
  }
)

/** Whether any of `element` is inside the window, as the engineer sees it. */
const onScreen = (element: Element) => {
  const box = element.getBoundingClientRect()
  const height = element.ownerDocument.defaultView?.innerHeight ?? 0
  return box.height > 0 && box.bottom > 0 && box.top < height
}

LinksOfEveryKind.test(
  "goes to an entry in another workstream: the entry has the keyboard, in view",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      // The log is Desktop packaging's here, so the entry is on another page,
      // far enough down its log to need scrolling to.
      app: at({
        workstreams: [everyKind, ...workstreams.slice(1)],
        entries: coreEntries.map((entry) => ({ ...entry, workstreamId: workstreams[1]!.id }))
      })
    }
  },
  async ({ canvas, canvasElement, userEvent }) => {
    const links = canvas.getByRole("list", { name: "Links" })
    await userEvent.click(within(links).getByRole("link", { name: "The feed decision" }))
    await canvas.findByRole("heading", { name: "Desktop packaging", level: 1 })
    const target = canvasElement.ownerDocument.getElementById(`entry-${entryId(8)}`)!
    await waitFor(() => expect(target).toHaveFocus())
    await expect(onScreen(target)).toBe(true)
    // And it stays so once the page has settled.
    await new Promise((settle) => requestAnimationFrame(() => requestAnimationFrame(settle)))
    await expect(target).toHaveFocus()
    await expect(onScreen(target)).toBe(true)
  }
)

/** A workstream just created: no sessions, nothing in the log. */
export const Empty = meta.story({
  ...appStory,
  parameters: { app: at({ entries: [], attachments: [] }, `/workstreams/${workstreams[2]!.id}`) },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Inbox and checker", level: 1 }, { timeout: 5000 })
    await canvas.findByText("Nothing in the log yet.")
  }
})

/**
 * The Coordinator gone after the page loaded, its feeds with it: shown from
 * what was last read, said to be so, and nothing to change.
 */
export const CoordinatorUnavailable = meta.story({
  ...appStory,
  async play({ canvas, loaded }) {
    await heading(canvas)
    await canvas.findByRole("list", { name: "Log" })
    await canvas.findByRole("list", { name: "Projects" })
    loadedApp(loaded).coordinator.loseConnection()
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "Edit" })).toHaveAttribute("aria-disabled", "true")
    )
  }
})

CoordinatorUnavailable.test(
  "says so, and blocks every change",
  noSnapshot,
  async ({ canvas, canvasElement }) => {
    await expect(canvas.getAllByText(/Workstream Coordinator is unavailable/)[0]).toBeVisible()
    await expect(stageControl(canvas)).toBeDisabled()
    await expect(
      decision(canvasElement, 2).getByRole("button", { name: "Review…" })
    ).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByRole("button", { name: "Add note" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    // The projects its sessions were last read in, said to be that.
    const touched = within(canvas.getByRole("list", { name: "Projects" }))
    await expect(touched.getByText("kunkodo")).toBeInTheDocument()
    await expect(canvas.getByText(projectsAsLastRead)).toBeVisible()
    await expect(canvas.queryByText(projectsWaitingForCoordinator)).toBeNull()
  }
)

/** The Coordinator unreachable and nothing read yet: loading, and why. */
export const NotLoadedWhileUnavailable = meta.story({
  ...appStory,
  parameters: { app: at({ connection: { status: "retrying" } }) },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Loading the workstream…" }, { timeout: 5000 })
  }
})

/** No workstream by this id. */
export const NoSuchWorkstream = meta.story({
  ...appStory,
  parameters: { app: at({}, `/workstreams/${sessionId(99)}`) },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "No such workstream" }, { timeout: 5000 })
  }
})

Disputing.test(
  "Cancel returns the keyboard to Review…, and keeps the comment",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Cancel" }))
    const button = decision(canvasElement, 2).getByRole("button", { name: "Review…" })
    await waitFor(() => expect(button).toHaveFocus())
    await userEvent.click(button)
    await expect(canvas.getByRole("textbox", { name: "Comment (optional)" })).toHaveValue(
      "Status belongs in a column."
    )
  }
)

Editing.test(
  "keeps a stage the Coordinator changed while the title was being edited",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    // Another client moves it to Done while the editor is open.
    loadedApp(loaded).coordinator.append({
      type: "workstream",
      workstream: { ...coreWorkstream, stage: "done", updatedAt: now + 1 }
    })
    await canvas.findByRole("button", { name: "Done (3)" })
    const title = canvas.getByRole("textbox", { name: "Title" })
    await userEvent.clear(title)
    await userEvent.type(title, "Coordinator core")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByRole("heading", { name: "Coordinator core", level: 1 })
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await expect(stageControl(canvas)).toHaveTextContent("Done")
  }
)

Editing.test(
  "Save waits while the Coordinator is unavailable, and keeps what was typed",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const title = canvas.getByRole("textbox", { name: "Title" })
    await userEvent.type(title, " (draft)")
    loadedApp(loaded).coordinator.setConnection({ status: "retrying" })
    const save = canvas.getByRole("button", { name: "Save" })
    await waitFor(() => expect(save).toHaveAttribute("aria-disabled", "true"))
    await expect(title).toHaveValue(`${coreWorkstream.title} (draft)`)
  }
)

EditReplyLost.test(
  "Retry waits while the Coordinator is unavailable",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const { coordinator } = loadedApp(loaded)
    coordinator.setConnection({ status: "retrying" })
    const retry = canvas.getByRole("button", { name: "Retry" })
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"))
    coordinator.setConnection({ status: "live" })
    await waitFor(() => expect(retry).not.toHaveAttribute("aria-disabled", "true"))
  }
)

const typeNote = async (
  canvas: Pick<ReturnType<typeof within>, "getByRole">,
  userEvent: {
    type: (element: Element, text: string) => Promise<void>
    click: (element: Element) => Promise<void>
  }
) => {
  await userEvent.type(canvas.getByRole("textbox", { name: "Note" }), "Paging can wait.")
  await userEvent.click(canvas.getByRole("button", { name: "Add note" }))
}

/** A note sent, and its reply lost: it may be in the log, so Retry is offered. */
export const NoteReplyLost = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: loseReplies(["WriteEntry"]) }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await canvas.findByRole("list", { name: "Log" })
    await typeNote(canvas, userEvent)
    await canvas.findByRole("button", { name: "Retry" })
  }
})

NoteReplyLost.test(
  "Retry writes the note once and empties the box",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    const box = canvas.getByRole("textbox", { name: "Note" })
    await waitFor(() => expect(box).toHaveValue(""))
    await expect(canvas.queryByRole("alert")).toBeNull()
    await expect(canvas.getAllByText("Paging can wait.")).toHaveLength(1)
  }
)

NoteReplyLost.test(
  "a note changed before Retry stays in the box",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const box = canvas.getByRole("textbox", { name: "Note" })
    await userEvent.type(box, " Not now.")
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    await expect(box).toHaveValue("Paging can wait. Not now.")
    await expect(canvas.getAllByText("Paging can wait.")).toHaveLength(1)
  }
)

/** A workstream whose title is 200 characters with no space: it wraps. */
export const LongTitle = meta.story({
  ...appStory,
  parameters: {
    app: at(
      { workstreams: [...workstreams, workstream(9, { title: "W".repeat(200) })] },
      `/workstreams/${workstream(9).id}`
    )
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "W".repeat(200), level: 1 }, { timeout: 5000 })
  }
})

LongTitle.test("wraps within the page's column", noSnapshot, async ({ canvas }) => {
  const title = canvas.getByRole("heading", { name: "W".repeat(200), level: 1 })
  await expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth)
})

// The record as another client wrote it: a title with spaces around it, a
// link with an empty label. Untouched, they must not be sent back.
const untidy = {
  ...coreWorkstream,
  title: `  ${coreWorkstream.title} `,
  links: [{ kind: "path", target: "docs/a.md", label: "" }]
}

Editing.test(
  "sends only the field edited, so a change made elsewhere to the others stays",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({ workstreams: [untidy, ...workstreams.slice(1)] })
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    loadedApp(loaded).coordinator.append({
      type: "workstream",
      workstream: {
        ...untidy,
        title: "Renamed elsewhere",
        links: [{ kind: "path", target: "docs/b.md" }],
        updatedAt: now + 1
      }
    })
    await canvas.findByRole("heading", { name: "Renamed elsewhere", level: 1 })
    await userEvent.type(canvas.getByRole("textbox", { name: "Brief" }), " More.")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText(/Agents write through the Agent Manager's MCP server\. More\./)
    await waitFor(() => expect(canvas.queryByText("Saving…")).toBeNull())
    await expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent("Renamed elsewhere")
    await expect(canvas.getByText("docs/b.md")).toBeInTheDocument()
  }
)

/** An edit answered while the feed dropped: kept until the feed shows it. */
export const EditUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: at({
      dropFeedsOn: ["UpdateWorkstream"],
      // Answered, and never in the log the feed reads.
      handlers: {
        UpdateWorkstream: () =>
          Effect.succeed({
            workstream: { ...coreWorkstream, title: `${coreWorkstream.title} (revised)` },
            cursor: 99
          })
      }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "Edit" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title" }), " (revised)")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText(
      "Saved. The Workstream Coordinator's feed has not shown it yet.",
      {},
      {
        timeout: 5000
      }
    )
  }
})

/** A review answered while the feed dropped: kept until the log shows it. */
export const ReviewUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: at({
      dropFeedsOn: ["WriteEntry"],
      handlers: {
        WriteEntry: ({ entry }) =>
          Effect.succeed({
            entry: {
              id: entryId(98),
              workstreamId: coreWorkstream.id,
              author: { type: "person", name: "Engineer" },
              createdAt: now,
              body: entry
            },
            cursor: 99
          })
      }
    })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Approve")
    await canvas.findByText(
      "Review sent. The Workstream Coordinator's feed has not shown it yet.",
      {},
      { timeout: 5000 }
    )
  }
})

Loaded.test(
  "lists the projects its sessions are in, closed ones too, as the session list brings them",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const touched = within(await canvas.findByRole("list", { name: "Projects" }))
    await expect(touched.getByText("kunkodo")).toBeInTheDocument()
    await expect(touched.getByText("1 session")).toBeInTheDocument()
    await expect(touched.getByRole("link", { name: "New session in kunkodo" })).toHaveAttribute(
      "href",
      `/projects/${projects[0]!.id}/new`
    )
    // The other session is not in the Agent Manager's list: said, not dropped.
    await expect(touched.getByText(/1 session whose project is not known/)).toBeInTheDocument()
    // It turns up, closed: its project still counts.
    loadedApp(loaded).putSession(session(9, { title: "Spike the feed", closedAt: now }))
    await waitFor(() => expect(touched.getByText("2 sessions")).toBeInTheDocument())
    await expect(touched.queryByText(/whose project is not known/)).toBeNull()
  }
)

Loaded.test(
  "the sidebar narrows the workstreams to a project its sessions are in",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const sidebar = within(canvas.getByRole("complementary", { name: "Projects and sessions" }))
    await userEvent.click(sidebar.getByRole("combobox", { name: "Workstreams in project" }))
    await userEvent.click(await findOption(canvasElement, "kunkodo"))
    await expect(sidebar.getByRole("link", { name: coreWorkstream.title })).toBeVisible()
    await expect(sidebar.queryByRole("link", { name: "Desktop packaging" })).toBeNull()
  }
)

Loaded.test(
  "the sidebar's filter can still be cleared once its project leaves the list",
  noSnapshot,
  async ({ canvas, canvasElement, loaded, userEvent }) => {
    const sidebar = within(canvas.getByRole("complementary", { name: "Projects and sessions" }))
    await userEvent.click(sidebar.getByRole("combobox", { name: "Workstreams in project" }))
    await userEvent.click(await findOption(canvasElement, "kunkodo"))
    await expect(sidebar.queryByRole("link", { name: "Desktop packaging" })).toBeNull()
    // The project is removed, and the one session that kept it on offer leaves.
    const app = loadedApp(loaded)
    app.putProject({ ...projects[0]!, removedAt: now })
    app.coordinator.append({
      type: "session_detached",
      sessionId: sessionId(1),
      workstreamId: coreWorkstream.id
    })
    // Named as it was chosen, and still offered, so that All projects stays in reach.
    await sidebar.findByText("No workstreams in kunkodo")
    await userEvent.click(sidebar.getByRole("combobox", { name: "Workstreams in project" }))
    await userEvent.click(await findOption(canvasElement, "All projects"))
    await expect(sidebar.getByRole("link", { name: "Desktop packaging" })).toBeVisible()
  }
)

/** The Agent Manager's session list not caught up: the projects may be incomplete, and say so. */
export const ProjectsWhileSessionsLoad = meta.story({
  ...appStory,
  parameters: {
    app: { ...at(), client: () => ({ ...at().client(), list: "connecting" as const }) }
  },
  async play({ canvas }) {
    await heading(canvas)
    await canvas.findByText(projectsWaitingForAgentManager)
  }
})

const checkedApp = at({
  entries: checkedEntries,
  workstreams: workstreams.map((item) =>
    item.id === coreWorkstream.id
      ? { ...item, links: [...item.links, makeLink({ kind: "entry", target: entryId(13) })] }
      : item
  )
})

/** The log with a linked check, its results and what no decision declares. */
export const WithCheck = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...checkedApp,
      client: () => ({
        ...checkedApp.client(),
        sessions: [
          ...sessions,
          session(2, { title: "Spike retries", closedAt: now - 600_000 }),
          session(20, checkerSession)
        ]
      })
    }
  },
  async play({ canvas, canvasElement }) {
    await heading(canvas)
    await decision(canvasElement, 13).findByText("Unsupported")
    await canvas.findByRole("link", { name: "A check of turn 7" })
  }
})

WithCheck.test("links to a check by its checked turn", noSnapshot, async ({ canvas }) => {
  const link = canvas.getByRole("link", { name: "A check of turn 7" })
  await expect(link).toHaveAttribute(
    "href",
    `/workstreams/${coreWorkstream.id}#entry-${entryId(13)}`
  )
})

WithCheck.test(
  "each decision says why it needs review, and the check links to what it checked",
  noSnapshot,
  async ({ canvasElement, userEvent }) => {
    const check = decision(canvasElement, 13)
    await expect(check.getByRole("heading", { name: "Check" })).toBeVisible()
    await expect(check.getByText(/legacy_status/)).toBeVisible()
    await expect(check.getByText("No test or query uses the index.")).toBeVisible()
    const unsupported = decision(canvasElement, 10)
    await expect(unsupported.getByText("The checker could not corroborate it.")).toBeVisible()
    await expect(unsupported.getByText(/No test or query uses the index/)).toBeVisible()
    const superseding = decision(canvasElement, 11)
    await expect(superseding.getByText(/An agent superseded an approved decision/)).toBeVisible()
    // The agent's own flag.
    await expect(decision(canvasElement, 2).getByText("The agent asked for review.")).toBeVisible()
    await userEvent.click(unsupported.getByRole("button", { name: "See the check" }))
    await expect(canvasElement.ownerDocument.getElementById(`entry-${entryId(13)}`)).toHaveFocus()
  }
)

/** A decision of a session that is closed, being reviewed: no agent to tell, and it says so. */
export const ReviewOfClosedSession = meta.story({
  ...appStory,
  parameters: WithCheck.input.parameters,
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    const flagged = decision(canvasElement, 14)
    await userEvent.click(await flagged.findByRole("button", { name: "Review…" }))
    await flagged.findByText("Its session is closed, so its agent cannot be told.")
  }
})

/** The engineer's own decision, before anything is typed. */
export const NewDecision = meta.story({
  ...appStory,
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "New decision" }))
    await canvas.findByRole("form", { name: "Write a decision" })
  }
})

NewDecision.test(
  "writes the decision, approved as the engineer's, and the form closes",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Cache reads for a minute")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Reads repeat.")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Write a decision" })).toBeNull())
    const log = within(canvas.getByRole("list", { name: "Log" }))
    const written = log.getByText("Cache reads for a minute").closest("article")!
    await expect(within(written).getByText("Approved")).toBeVisible()
    await expect(within(written).getByText("Own call")).toBeVisible()
  }
)

NewDecision.test(
  "asks for the source's trust only when it is externally informed, and sends it then",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await expect(form.queryByRole("textbox", { name: "Source trust" })).toBeNull()
    await userEvent.click(form.getByRole("radio", { name: /Externally informed/ }))
    await userEvent.type(form.getByRole("textbox", { name: "Source trust" }), "Vendor docs")
    await userEvent.type(
      form.getByRole("textbox", { name: "Choice" }),
      "Use the vendor's retry policy"
    )
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "It is documented.")
    await userEvent.click(form.getByRole("button", { name: "Add link" }))
    await userEvent.type(
      form.getByRole("textbox", { name: "Link 1: address or path" }),
      "https://example.com/retries"
    )
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Write a decision" })).toBeNull())
    const entry = [...loadedApp(loaded).client.coordinator.entries.values()].find(
      (row) => row.body.type === "decision" && row.body.choice === "Use the vendor's retry policy"
    )
    await expect(entry?.body).toMatchObject({
      authority: "externally-informed",
      sourceTrust: "Vendor docs",
      links: [{ kind: "url", target: "https://example.com/retries" }]
    })
  }
)

NewDecision.test(
  "explains required source trust and accepts an explicit unverified source",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Follow the vendor")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "They recommend this.")
    await userEvent.click(form.getByRole("radio", { name: /Externally informed/ }))
    const trust = form.getByRole("textbox", { name: "Source trust" })
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(trust).toHaveAttribute("aria-invalid", "true"))
    await expect(trust).toHaveAttribute("aria-describedby", `${trust.id}-problems`)
    await expect(form.getAllByText(sourceTrustRequired)).toHaveLength(1)
    await expect(trust).toHaveAccessibleDescription(sourceTrustRequired)
    await expect(loadedApp(loaded).client.coordinator.decisionWrites.getSnapshot()).toHaveLength(0)
    await userEvent.type(trust, "Unverified")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Write a decision" })).toBeNull())
  }
)

/** Saved with fields missing or wrong: each says what to do, in words, and nothing was sent. */
export const DecisionProblems = meta.story({
  ...appStory,
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "New decision" }))
    const form = within(await canvas.findByRole("form", { name: "Write a decision" }))
    await userEvent.click(form.getByRole("button", { name: "Add link" }))
    await userEvent.type(
      form.getByRole("textbox", { name: "Link 1: address or path" }),
      "docs/a.md"
    )
    await userEvent.click(form.getByRole("combobox", { name: "Link 1: kind" }))
    await userEvent.click(await findOption(canvasElement, "Web page"))
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await form.findByText("Write the choice: what was decided.")
  }
})

DecisionProblems.test(
  "says what each field needs, marks it, sends nothing, and clears once corrected",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    const choice = form.getByRole("textbox", { name: "Choice" })
    await expect(choice).toHaveAttribute("aria-invalid", "true")
    await expect(choice).toHaveAccessibleDescription(/Write the choice: what was decided./)
    await expect(form.getByText("Write the rationale: why it was decided.")).toBeVisible()
    await expect(form.getByText(/Link 1: the address does not fit the kind chosen/)).toBeVisible()
    const app = loadedApp(loaded)
    await expect(app.client.coordinator.decisionWrites.getSnapshot()).toHaveLength(0)
    await userEvent.type(choice, "Link the docs")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "They explain it.")
    await userEvent.click(form.getByRole("button", { name: "Remove link 1" }))
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Write a decision" })).toBeNull())
  }
)

/** Supersede from a decision's menu: the form with that decision in it, and Tell the agent on. */
export const Superseding = meta.story({
  ...appStory,
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await userEvent.click(
      decision(canvasElement, 2).getByRole("button", { name: /^More for the decision/ })
    )
    await userEvent.click(
      await within(canvasElement.ownerDocument.body).findByRole("menuitem", {
        name: "Supersede…"
      })
    )
    await canvas.findByRole("form", { name: "Write a decision" })
  }
})

Superseding.test(
  "writes the supersede, the old decision is superseded and its agent is told",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await expect(
      within(form.getByRole("list", { name: "Decisions it supersedes" })).getByText(
        "Derive each decision's status from the log"
      )
    ).toBeVisible()
    await expect(form.getByRole("checkbox", { name: "Tell the agent" })).toBeChecked()
    await waitFor(() => expect(form.getByRole("textbox", { name: "Choice" })).toHaveFocus())
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Store the status")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Reads are hot.")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() =>
      expect(decision(canvasElement, 2).getByText("Superseded", { exact: true })).toBeVisible()
    )
    // Said on the decision superseded, not on the form, which has closed.
    await decision(canvasElement, 2).findByText("Your supersede: The agent was told.")
  }
)

/** A decision written while the engineer kept typing: written, and what they typed since stays. */
const heldDecision = holdReplies(["WriteEntry"])

export const DecisionChangedWhileWriting = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: heldDecision.intercept }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "New decision" }))
    const form = within(await canvas.findByRole("form", { name: "Write a decision" }))
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Cache reads")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Reads repeat.")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await form.findByRole("button", { name: "Writing…" })
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), " Often.")
    heldDecision.release()
    await form.findByText(/The decision you sent was written/)
  }
})

/** A decision whose request never reached the Coordinator: Retry sends it, once. */
export const DecisionReplyLost = meta.story({
  ...appStory,
  parameters: { app: at({ intercept: loseRequests(["WriteEntry"]) }) },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "New decision" }))
    const form = within(await canvas.findByRole("form", { name: "Write a decision" }))
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Cache reads")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Reads repeat.")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await form.findByRole("button", { name: "Retry" })
  }
})

DecisionReplyLost.test(
  "Save waits, and Retry writes the decision sent and closes the form",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await expect(form.getByRole("button", { name: "Write decision" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await userEvent.click(form.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Write a decision" })).toBeNull())
    const log = within(canvas.getByRole("list", { name: "Log" }))
    await expect(log.getAllByText("Cache reads")).toHaveLength(1)
  }
)

/** The Coordinator could not store the decision: said, with Retry and Dismiss, and the form kept. */
export const DecisionRefused = meta.story({
  ...appStory,
  parameters: {
    app: at({
      handlers: { WriteEntry: () => Effect.fail(new StoreError({ message: "disk full" })) }
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    await userEvent.click(canvas.getByRole("button", { name: "New decision" }))
    const form = within(await canvas.findByRole("form", { name: "Write a decision" }))
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Cache reads")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Reads repeat.")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await form.findByRole("alert")
  }
})

const undelivered = { type: "undelivered", reason: "session_closed", at: 0 } as const

/** A dispute confirmed and its agent not told: the decision says so, with a dismissal of its own. */
export const AgentNotTold = meta.story({
  ...appStory,
  parameters: {
    app: at({ eventDelivery: undelivered })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute", "Needs a test.")
    await decision(canvasElement, 2).findByText(
      "Your dispute: The agent could not be told. Its session closed."
    )
  }
})

AgentNotTold.test(
  "the event stays on its decision once superseded, and after another decision, until dismissed",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const disputed = decision(canvasElement, 2)
    await userEvent.click(disputed.getByRole("button", { name: /^More for the decision/ }))
    await userEvent.click(
      await within(canvasElement.ownerDocument.body).findByRole("menuitem", {
        name: "Supersede…"
      })
    )
    const form = within(await canvas.findByRole("form", { name: "Write a decision" }))
    await userEvent.click(form.getByRole("checkbox", { name: "Tell the agent" }))
    await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Store the status")
    await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Reads are hot.")
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(disputed.getByText("Superseded", { exact: true })).toBeVisible())
    // No review of it any more, and its agent still not told, with a way to.
    await expect(disputed.queryByRole("button", { name: "Review…" })).toBeNull()
    await expect(
      disputed.getByText("Your dispute: The agent could not be told. Its session closed.")
    ).toBeVisible()
    await userEvent.click(disputed.getByRole("button", { name: /^Dismiss the event for/ }))
    await disputed.findByText("Your dispute: Delivery dismissed.")
  }
)

AgentNotTold.test(
  "dismissal waits while the event projection is catching up",
  noSnapshot,
  async ({ canvasElement, loaded }) => {
    const app = loadedApp(loaded)
    const { coordinator } = app.client
    const release = app.coordinator.holdProjection("events")
    const record = [...coordinator.events.base.values()][0]!
    const { cursor: _cursor, ...replayed } = record
    app.coordinator.append({ type: "event", record: replayed })
    const reload = coordinator.events.reload()
    try {
      await waitFor(() => expect(coordinator.eventState.getSnapshot().status).toBe("connecting"))
      const dismiss = decision(canvasElement, 2).getByRole("button", {
        name: /^Dismiss the event for/
      })
      await expect(dismiss).toHaveAttribute("aria-disabled", "true")
      await expect(dismiss).toHaveAttribute(
        "title",
        "Waiting for the Workstream Coordinator's events to catch up."
      )
      release()
      await reload
      await waitFor(() => expect(dismiss).toHaveAttribute("aria-disabled", "false"))
    } finally {
      release()
      await reload
    }
  }
)

/** A dispute confirmed and its agent being told: its delivery is pending. */
export const AgentBeingTold = meta.story({
  ...appStory,
  parameters: {
    app: at({ eventDelivery: { type: "pending" } })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute", "Needs a test.")
    await decision(canvasElement, 2).findByText("Your dispute: Telling the agent…")
  }
})

export const DeliveryDismissed = meta.story({
  ...appStory,
  parameters: { app: at({ eventDelivery: undelivered }) },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute")
    const disputed = decision(canvasElement, 2)
    await userEvent.click(await disputed.findByRole("button", { name: /^Dismiss the event for/ }))
    await disputed.findByText("Your dispute: Delivery dismissed.")
  }
})

export const DeliveryDismissing = meta.story({
  ...appStory,
  parameters: {
    app: at({ eventDelivery: undelivered, handlers: { DismissEvent: () => Effect.never } })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute")
    const disputed = decision(canvasElement, 2)
    await userEvent.click(await disputed.findByRole("button", { name: /^Dismiss the event for/ }))
    await disputed.findByRole("button", { name: "Dismissing…" })
  }
})

export const DismissalReplyLost = meta.story({
  ...appStory,
  parameters: {
    app: at({ eventDelivery: undelivered, intercept: loseRequests(["DismissEvent"]) })
  },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute")
    const disputed = decision(canvasElement, 2)
    await userEvent.click(await disputed.findByRole("button", { name: /^Dismiss the event for/ }))
    await disputed.findByRole("button", { name: /^Retry dismissal of the event for/ })
  }
})

DismissalReplyLost.test(
  "retry confirms the dismissal through the Coordinator feed",
  noSnapshot,
  async ({ canvasElement, userEvent }) => {
    const disputed = decision(canvasElement, 2)
    await userEvent.click(
      disputed.getByRole("button", { name: /^Retry dismissal of the event for/ })
    )
    await disputed.findByText("Your dispute: Delivery dismissed.")
  }
)

/** A dispute confirmed and its agent told: the Agent Manager delivered it. */
export const AgentTold = meta.story({
  ...appStory,
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute", "Needs a test.")
    await decision(canvasElement, 2).findByText("Your dispute: The agent was told.")
  }
})

// A session's decision written last: the Coordinator wrote no subscription
// with it, so nothing in the log after it says whether one is coming.
const lastDecision: Entry = {
  id: entryId(40),
  workstreamId: coreWorkstream.id,
  author: { type: "agent", name: "Codex" },
  session: { id: sessionId(1), turn: 9 },
  createdAt: now - 60_000,
  body: {
    type: "decision",
    choice: "Batch the change feed's writes",
    optionsRejected: "",
    rationale: "Fewer round trips.",
    authority: "own-call",
    needsReview: true,
    supersedes: [],
    links: []
  }
}

// No attachment either: the fake Coordinator appends those after the entries.
const atTip = (coordinator: FakeCoordinatorOptions = {}) =>
  at({
    entries: [...coreEntries, lastDecision],
    attachments: [],
    subscriptions: [],
    ...coordinator
  })

type ReadChanges = (input: {
  readonly afterCursor?: number
  readonly limit: number
}) => Effect.Effect<unknown, unknown>

/** How many reads of the log's head the latest render's Coordinator was asked. */
let headReadCount = 0

/** Reads of the log's head after a cursor that `answer` decides; the feeds' own reads as usual. */
const headReads =
  (answer: (read: ReadChanges) => ReadChanges) =>
  (rpc: Coordinator): Partial<Coordinator> => {
    const read: ReadChanges = (input) => rpc.ReadChanges(input)
    const answered = answer(read)
    headReadCount = 0
    const head: ReadChanges = (input) => {
      headReadCount++
      return answered(input)
    }
    return {
      ReadChanges: ((input: Parameters<ReadChanges>[0]) =>
        input.afterCursor === undefined || input.afterCursor === 0
          ? read(input)
          : head(input)) as Coordinator["ReadChanges"]
    }
  }

/**
 * Reviewing a session's decision at the tip of the log while the read of the
 * log's head is under way: the form waits to know whether its agent can be
 * told, and says why.
 */
export const ReviewWaitingForSubscriptions = meta.story({
  ...appStory,
  parameters: { app: atTip({ intercept: headReads(() => () => Effect.never) }) },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    const fresh = decision(canvasElement, 40)
    await userEvent.click(await fresh.findByRole("button", { name: "Review…" }))
    await expect(fresh.getByRole("button", { name: "Dispute" })).toHaveAttribute(
      "title",
      "Waiting for the Workstream Coordinator's subscriptions to catch up."
    )
  }
})

/**
 * Reviewing a session's decision at the tip of the log, with no subscription:
 * once the log's head says none is coming, the form can be sent, with no
 * "Tell the agent".
 */
export const ReviewWithoutSubscription = meta.story({
  ...appStory,
  parameters: { app: atTip() },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    const fresh = decision(canvasElement, 40)
    await userEvent.click(await fresh.findByRole("button", { name: "Review…" }))
    await waitFor(() =>
      expect(fresh.getByRole("button", { name: "Dispute" })).toHaveAttribute(
        "aria-disabled",
        "false"
      )
    )
  }
})

ReviewWithoutSubscription.test(
  "a session's decision last in the log with no subscription unblocks with no checkbox",
  noSnapshot,
  async ({ canvasElement, loaded, userEvent }) => {
    const fresh = decision(canvasElement, 40)
    await expect(fresh.queryByRole("checkbox", { name: "Tell the agent" })).toBeNull()
    await userEvent.click(fresh.getByRole("button", { name: "Dispute" }))
    await waitFor(() => expect(fresh.getByText("Disputed")).toBeInTheDocument())
    await expect([...loadedApp(loaded).client.coordinator.events.values()]).toHaveLength(0)
  }
)

/** A read of the log's head that fails `times` times, or always, then answers. */
const failingHead = (times = Infinity) =>
  headReads((read) => {
    let failed = 0
    return (input) =>
      Effect.suspend(() =>
        failed++ < times ? Effect.fail(new StoreError({ message: "offline" })) : read(input)
      )
  })

/**
 * Reviewing a session's decision at the tip of the log when the read of the
 * log's head failed: the form still waits, says it is asking again, and does.
 */
export const ReviewHeadReadFailed = meta.story({
  ...appStory,
  parameters: { app: atTip({ intercept: failingHead() }) },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    const fresh = decision(canvasElement, 40)
    await userEvent.click(await fresh.findByRole("button", { name: "Review…" }))
    await waitFor(() =>
      expect(fresh.getByRole("button", { name: "Dispute" })).toHaveAttribute(
        "title",
        subscriptionsUnchecked
      )
    )
  }
})

ReviewHeadReadFailed.test(
  "asks the log's head again until it answers, and then the form can be sent",
  {
    ...noSnapshot,
    parameters: { ...noSnapshot.parameters, app: atTip({ intercept: failingHead(1) }) }
  },
  async ({ canvasElement }) => {
    const fresh = decision(canvasElement, 40)
    await waitFor(
      () =>
        expect(fresh.getByRole("button", { name: "Dispute" })).toHaveAttribute(
          "aria-disabled",
          "false"
        ),
      { timeout: 5000 }
    )
    await expect(fresh.queryByRole("checkbox", { name: "Tell the agent" })).toBeNull()
  }
)

// A decision linking the items the Coordinator read, and one at a Gitea that
// waits for a token.
const linkedDecision: Entry = {
  ...lastDecision,
  id: entryId(41),
  session: { id: sessionId(1), turn: 10 },
  body: {
    ...(lastDecision.body as Extract<Entry["body"], { type: "decision" }>),
    choice: "Ship the subscriptions",
    links: [
      makeLink({ target: pullRequest.url }),
      makeLink({ target: giteaIssue.url, label: "The certificates issue" }),
      makeLink({ target: commit.url }),
      makeLink({ target: "https://github.com/kunkodo/kunkodo/issues/99" }),
      makeLink({ target: "https://git.other.test/ops/runbooks/pulls/3" })
    ]
  }
}

/**
 * Forge links with what the Coordinator read of them: a title, the state,
 * the checks; one read of nothing yet, shown as before; and one at a host
 * that waits for a token, which says where to add it.
 */
export const ForgeLinksRead = meta.story({
  ...appStory,
  parameters: {
    app: at({
      entries: [...coreEntries, linkedDecision],
      forgeItems: [pullRequestRead, giteaIssueRead, commitRead],
      hostsWithoutToken: [{ provider: "gitea", host: "git.other.test" }]
    })
  },
  async play({ canvas }) {
    await heading(canvas)
    const links = await canvas.findByRole("list", { name: /^Links of the decision Ship/ })
    await within(links).findByText("git.other.test", { exact: false })
    // The decision is last in the log, below the fold: brought into the snapshot.
    links.scrollIntoView({ block: "center" })
  }
})

ForgeLinksRead.test(
  "shows each item's title, state and checks, and the host that needs a token",
  noSnapshot,
  async ({ canvas }) => {
    const links = canvas.getByRole("list", { name: /^Links of the decision Ship/ })
    await expect(
      within(links)
        .getAllByRole("listitem")
        .map((item) => item.textContent)
    ).toEqual([
      "Pull request: Keep subscriptions in the Coordinatorkunkodo/kunkodo#12MergedChecks passed",
      "Issue: The certificates issueteam/infra#7Rotate the staging certificatesOpen",
      "Commit: Wait for subscriptions before telling the agentkunkodo/kunkodo@4a1a352Checks failed",
      "Issue: kunkodo/kunkodo#99",
      "Pull request: ops/runbooks#3git.other.test needs a token in Settings."
    ])
    await expect(within(links).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings"
    )
  }
)

ReviewWaitingForSubscriptions.test(
  "says why the review waits, on the page and not only in a tooltip",
  noSnapshot,
  async ({ canvasElement }) => {
    const fresh = decision(canvasElement, 40)
    const reason = fresh.getByText(
      "Waiting for the Workstream Coordinator's subscriptions to catch up."
    )
    await expect(reason).toBeVisible()
    await expect(reason).toHaveAttribute("role", "status")
  }
)

ReviewHeadReadFailed.test(
  "asks the log's head again at once when the Coordinator's connection comes back",
  noSnapshot,
  async ({ canvasElement, loaded }) => {
    const fresh = decision(canvasElement, 40)
    await expect(fresh.getByText(subscriptionsUnchecked)).toBeVisible()
    // The second try comes after a wait, and the third after a longer one.
    await waitFor(() => expect(headReadCount).toBe(2), { timeout: 5000 })
    const { coordinator } = loadedApp(loaded)
    coordinator.setConnection({ status: "retrying" })
    coordinator.setConnection({ status: "live" })
    await waitFor(() => expect(headReadCount).toBe(3), { timeout: 1000 })
  }
)

// Session 9 follows decision 2 too, set to by the engineer: both are told.
const twoFollowers = at({
  subscriptions: [
    {
      id: SubscriptionId.make("01a28005-0000-7000-8000-000000000051"),
      subscriber: { type: "session", sessionId: sessionId(1) },
      target: { type: "decision", decisionId: entryId(2), workstreamId: coreWorkstream.id },
      createdBy: { type: "agent", name: "Codex" },
      createdAt: now - 3_000_000
    },
    {
      id: SubscriptionId.make("01a28005-0000-7000-8000-000000000052"),
      subscriber: { type: "session", sessionId: sessionId(9) },
      target: { type: "decision", decisionId: entryId(2), workstreamId: coreWorkstream.id },
      createdBy: { type: "person", name: "Engineer" },
      createdAt: now - 2_000_000
    }
  ]
})

/**
 * Disputing a decision two sessions follow, its author's and one the engineer
 * set to follow it: "Tell the agent" says both are told.
 */
export const DisputeToEveryFollower = meta.story({
  ...appStory,
  parameters: { app: twoFollowers },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    const declared = decision(canvasElement, 2)
    await userEvent.click(declared.getByRole("button", { name: "Review…" }))
    const help = await declared.findByText(
      /^Each of the 2 sessions that follow the decision is told/
    )
    // Below the fold: brought into the snapshot.
    help.scrollIntoView({ block: "center" })
  }
})

DisputeToEveryFollower.test(
  "tells every session that follows the decision",
  noSnapshot,
  async ({ canvasElement, loaded, userEvent }) => {
    const declared = decision(canvasElement, 2)
    await userEvent.click(declared.getByRole("button", { name: "Dispute" }))
    await waitFor(() =>
      expect(declared.getAllByText("Your dispute: The agent was told.")).toHaveLength(2)
    )
    const told = [...loadedApp(loaded).client.coordinator.events.values()].map(
      ({ subscriber }) => subscriberSession(subscriber) ?? ""
    )
    await expect(told.toSorted()).toEqual([sessionId(1), sessionId(9)].toSorted())
  }
)

// Three sessions follow decision 2: its author's, told; and two the engineer
// set to follow it, closed before they could be told.
const threeFollowers = at({
  eventDelivery: (id) =>
    id === sessionId(1) ? { type: "delivered", at: now } : { ...undelivered, at: now },
  subscriptions: [1, 9, 2].map((n) => ({
    id: SubscriptionId.make(`01a28005-0000-7000-8000-0000000000${60 + n}`),
    subscriber: { type: "session", sessionId: sessionId(n) },
    target: { type: "decision", decisionId: entryId(2), workstreamId: coreWorkstream.id },
    createdBy: { type: "person", name: "Engineer" },
    createdAt: now - 1_000_000 + n
  }))
})

/**
 * A dispute told to one session and not to two others: each delivery names
 * its session, by its title or, for one this machine does not know, its id.
 */
export const DeliveriesBySession = meta.story({
  ...appStory,
  parameters: { app: threeFollowers },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    await review(canvasElement, userEvent, 2, "Dispute", "Needs a test.")
    await waitFor(() =>
      expect(
        decision(canvasElement, 2).getAllByText(
          "Your dispute: The agent could not be told. Its session closed."
        )
      ).toHaveLength(2)
    )
  }
})

DeliveriesBySession.test(
  "dismisses the delivery of the session named, and keeps the keyboard in the decision's deliveries",
  noSnapshot,
  async ({ canvasElement, loaded, userEvent }) => {
    const disputed = decision(canvasElement, 2)
    const deliveries = within(disputed.getByRole("group", { name: "Deliveries to the agents" }))
    await expect(deliveries.getByRole("link", { name: "Build the store" })).toBeVisible()
    const nine = `Session ${sessionId(9).slice(-8)}`
    await userEvent.click(disputed.getByRole("button", { name: `Dismiss the event for ${nine}` }))
    await waitFor(() =>
      expect(disputed.getAllByRole("button", { name: /^Dismiss the event for/ })).toHaveLength(1)
    )
    const delivery = (n: number) =>
      [...loadedApp(loaded).client.coordinator.events.values()].find(
        ({ subscriber }) => subscriberSession(subscriber) === sessionId(n)
      )!.delivery.type
    await expect(delivery(9)).toBe("dismissed")
    await expect(delivery(2)).toBe("undelivered")
    await expect(delivery(1)).toBe("delivered")
    await waitFor(() =>
      expect(canvasElement.ownerDocument.activeElement).not.toBe(canvasElement.ownerDocument.body)
    )
  }
)

// Evidence, stale, outside actions and Jira links (evidence-pointers-jira
// 0002–0004, 0013): what the log shows of them.

const twoAgents = [
  session(1, { title: "Build the store", agent: "codex", state: "running" }),
  session(2, { title: "Retry the reads", agent: "claude" })
]

/** The core log with the evidence of turn 3 of session 1, which wrote decision 2. */
const withEvidence = [
  ...coreEntries,
  evidenceEntry(40, { turn: { id: sessionId(1), turn: 3 }, decisions: [entryId(2)] })
]

/**
 * A decision with the evidence of the turn that wrote it: what the turn did,
 * unfolded, and a way to the turn in its session on this machine.
 */
export const DecisionWithEvidence = meta.story({
  ...appStory,
  parameters: { app: at({ entries: withEvidence }) },
  async play({ canvas, canvasElement, userEvent }) {
    await heading(canvas)
    const entry = decision(canvasElement, 2)
    await userEvent.click(await entry.findByText(/^2 commits · 4 files/))
    const files = await entry.findByRole("list", { name: "Files changed" })
    files.scrollIntoView({ block: "center" })
  }
})

DecisionWithEvidence.test(
  "a decision with no evidence says nothing of it, and the evidence entry names its decisions",
  noSnapshot,
  async ({ canvas, canvasElement }) => {
    await expect(decision(canvasElement, 3).queryByText(/^What turn/)).toBeNull()
    await expect(
      decision(canvasElement, 2).getByRole("link", { name: "Open in session at turn 3" })
    ).toBeVisible()
    const evidence = decision(canvasElement, 40)
    await expect(evidence.getByRole("heading", { name: "Evidence" })).toBeVisible()
    await expect(
      evidence.getByRole("button", { name: "Derive each decision's status from the log" })
    ).toBeVisible()
    await expect(canvas.queryByText(/does not show/)).toBeNull()
  }
)

/**
 * An approved decision a later turn upended: stale, in review, with the turn
 * and session that upended it and the checker's words; the check that found
 * it; and whether the agents that follow it were told, apart from the
 * engineer's own disputes.
 */
export const StaleDecision = meta.story({
  ...appStory,
  parameters: {
    app: at({
      entries: [...coreEntries, staleCheck],
      events: [
        {
          id: eventId(30),
          subscriber: { type: "session", sessionId: sessionId(9) },
          subscriptionId: SubscriptionId.make("01a28005-0000-7000-8000-000000000030"),
          event: {
            type: "decision_stale",
            workstreamId: coreWorkstream.id,
            decisionId: entryId(3),
            author: { type: "agent", name: "Claude" },
            checkId: entryId(30),
            turn: { id: sessionId(1), turn: 8 },
            reason: "Turn 8 moved every timestamp to seconds."
          },
          createdAt: now - 100_000,
          delivery: { type: "undelivered", at: now - 90_000, reason: "session_closed" }
        }
      ]
    })
  },
  async play({ canvas, canvasElement }) {
    await heading(canvas)
    const entry = decision(canvasElement, 3)
    const reasons = await entry.findByRole("list", { name: "Why it needs review" })
    reasons.scrollIntoView({ block: "center" })
  }
})

StaleDecision.test(
  "says the stale status, the turn that upended it, and the verdict in the check",
  noSnapshot,
  async ({ canvasElement }) => {
    const entry = decision(canvasElement, 3)
    await expect(entry.getByText("Stale")).toBeVisible()
    await expect(entry.getByText("Needs review")).toBeVisible()
    const reasons = within(entry.getByRole("list", { name: "Why it needs review" }))
    await expect(reasons.getByText(/The checker found that turn 8 of/)).toBeVisible()
    await expect(reasons.getByRole("link", { name: "Build the store" })).toBeVisible()
    await expect(reasons.getByText(/moved every timestamp to seconds/)).toBeVisible()
    const check = decision(canvasElement, 30)
    const verdicts = within(check.getByRole("list", { name: "Verdicts on approved decisions" }))
    await expect(verdicts.getByText("Upended")).toBeVisible()
    await expect(check.queryByText("No decisions to check.")).toBeNull()
  }
)

StaleDecision.test(
  "says the checker's finding was not delivered, apart from the engineer's events, with Dismiss",
  noSnapshot,
  async ({ canvasElement, userEvent }) => {
    const entry = decision(canvasElement, 3)
    const told = within(
      entry.getByRole("group", { name: "The checker's finding, told to the agents" })
    )
    await expect(
      told.getByText(
        "The checker's finding that it is stale: The agent could not be told. Its session closed."
      )
    ).toBeVisible()
    await expect(entry.queryByRole("group", { name: "Deliveries to the agents" })).toBeNull()
    await userEvent.click(told.getByRole("button", { name: /^Dismiss the event for/ }))
    await told.findByText("The checker's finding that it is stale: Delivery dismissed.")
  }
)

/**
 * Outside actions the agents took, each an entry of its own: Codex opened a
 * pull request; Claude pushed a commit and commented on a Jira issue. Each
 * item by its title, state and checks, and the session and turn.
 */
export const OutsideActions = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...at({
        entries: [...coreEntries, ...pointerEntries],
        forgeItems: [pullRequestRead, commitRead, jiraIssueRead]
      }),
      client: () => ({
        projects,
        sessions: twoAgents,
        coordinator: {
          workstreams,
          entries: [...coreEntries, ...pointerEntries],
          attachments: coreAttachments,
          forgeItems: [pullRequestRead, commitRead, jiraIssueRead]
        }
      })
    } satisfies AppParameters
  },
  async play({ canvas, canvasElement }) {
    await heading(canvas)
    await decision(canvasElement, 50).findByText("Keep subscriptions in the Coordinator")
    // The first action's whole entry, its heading included, in the snapshot.
    canvasElement.ownerDocument
      .getElementById(`entry-${entryId(50)}`)!
      .scrollIntoView({ block: "center" })
  }
})

OutsideActions.test(
  "names each action, its agent, the item read, and its session and turn",
  noSnapshot,
  async ({ canvasElement }) => {
    const opened = decision(canvasElement, 50)
    await expect(opened.getByRole("heading", { name: "Pull request opened" })).toBeVisible()
    await expect(opened.getByText("Codex opened the pull request:")).toBeVisible()
    await expect(opened.getByText("Merged")).toBeVisible()
    await expect(opened.getByText(/In turn 5 of/)).toHaveTextContent(
      "In turn 5 of Build the store."
    )
    const pushed = decision(canvasElement, 51)
    await expect(pushed.getByText("Claude pushed the commit:")).toBeVisible()
    await expect(pushed.getByText("Checks failed")).toBeVisible()
    const commented = decision(canvasElement, 52)
    await expect(commented.getByRole("heading", { name: "Commented" })).toBeVisible()
    await expect(commented.getByText("Claude commented on the issue:")).toBeVisible()
    await expect(commented.getByText("Rotate the webhook signing secret")).toBeVisible()
    await expect(commented.getByText("Status: In Review")).toBeVisible()
    await expect(commented.getByText("OPS-42")).toBeVisible()
  }
)

const addedSiteIssue: Link = {
  kind: "issue",
  target: "https://jira.example.com/browse/INFRA-7",
  forge: { provider: "jira", repo: "INFRA", number: 7 }
}

const jiraDecision: Entry = {
  id: entryId(60),
  workstreamId: coreWorkstream.id,
  author: { type: "person", name: "Engineer" },
  createdAt: now - 60_000,
  body: {
    type: "decision",
    choice: "Ship the webhook secret rotation behind a flag",
    optionsRejected: "",
    rationale: "Ops tracks the rollout in Jira.",
    authority: "own-call",
    needsReview: false,
    supersedes: [],
    links: [makeLink({ target: jiraIssueRead.item.url }), addedSiteIssue]
  }
}

/**
 * A decision's Jira links: an issue at atlassian.net and one at a site the
 * engineer added, each by its title, status and state, as GitHub's are.
 */
export const JiraLinks = meta.story({
  ...appStory,
  parameters: {
    app: at({
      entries: [...coreEntries, jiraDecision],
      forgeItems: [
        jiraIssueRead,
        {
          item: forgeItemRefOf(addedSiteIssue.target, anyJiraSite)!,
          title: "Renew the load balancer certificate",
          state: "closed",
          status: "Done",
          fetchedAt: now - 60_000
        }
      ]
    })
  },
  async play({ canvas }) {
    await heading(canvas)
    const links = await canvas.findByRole("list", {
      name: /^Links of the decision Ship the webhook/
    })
    await within(links).findByText("Renew the load balancer certificate")
    links.scrollIntoView({ block: "center" })
  }
})

JiraLinks.test(
  "shows each issue's title, key, status and state",
  noSnapshot,
  async ({ canvas }) => {
    const links = canvas.getByRole("list", { name: /^Links of the decision Ship the webhook/ })
    await expect(
      within(links)
        .getAllByRole("listitem")
        .map((item) => item.textContent)
    ).toEqual([
      "Issue: Rotate the webhook signing secretOPS-42Status: In ReviewOpen",
      "Issue: Renew the load balancer certificateINFRA-7Status: DoneClosed"
    ])
  }
)

/** Opens the decision form with one link typed, its kind to detect. */
const linkTyped = async (
  canvas: Pick<ReturnType<typeof within>, "getByRole" | "findByRole">,
  userEvent: {
    click: (element: Element) => Promise<void>
    type: (element: Element, text: string) => Promise<void>
  },
  target: string
) => {
  await userEvent.click(canvas.getByRole("button", { name: "New decision" }))
  const form = within(await canvas.findByRole("form", { name: "Write a decision" }))
  await userEvent.type(form.getByRole("textbox", { name: "Choice" }), "Track the rollout")
  await userEvent.type(form.getByRole("textbox", { name: "Rationale" }), "Ops asked.")
  await userEvent.click(form.getByRole("button", { name: "Add link" }))
  const field = form.getByRole("textbox", { name: "Link 1: address or path" })
  await userEvent.type(field, target)
  return form
}

/**
 * A link at a host that may be an added Jira site, before the Coordinator
 * listed its sites: Detect says it waits for them, rather than guess a web
 * page, and Write decision waits too, saying why; nothing is refused.
 */
export const DetectWaitingForSites = meta.story({
  ...appStory,
  parameters: {
    app: at({ handlers: { ListIntegrations: () => Effect.never } })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const form = await linkTyped(canvas, userEvent, addedSiteIssue.target)
    const kind = await form.findByRole("combobox", { name: "Link 1: kind" })
    await waitFor(() => expect(kind).toHaveTextContent("Detect: waiting"))
    kind.scrollIntoView({ block: "center" })
  }
})

DetectWaitingForSites.test(
  "says why Write decision waits, and marks nothing wrong",
  noSnapshot,
  async ({ canvas }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await expect(form.getByRole("button", { name: "Write decision" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(
      form.getByText(
        "Waiting for the Workstream Coordinator's list of Jira sites, to tell what link 1 is."
      )
    ).toBeVisible()
    const field = form.getByRole("textbox", { name: "Link 1: address or path" })
    await expect(field).not.toHaveAttribute("aria-invalid")
    await expect(field).toHaveAccessibleDescription(/known once the Workstream Coordinator lists/)
    // The kind's label fits its select, unclipped.
    const value = form
      .getByRole("combobox", { name: "Link 1: kind" })
      .querySelector<HTMLElement>('[data-slot="select-value"]')!
    await expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth)
  }
)

/** The same link once the sites are listed with that host: an issue, sent as one. */
export const DetectAddedJiraSite = meta.story({
  ...appStory,
  parameters: {
    app: at({
      integrations: [
        {
          provider: "jira",
          host: "jira.example.com",
          login: "Ana Engineer",
          status: { type: "ok" },
          lastPolledAt: null,
          rateLimitRemaining: null
        }
      ]
    })
  },
  async play({ canvas, userEvent }) {
    await heading(canvas)
    const form = await linkTyped(canvas, userEvent, addedSiteIssue.target)
    const kind = await form.findByRole("combobox", { name: "Link 1: kind" })
    await waitFor(() => expect(kind).toHaveTextContent("Detect: Issue"))
    kind.scrollIntoView({ block: "center" })
  }
})

DetectAddedJiraSite.test(
  "writes the link as an issue",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const form = within(canvas.getByRole("form", { name: "Write a decision" }))
    await userEvent.click(form.getByRole("button", { name: "Write decision" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Write a decision" })).toBeNull())
    const entry = [...loadedApp(loaded).client.coordinator.entries.values()].find(
      (row) => row.body.type === "decision" && row.body.choice === "Track the rollout"
    )
    await expect(entry?.body).toMatchObject({
      links: [{ kind: "issue", target: addedSiteIssue.target }]
    })
  }
)

const jiraSiteListed = {
  provider: "jira",
  host: "jira.example.com",
  login: "Ana Engineer",
  status: { type: "ok" },
  lastPolledAt: null,
  rateLimitRemaining: null
} as const

Editing.test(
  "keeps a stored link's kind when only its label changes, at an added Jira site too",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        integrations: [jiraSiteListed],
        workstreams: [
          {
            ...coreWorkstream,
            links: [
              { kind: "url", target: "https://jira.example.com/browse/OPS-42" },
              addedSiteIssue
            ]
          },
          ...workstreams.slice(1)
        ]
      })
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    const label = canvas.getByRole("textbox", { name: "Link 1: label" })
    await userEvent.type(label, "Ops page")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull())
    const saved = loadedApp(loaded).client.coordinator.workstreams.get(coreWorkstream.id)
    await expect(saved?.links).toMatchObject([
      { kind: "url", target: "https://jira.example.com/browse/OPS-42", label: "Ops page" },
      { kind: "issue", target: addedSiteIssue.target }
    ])
  }
)

StaleDecision.test(
  "calls the upending session remote only once the Agent Manager says so",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        path: `/workstreams/${coreWorkstream.id}`,
        client: () => ({
          projects,
          // Not read yet: no row, and nothing known of any session.
          sessions: [],
          sessionsUnread: true,
          coordinator: {
            workstreams,
            entries: [...coreEntries, staleCheck],
            attachments: coreAttachments
          }
        })
      } satisfies AppParameters
    }
  },
  async ({ canvasElement }) => {
    const reasons = within(
      decision(canvasElement, 3).getByRole("list", { name: "Why it needs review" })
    )
    await expect(reasons.getByText(/The checker found that turn 8 of/)).toHaveTextContent(
      "The checker found that turn 8 of a session upended it."
    )
    await expect(within(canvasElement).queryByText("a session not on this machine")).toBeNull()
  }
)

/**
 * The other outside actions: Codex opened an issue at a Gitea, and Claude
 * merged a pull request, each by its title and state.
 */
export const OutsideActionsOpenedAndMerged = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/workstreams/${coreWorkstream.id}`,
      client: () => ({
        projects,
        sessions: twoAgents,
        coordinator: {
          workstreams,
          entries: [...coreEntries, ...openedAndMerged],
          attachments: coreAttachments,
          forgeItems: [pullRequestRead, giteaIssueRead]
        }
      })
    } satisfies AppParameters
  },
  async play({ canvas, canvasElement }) {
    await heading(canvas)
    const merged = decision(canvasElement, 54)
    await merged.findByText("Claude merged the pull request:")
    canvasElement.ownerDocument
      .getElementById(`entry-${entryId(53)}`)!
      .scrollIntoView({ block: "start" })
  }
})

OutsideActionsOpenedAndMerged.test(
  "heads each by its action, with its item's state",
  noSnapshot,
  async ({ canvasElement }) => {
    const opened = decision(canvasElement, 53)
    await expect(opened.getByRole("heading", { name: "Issue opened" })).toBeVisible()
    await expect(opened.getByText("Codex opened the issue:")).toBeVisible()
    await expect(opened.getByText("Rotate the staging certificates")).toBeVisible()
    const merged = decision(canvasElement, 54)
    await expect(merged.getByRole("heading", { name: "Merged" })).toBeVisible()
    await expect(merged.getByText("Merged", { selector: "span" })).toBeVisible()
  }
)

/**
 * A check whose verdict is that an approved decision still holds: the
 * decision stays approved, and the check says why.
 */
export const VerdictStillHolds = meta.story({
  ...appStory,
  parameters: { app: at({ entries: [...coreEntries, holdsCheck] }) },
  async play({ canvas, canvasElement }) {
    await heading(canvas)
    const verdicts = await decision(canvasElement, 31).findByRole("list", {
      name: "Verdicts on approved decisions"
    })
    verdicts.scrollIntoView({ block: "center" })
  }
})

VerdictStillHolds.test(
  "keeps the decision approved, with no reason to review it",
  noSnapshot,
  async ({ canvasElement }) => {
    await expect(decision(canvasElement, 31).getByText("Still holds")).toBeVisible()
    const kept = decision(canvasElement, 3)
    await expect(kept.getByText("Approved")).toBeVisible()
    await expect(kept.queryByText("Needs review")).toBeNull()
  }
)

const detectHeld = holdReplies(["UpdateWorkstream"])

Editing.test(
  "a save answered late leaves Detect chosen since, and the next Save sends it",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        intercept: detectHeld.intercept,
        integrations: [jiraSiteListed],
        workstreams: [{ ...coreWorkstream, links: [addedSiteIssue] }, ...workstreams.slice(1)]
      })
    }
  },
  async ({ canvas, canvasElement, loaded, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Link 1: label" }), " revised")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await canvas.findByText("Saving…")
    const coordinator = loadedApp(loaded).client.coordinator
    await coordinator.removeForgeToken({ provider: "jira", host: "jira.example.com" })
    await waitFor(() =>
      expect(coordinator.integrations.getSnapshot().snapshot?.integrations).toEqual([])
    )
    const select = canvas.getByRole("combobox", { name: "Link 1: kind" })
    // Untouched, the row shows the kind it keeps, not what the address reads as now.
    await waitFor(() => expect(select).toHaveTextContent("Issue"))
    await userEvent.click(select)
    await userEvent.click(await findOption(canvasElement, "Path"))
    await userEvent.click(select)
    await userEvent.click(await findOption(canvasElement, "Detect: Web page"))
    detectHeld.release()
    await canvas.findByText(/The earlier version was saved/)
    await expect(canvas.getByRole("form", { name: "Edit workstream" })).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull())
    const saved = loadedApp(loaded).client.coordinator.workstreams.get(coreWorkstream.id)
    await expect(saved?.links).toMatchObject([{ target: addedSiteIssue.target }])
    await expect(saved?.links?.[0]?.kind ?? "url").toBe("url")
  }
)

Editing.test(
  "Detect, chosen, recognises the address afresh, whatever kind the link had",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: at({
        integrations: [jiraSiteListed],
        workstreams: [
          {
            ...coreWorkstream,
            links: [{ kind: "url", target: addedSiteIssue.target }, addedSiteIssue]
          },
          ...workstreams.slice(1)
        ]
      })
    }
  },
  async ({ canvas, canvasElement, loaded, userEvent }) => {
    const choose = async (row: number, option: string | RegExp) => {
      const select = canvas.getByRole("combobox", { name: `Link ${row}: kind` })
      await userEvent.click(select)
      await userEvent.click(await findOption(canvasElement, option))
      return select
    }
    // The web page, detected: an issue at the site.
    const first = await choose(1, /^Detect/)
    await waitFor(() => expect(first).toHaveTextContent("Detect: Issue"))
    // The issue, made a path: Detect still offers what the address is.
    const second = await choose(2, "Path")
    await userEvent.click(second)
    await findOption(canvasElement, "Detect: Issue")
    await userEvent.click(await findOption(canvasElement, "Detect: Issue"))
    await waitFor(() => expect(second).toHaveTextContent("Detect: Issue"))
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(canvas.queryByRole("form", { name: "Edit workstream" })).toBeNull())
    const saved = loadedApp(loaded).client.coordinator.workstreams.get(coreWorkstream.id)
    await expect(saved?.links).toMatchObject([
      { kind: "issue", target: addedSiteIssue.target },
      { kind: "issue", target: addedSiteIssue.target }
    ])
  }
)

const onMachine = (n: number, machineId: MachineId) => ({
  sessionId: sessionId(n),
  workstreamId: coreWorkstream.id,
  attachedAt: now - 1_000_000 + n,
  machineId
})

/** The core workstream on a team: its people and its sessions are on several machines. */
const onATeam = (coordinator: FakeCoordinatorOptions = {}) =>
  at({
    team,
    attachments: [
      onMachine(1, adasDesk.id),
      onMachine(9, gracesLaptop.id),
      onMachine(12, adasLaptop.id)
    ],
    ...coordinator
  })

/** Everyone's sessions: this machine's by title, the others by member and machine. */
export const TeamSessions = meta.story({
  ...appStory,
  parameters: { app: onATeam() },
  async play({ canvas }) {
    await heading(canvas)
    const list = await canvas.findByRole("list", { name: "Sessions" })
    await within(list).findByText("Grace Hopper · grace-macbook")
    list.scrollIntoView({ block: "center" })
  }
})

TeamSessions.test(
  "opens a teammate's session to be read",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        ...onATeam(),
        chats: () => ({ [sessionId(9)]: fakeChat([], { plans: {} }, { status: "live" }) })
      }
    }
  },
  async ({ canvas, userEvent }) => {
    const list = within(canvas.getByRole("list", { name: "Sessions" }))
    await expect(list.getByText("Build the store")).toBeVisible()
    await expect(list.getByText("You · ada-travel")).toBeVisible()
    await userEvent.click(list.getByRole("link", { name: /Grace Hopper · grace-macbook/ }))
    await canvas.findByRole("heading", { name: /Grace Hopper's session/, level: 1 })
    await expect(canvas.queryByRole("textbox", { name: "Prompt" })).toBeNull()
  }
)

const teamNote = (n: number, author: Entry["author"], body: string): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author,
  createdAt: now - 1_000_000 + n,
  body: { type: "note", text: body }
})

/**
 * Authors by the names their members have now: the reader marked, a teammate
 * who changed their name with the one written, and one written before members.
 */
export const TeamAuthors = meta.story({
  ...appStory,
  parameters: {
    app: onATeam({
      entries: [
        teamNote(
          60,
          { type: "person", name: ada.name, memberId: ada.id },
          "The feed is one log for everyone."
        ),
        teamNote(
          61,
          { type: "person", name: "Grace", memberId: grace.id },
          "Cursors should be 64 bits on Postgres."
        ),
        teamNote(62, { type: "person", name: "Engineer" }, "Written before the team.")
      ]
    })
  },
  async play({ canvas }) {
    await heading(canvas)
    const log = await canvas.findByRole("list", { name: "Log" })
    await within(log).findByText("Written before the team.")
    log.scrollIntoView({ block: "center" })
  }
})

TeamAuthors.test("marks only the reader as you", noSnapshot, async ({ canvasElement }) => {
  await expect(decision(canvasElement, 60).getByText(/^Ada Lovelace/)).toHaveTextContent(
    "Ada Lovelace (you)"
  )
  await expect(decision(canvasElement, 61).getByText(/^Grace Hopper/)).toHaveTextContent(
    "Grace Hopper (was Grace)"
  )
  await expect(decision(canvasElement, 62).getByText("Engineer")).not.toHaveTextContent("you")
})

const disputedByGrace = {
  id: eventId(70),
  subscriber: { type: "session", sessionId: sessionId(1) },
  subscriptionId: SubscriptionId.make("01a28005-0000-7000-8000-000000000070"),
  event: {
    type: "decision_disputed",
    workstreamId: coreWorkstream.id,
    decisionId: entryId(2),
    author: { type: "person", name: "Grace", memberId: grace.id },
    reason: "The log can be long."
  },
  createdAt: now,
  delivery: { type: "delivered", at: now }
} satisfies EventRecord

/** A teammate's dispute of this machine's decision, told to its agent: theirs, not "Your". */
export const DisputedByATeammate = meta.story({
  ...appStory,
  parameters: {
    app: onATeam({
      entries: coreEntries.slice(0, 2),
      subscriptions: [],
      events: [disputedByGrace]
    })
  },
  async play({ canvas, canvasElement }) {
    await heading(canvas)
    await canvas.findByRole("list", { name: "Log" })
    const line = await decision(canvasElement, 2).findByText(/Grace Hopper's dispute/)
    line.scrollIntoView({ block: "center" })
  }
})

DisputedByATeammate.test(
  "tells of a delivery to a teammate's agent too, unlike the inbox",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: onATeam({
        entries: coreEntries.slice(0, 2),
        subscriptions: [],
        events: [
          {
            ...disputedByGrace,
            subscriber: { type: "session", sessionId: sessionId(9) },
            delivery: { type: "undelivered", at: now, reason: "session_closed" }
          }
        ]
      })
    }
  },
  async ({ canvasElement }) => {
    await expect(
      decision(canvasElement, 2).getByRole("link", {
        name: "Grace Hopper's session on grace-macbook"
      })
    ).toBeVisible()
  }
)
