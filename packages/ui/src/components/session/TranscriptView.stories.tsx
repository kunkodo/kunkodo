import type { TranscriptEntry } from "@kunkodo/client"
import { pendingPrompt } from "@kunkodo/client"
import type { AgentEvent, EntryId, MessageId, PlanId, UserMessageId } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { permission, question, stamp } from "../../test/chatFixtures.ts"
import { entryId, workstreamId } from "../../test/fakeCoordinator.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { loadRouter, withRouter } from "../../test/withRouter.tsx"
import { TranscriptView } from "./TranscriptView.tsx"

const meta = preview.meta({
  component: TranscriptView,
  decorators: [
    (Story) => (
      <div className="flex h-96 flex-col">
        <Story />
      </div>
    )
  ],
  args: {
    items: [],
    transcript: { plans: {} },
    flowing: new Set<string>(),
    pending: [],
    feedback: {},
    onPermission: fn(),
    onQuestion: fn()
  }
})

const agent = (
  text: string,
  i: number,
  type: "agent_message" | "agent_thought" = "agent_message"
): TranscriptEntry => ({
  ...stamp(`agent:${i}`, i),
  type,
  messageId: `msg-${i}` as MessageId,
  content: [{ type: "text", text }]
})

const planId = "plan" as PlanId
const tasks = {
  type: "items",
  planId,
  entries: [{ content: "Run the focused checks", status: "in_progress", priority: "high" }]
} as const

export const PlansAndQueue = meta.story({
  args: {
    items: [
      {
        ...stamp("old-plan", 1),
        type: "plan",
        plan: { type: "markdown", planId, content: "Start with an **earlier plan**." }
      },
      { ...stamp("new-plan", 2), type: "plan", plan: tasks },
      agent("Check which tests exercise it.", 3, "agent_thought"),
      {
        ...stamp("waiting", 4),
        type: "user_message",
        messageId: "prompt" as UserMessageId,
        content: [{ type: "text", text: "Continue with the checks" }]
      },
      pendingPrompt("in-flight", [{ type: "text", text: "Write a summary too" }], 100)
    ],
    transcript: {
      plans: { plan: { ...stamp("new-plan", 2), plan: tasks } },
      waitingPrompts: ["prompt" as UserMessageId]
    }
  },
  async play({ canvas, userEvent }) {
    await expect(await canvas.findByText("Run the focused checks")).toBeVisible()
    await expect(canvas.getByText("You · Waiting for its turn")).toBeVisible()
    await expect(canvas.getByText("You · Sending…")).toBeVisible()
    await userEvent.click(canvas.getByText("Earlier plan revision"))
    await expect(canvas.getByText("earlier plan")).toBeVisible()
    await userEvent.click(canvas.getByText("Thoughts"))
    await expect(canvas.getByText("Check which tests exercise it.")).toBeVisible()
  }
})

export const StreamingCode = meta.story({
  args: {
    items: [
      agent(
        "Generating **a patch**…\n\n```ts\n" +
          Array.from({ length: 60 }, (_, i) => `const line${i} = ${i}`).join("\n"),
        1
      )
    ],
    flowing: new Set(["agent:1"])
  },
  async play({ canvas }) {
    await expect(await canvas.findByText("a patch")).toBeVisible()
    const transcript = canvas.getByRole("region", { name: "Transcript" })
    await waitFor(() =>
      expect(transcript.querySelector("[data-streamdown=code-block-body]")).not.toBeNull()
    )
  }
})

const longHistory = Array.from({ length: 220 }, (_, index) =>
  agent(`Message number ${index + 1}`, index + 1)
)

const latest = (extra: number) =>
  agent("Latest message" + (extra ? "\n\n" + "New paragraph.\n\n".repeat(25 * extra) : ""), 221)

/** Distance from the bottom of the transcript, in pixels. */
const fromBottom = (transcript: HTMLElement) =>
  transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop

export const LongTranscript = meta.story({
  args: { items: [...longHistory, latest(0)], flowing: new Set(["agent:221"]) },
  async play({ canvas }) {
    const transcript = canvas.getByRole("region", { name: "Transcript" })
    await canvas.findByText("Latest message")
    await waitFor(() => expect(fromBottom(transcript)).toBeLessThan(21))
  }
})

/** The long transcript, with a way to stream more of its latest message. */
function LongDemo({ args }: { readonly args: React.ComponentProps<typeof TranscriptView> }) {
  const [extra, setExtra] = useState(0)
  return (
    <>
      <button type="button" onClick={() => setExtra((before) => before + 1)}>
        Stream more text
      </button>
      <TranscriptView {...args} items={[...longHistory, latest(extra)]} />
    </>
  )
}

LongTranscript.test(
  "renders only the rows in view, and follows the stream unless the engineer scrolled away",
  { ...noSnapshot, render: (args) => <LongDemo args={args} /> },
  async ({ canvas, userEvent }) => {
    const transcript = canvas.getByRole("region", { name: "Transcript" })
    await expect(transcript.querySelectorAll("li[data-index]").length).toBeLessThan(40)
    await userEvent.click(canvas.getByRole("button", { name: "Stream more text" }))
    await waitFor(() => expect(fromBottom(transcript)).toBeLessThan(21))
    transcript.scrollTop = 400
    await waitFor(() => expect(transcript.scrollTop).toBeLessThan(2000))
    await userEvent.click(canvas.getByRole("button", { name: "Stream more text" }))
    await expect(transcript.scrollTop).toBeLessThan(2000)
    await userEvent.click(canvas.getByRole("button", { name: /^Latest$/ }))
    await waitFor(() => expect(fromBottom(transcript)).toBeLessThan(21))
  }
)

const notice = {
  ...stamp("notice", 5),
  type: "notice",
  title: "Agent restarted",
  severity: "info"
} as const

/** A settled answer, then a permission, a question and a notice. */
export const RequestsAndNotices = meta.story({
  args: {
    items: [
      agent("Existing history", 1),
      agent("A finished answer", 2),
      permission,
      question,
      notice
    ]
  }
})

/** The transcript as it grows, one update per click of "Apply update". */
function AnnouncementDemo({
  args
}: {
  readonly args: React.ComponentProps<typeof TranscriptView>
}) {
  const [updates, setUpdates] = useState(0)
  const streamed = agent(updates === 0 ? "Early token" : "A finished answer", 2)
  const items = [
    agent("Existing history", 1),
    streamed,
    ...(updates >= 2 ? [permission, question] : []),
    ...(updates >= 3 ? [notice] : [])
  ]
  return (
    <>
      <button type="button" onClick={() => setUpdates((before) => before + 1)}>
        Apply update
      </button>
      <TranscriptView {...args} items={items} flowing={new Set(updates < 2 ? [streamed.id] : [])} />
    </>
  )
}

RequestsAndNotices.test(
  "announces only settled content",
  { ...noSnapshot, render: (args) => <AnnouncementDemo args={args} /> },
  async ({ canvas, canvasElement, userEvent }) => {
    const region = canvasElement.querySelector("[aria-live=polite]")
    await expect(region?.textContent).toBe("")
    const apply = canvas.getByRole("button", { name: "Apply update" })
    await userEvent.click(apply)
    await expect(region).not.toHaveTextContent("A finished answer")
    await userEvent.click(apply)
    await waitFor(() => expect(region).toHaveTextContent("New agent message. A finished answer"))
    await expect(region).toHaveTextContent("Permission request. Run tests?")
    await expect(region).toHaveTextContent("New question. Which color?")
    await userEvent.click(apply)
    await waitFor(() => expect(region).toHaveTextContent("Notice. Agent restarted"))
    await expect(region).not.toHaveTextContent("Existing history")
  }
)

const engineer = { type: "person", name: "Engineer" } as const
const decisionEvent = (n: number, event: AgentEvent, cursor: number): TranscriptEntry => ({
  ...stamp(`event:${n}`, cursor),
  type: "event",
  messageId: `event-${n}` as UserMessageId,
  event
})

/**
 * Events the agent was handed, each as a card rather than the engineer's
 * message: a dispute with its reason, one with none waiting for its turn, a
 * supersede with the new choice, and one this version does not know.
 */
export const EventCards = meta.story({
  loaders: [loadRouter],
  decorators: [withRouter],
  args: {
    items: [
      decisionEvent(
        1,
        {
          type: "decision_disputed",
          workstreamId: workstreamId(1),
          decisionId: entryId(2),
          author: engineer,
          reason: "Status belongs in the log, **not** a column."
        },
        1
      ),
      decisionEvent(
        2,
        {
          type: "decision_superseded",
          workstreamId: workstreamId(1),
          decisionId: entryId(7),
          author: engineer,
          newDecisionId: entryId(8),
          choice: "Follow the Coordinator's change feed"
        },
        2
      ),
      decisionEvent(
        3,
        {
          type: "decision_disputed",
          workstreamId: workstreamId(1),
          decisionId: entryId(5),
          author: engineer,
          reason: ""
        },
        3
      ),
      decisionEvent(4, { type: "unknown", raw: { type: "decision_flagged" } }, 4)
    ],
    transcript: { plans: {}, waitingPrompts: ["event-3" as UserMessageId] },
    decisionName: (id: EntryId) =>
      id === entryId(2) ? "Derive each decision's status from the log" : undefined
  },
  async play({ canvas }) {
    await canvas.findByRole("article", { name: "Decision superseded" })
  }
})

EventCards.test(
  "names who acted and links to the decision in its workstream's log",
  noSnapshot,
  async ({ canvas }) => {
    const [disputed] = canvas.getAllByRole("article", { name: "Decision disputed" })
    const card = within(disputed!)
    await expect(card.getByText("Engineer")).toBeVisible()
    await expect(
      card.getByRole("link", { name: "Derive each decision's status from the log" })
    ).toHaveAttribute("href", `/workstreams/${workstreamId(1)}#entry-${entryId(2)}`)
    await expect(canvas.queryByText(/^You/)).toBeNull()
    await expect(canvas.getByText(/Waiting for its turn/)).toBeVisible()
    await expect(canvas.getByText("No reason given.")).toBeVisible()
  }
)
