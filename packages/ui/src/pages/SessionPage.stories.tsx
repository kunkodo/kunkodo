import type { ConfigEntry, CoordinatorClient, TranscriptEntry } from "@kunkodo/client"
import type { MessageId, SessionSummary, ToolCallId, UserMessageId } from "@kunkodo/protocol"
import { Effect, Stream } from "effect"
import { useState } from "react"
import { expect, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { Composer } from "../components/session/Composer.tsx"
import { SessionHeader } from "../components/session/SessionHeader.tsx"
import { SessionLayout } from "../components/session/SessionLayout.tsx"
import { TranscriptView } from "../components/session/TranscriptView.tsx"
import {
  appStory,
  type FakeChatControls,
  loadedApp,
  type AppParameters
} from "../test/appStory.tsx"
import { permission, question, stamp, tool } from "../test/chatFixtures.ts"
import { pointerEntries } from "../test/evidenceFixtures.ts"
import { fakeChat, type FakeChat } from "../test/fakeClient.ts"
import { type FakeCoordinatorOptions, loseRequests, workstreamId } from "../test/fakeCoordinator.ts"
import {
  commitRead,
  eventId,
  giteaIssueRead,
  jiraIssueRead,
  merged,
  pullRequestRead,
  sessionSubscriptions,
  subscriptionId,
  undeliveredEvents,
  unvouchedComment
} from "../test/forgeFixtures.ts"
import { claudeOptions, now, project, session, sessionId } from "../test/fixtures.ts"
import { held } from "../test/held.ts"
import {
  checkedEntries,
  checkerSession,
  coreEntries,
  coreWorkstream,
  entryId,
  workstreams
} from "../test/workstreamFixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { grace, gracesLaptop, team } from "../test/teamFixtures.ts"
import { runId, workflowRun } from "../test/workflowFixtures.ts"
import { SessionView } from "./SessionPage.tsx"
import { findOption } from "../test/options.ts"

// The stories of the whole app open a session's page, the first session's
// unless they say otherwise, over the client and chats they give.
const meta = preview.meta({
  component: SessionView,
  parameters: {
    layout: "fullscreen",
    app: { path: `/sessions/${sessionId(1)}` } satisfies AppParameters
  },
  args: { shown: "missing" }
})

/** A running session's page at rest: its name, mode and usage, over an empty transcript. */
export const Running = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        projects: [project(1, { name: "kunkodo" })],
        sessions: [session(1, { title: "Add the projects page", state: "running" })]
      }),
      chats: () => ({
        [sessionId(1)]: fakeChat([], {
          plans: {},
          usage: { used: 800, size: 100000, cost: { amount: 0.02, currency: "USD" } }
        })
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    // A session of Claude's, whichever a test gives: its mode named from the start,
    // not by its id until the editor opens.
    await canvas.findByRole("button", { name: "Mode: Ask" })
  }
})

Running.test(
  "changes the mode and renames from the header",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("heading", { name: "Add the projects page" })).toBeInTheDocument()
    // All of the header fits: no shadow along its edge.
    const shadow = canvas
      .getByRole("banner")
      .querySelector<HTMLElement>('[data-slot="session-header-shadow"]')!
    await expect(getComputedStyle(shadow).visibility).toBe("hidden")
    await expect(canvas.getByRole("group", { name: "Usage" })).toHaveTextContent("0.02 USD")
    await userEvent.click(canvas.getByRole("button", { name: "Mode: Ask" }))
    const mode = await canvas.findByRole("combobox", { name: "New mode" })
    // The keyboard is in the editor.
    await expect(mode).toHaveFocus()
    await userEvent.selectOptions(mode, "acceptEdits")
    await expect(canvas.getByText("Accept edits loosens permissions")).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Mode: Ask" })).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await expect(await canvas.findByRole("button", { name: "Mode: Accept edits" })).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Rename" }))
    // Into the field, without four Tabs.
    await expect(canvas.getByRole("textbox", { name: "Session name" })).toHaveFocus()
    await userEvent.keyboard("{End} now")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await expect(
      await canvas.findByRole("heading", { name: "Add the projects page now" })
    ).toBeVisible()
  }
)

// Two sessions, the first with a question waiting, to leave and come back to.
Running.test(
  "keeps a session's drafts until it is closed",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects: [project(1, { name: "kunkodo" })],
          sessions: [
            session(1, { title: "Ask about colors", pendingQuestions: 1 }),
            session(2, { title: "Other work" })
          ]
        }),
        chats: () => ({ [sessionId(1)]: fakeChat([question], { plans: {} }) })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    await canvas.findByRole("heading", { name: "Ask about colors", level: 1 })
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "Half a thought")
    await userEvent.click(await canvas.findByRole("radio", { name: /Blue/ }))
    // Elsewhere, and back.
    await userEvent.click(canvas.getByRole("link", { name: /Other work/ }))
    await canvas.findByRole("heading", { name: "Other work", level: 1 })
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toHaveValue("")
    await userEvent.click(canvas.getByRole("link", { name: /Ask about colors/ }))
    await canvas.findByRole("heading", { name: "Ask about colors", level: 1 })
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toHaveValue("Half a thought")
    await expect(await canvas.findByRole("radio", { name: /Blue/ })).toBeChecked()
    // Closed while the engineer is elsewhere: its draft goes, though its page was not open.
    await userEvent.click(canvas.getByRole("link", { name: /Other work/ }))
    await canvas.findByRole("heading", { name: "Other work", level: 1 })
    loadedApp(loaded).putSession(
      session(1, { title: "Ask about colors", pendingQuestions: 0, closedAt: now })
    )
    await userEvent.click(await canvas.findByRole("button", { name: /Show closed sessions/ }))
    await userEvent.click(canvas.getByRole("link", { name: /Ask about colors/ }))
    await canvas.findByRole("heading", { name: "Ask about colors", level: 1 })
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toHaveValue("")
  }
)

// Two sessions, each with a send whose reply a test gives when it chooses.
type Reply = { messageId: UserMessageId; cursor: number; confirmation: "confirmed" }
const firstSend = held<Parameters<FakeChat["prompt"]>, Reply>()
const secondSend = held<Parameters<FakeChat["prompt"]>, Reply>()
const sendingThrough = (send: typeof firstSend) => {
  const fake = fakeChat()
  return { ...fake, chat: { ...fake.chat, prompt: send.fn } }
}
const twoSessions = {
  client: () => ({
    projects: [project(1, { name: "kunkodo" })],
    sessions: [session(1, { title: "First" }), session(2, { title: "Second" })]
  }),
  chats: () => ({
    [sessionId(1)]: sendingThrough(firstSend),
    [sessionId(2)]: sendingThrough(secondSend)
  })
} satisfies Partial<AppParameters>
const reply = (id: string): Reply => ({
  messageId: `${id}-message` as UserMessageId,
  cursor: 11,
  confirmation: "confirmed"
})

Running.test(
  "a reply settles only its own session",
  { ...noSnapshot, parameters: { ...noSnapshot.parameters, app: twoSessions } },
  async ({ canvas, userEvent }) => {
    const open = async (title: string) => {
      await userEvent.click(canvas.getByRole("link", { name: new RegExp(title) }))
      await canvas.findByRole("heading", { name: title, level: 1 })
      return canvas.getByRole("textbox", { name: "Prompt" })
    }
    await canvas.findByRole("heading", { name: "First", level: 1 })
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "To the first{Enter}")
    await userEvent.type(await open("Second"), "To the second{Enter}")
    // The second's reply comes first: it settles the second alone.
    secondSend.resolve(reply(sessionId(2)))
    await waitFor(async () => expect(await open("Second")).toHaveValue(""))
    const first = await open("First")
    await expect(first).toHaveValue("To the first")
    await expect(canvas.getByRole("button", { name: "Sending…" })).toBeInTheDocument()
    firstSend.resolve(reply(sessionId(1)))
    await waitFor(() => expect(first).toHaveValue(""))
  }
)

Running.test(
  "a reply after closing brings nothing back",
  { ...noSnapshot, parameters: { ...noSnapshot.parameters, app: twoSessions } },
  async ({ canvas, loaded, userEvent }) => {
    await canvas.findByRole("heading", { name: "First", level: 1 })
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "Late{Enter}")
    await userEvent.click(canvas.getByRole("link", { name: /Second/ }))
    await canvas.findByRole("heading", { name: "Second", level: 1 })
    // Closed elsewhere while its send waits; then the reply comes.
    loadedApp(loaded).putSession(session(1, { title: "First", closedAt: now }))
    firstSend.resolve(reply(sessionId(1)))
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.click(await canvas.findByRole("button", { name: /Show closed sessions/ }))
    await userEvent.click(canvas.getByRole("link", { name: /First/ }))
    await canvas.findByRole("heading", { name: "First", level: 1 })
    // Nothing of it comes back: the box is closed and empty, with no error.
    const field = canvas.getByRole("textbox", { name: "Prompt" })
    await expect(field).toHaveValue("")
    await expect(field).toBeDisabled()
    await expect(canvas.queryByText(/Could not send/)).toBeNull()
  }
)

/** A closed session whose worktree the Agent Manager refused to remove. */
export const ClosedWorktreeRemovalRefused = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/sessions/${sessionId(2)}`,
      client: () => ({
        projects: [project(1)],
        sessions: [
          session(2, {
            agent: "codex",
            config: { model: "gpt-5.5-codex", mode: "workspace" },
            title: "Pricing table",
            closedAt: now
          })
        ],
        calls: {
          removeSessionWorktree: async () => {
            throw {
              _tag: "WorktreeError",
              message: "This worktree is still registered as a project."
            }
          }
        }
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas, userEvent }) {
    await canvas.findByRole("heading", { name: "Pricing table" })
    // Names, not ids, though no editor was opened.
    await expect(
      await canvas.findByRole("button", { name: "Model: GPT-5.5 Codex" })
    ).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByRole("button", { name: "Mode: Workspace" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toBeDisabled()
    await expect(canvas.getByText("This session is closed.")).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Remove worktree" }))
    await userEvent.click(canvas.getByRole("button", { name: "Remove checkout" }))
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "This worktree is still registered as a project."
    )
  }
})

export const Missing = meta.story({})
export const Loading = meta.story({ args: { shown: "loading" } })

/** A session on a shared checkout, closed: there is no worktree to remove. */
export const ClosedSharedCheckout = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/sessions/${sessionId(2)}`,
      client: () => ({
        sessions: [
          session(2, {
            title: "Shared checkout",
            agent: "codex",
            config: { mode: "workspace", model: "gpt-5.5-codex" },
            checkout: { type: "shared", path: "/projects/kunkodo" }
          })
        ]
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas, userEvent }) {
    await canvas.findByRole("heading", { name: "Shared checkout" })
    await expect(canvas.getByText("/projects/kunkodo")).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toBeEnabled()
    await userEvent.click(canvas.getByRole("button", { name: "Close permanently" }))
    await expect(await canvas.findByText("This session is closed.")).toBeVisible()
    await expect(canvas.queryByRole("button", { name: "Remove worktree" })).toBeNull()
  }
})

const queuedId = "queued" as UserMessageId
const queued = {
  ...stamp("queued", 2),
  type: "user_message",
  messageId: queuedId,
  content: [{ type: "text", text: "Queued follow-up" }]
} as const

/** A running session with a permission to answer and a prompt waiting behind the turn. */
export const PermissionAndQueuedPrompt = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        sessions: [session(1, { title: "Chat review", headCursor: 1, state: "running" })]
      }),
      chats: () => {
        const fake = fakeChat([permission, queued], { plans: {}, waitingPrompts: [queuedId] })
        fake.setProgress({
          status: "live",
          position: { cursor: 1, inFlight: [], status: { plans: {}, waitingPrompts: [queuedId] } }
        })
        // The first answer is lost on the way; the second is sent, not yet confirmed.
        let answers = 0
        return {
          [sessionId(1)]: {
            ...fake,
            chat: {
              ...fake.chat,
              resolvePermission: async () => {
                answers++
                if (answers === 1) throw { _tag: "RpcClientError" }
                return { cursor: 8, confirmation: "sent-but-unconfirmed" as const }
              }
            }
          }
        }
      }
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Chat review" })
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Cancel turn and drop waiting prompts" })
      ).toBeVisible()
    )
  }
})

PermissionAndQueuedPrompt.test(
  "closing says what it drops",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    await expect(canvas.getByRole("form", { name: "Close session" })).toHaveTextContent(
      "The active turn will stop. The waiting prompt will be dropped."
    )
  }
)

PermissionAndQueuedPrompt.test(
  "follows a replay ahead of the list, then the list catching up",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const { chats, putSession } = loadedApp(loaded)
    const chat = chats[sessionId(1)]!
    // The transcript replays past what the list knows of the session.
    chat.setProgress({
      status: "retrying",
      position: {
        cursor: 5,
        inFlight: [],
        status: {
          plans: {},
          waitingPrompts: [queuedId],
          config: { mode: "acceptEdits", model: "opus" },
          state: "idle"
        }
      }
    })
    await expect(await canvas.findByText("Reconnecting to the transcript…")).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Model: Opus" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Drop waiting prompts" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Allow once" })).toBeDisabled()
    // Then the list catches up, and the transcript is live again.
    putSession(
      session(1, {
        title: "Chat review",
        headCursor: 12,
        state: "running",
        config: { mode: "plan", model: "sonnet" }
      })
    )
    chat.setProgress({
      status: "live",
      position: { cursor: 5, inFlight: [], status: { plans: {} } }
    })
    await expect(await canvas.findByRole("button", { name: "Model: sonnet" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Cancel turn" })).toBeVisible()
  }
)

PermissionAndQueuedPrompt.test(
  "an answer that failed is sent again, then confirmed from the log",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Allow once" }))
    await expect(await canvas.findByText(/Could not send the answer/)).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Allow once" }))
    await expect(await canvas.findByText("Sent, awaiting confirmation")).toBeVisible()
    // The log records the answer.
    loadedApp(loaded).chats[sessionId(1)]!.putEntry({
      ...permission,
      resolution: {
        outcome: { outcome: "selected", optionId: "once" },
        cursor: 8,
        timestamp: now
      }
    })
    await expect(await canvas.findByText("Confirmed", { exact: true })).toBeVisible()
  }
)

const queuedEventId = "queued-event" as UserMessageId
const queuedEvent = {
  ...stamp("queued-event", 2),
  type: "event",
  messageId: queuedEventId,
  event: {
    type: "decision_disputed",
    workstreamId: workstreamId(1),
    decisionId: entryId(2),
    author: { type: "person", name: "Engineer" },
    reason: "Status belongs in the log."
  }
} as const

/**
 * A running session with only an event waiting behind the turn, as after a
 * cancel dropped the engineer's prompts: a cancel has none to drop, and
 * closing drops the event.
 */
export const QueuedEventOnly = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        sessions: [session(1, { title: "Event review", headCursor: 2, state: "running" })]
      }),
      chats: () => {
        const status = { plans: {}, waitingPrompts: [queuedEventId] }
        const fake = fakeChat([queuedEvent], status)
        fake.setProgress({ status: "live", position: { cursor: 2, inFlight: [], status } })
        return { [sessionId(1)]: fake }
      }
    } satisfies Partial<AppParameters>
  },
  async play({ canvas, userEvent }) {
    await canvas.findByRole("heading", { name: "Event review" })
    await waitFor(() => expect(canvas.getByRole("button", { name: "Cancel turn" })).toBeVisible())
    await expect(
      canvas.queryByRole("button", { name: "Cancel turn and drop waiting prompts" })
    ).toBeNull()
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    await expect(canvas.getByRole("form", { name: "Close session" })).toHaveTextContent(
      "The waiting event will be dropped."
    )
  }
})

/**
 * A session's parts as the page lays them out, in a page of 700 by 440: what
 * the main area has of the smallest window, less the connection notice.
 */
function SmallWindow() {
  const [chat] = useState(() => fakeChat([], { plans: {}, waitingPrompts: [] }))
  return (
    <div data-testid="window" className="h-[440px] w-[700px] overflow-hidden border">
      <SessionLayout
        header={
          <SessionHeader
            session={session(1, {
              title:
                "A session whose title goes on and on, describing in great detail everything the engineer wanted the agent to do, so that it fills several lines of the header at this width",
              state: "running"
            })}
            options={claudeOptions}
            onOptions={() => {}}
            onRename={async () => {}}
            onConfig={async () => {}}
            onClose={async () => {}}
            onRemove={async () => {}}
          />
        }
        transcript={
          <TranscriptView
            items={[permission]}
            flowing={new Set()}
            transcript={{ plans: {} }}
            pending={[]}
            feedback={{}}
            onPermission={() => {}}
            onQuestion={() => {}}
          />
        }
        footer={
          <Composer
            draftKey="small"
            onPrompt={chat.chat.prompt as never}
            onCancel={async () => {}}
          />
        }
      />
    </div>
  )
}

export const SmallWindowWithEditorOpen = meta.story({
  render: () => <SmallWindow />,
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Mode: Ask" }))
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "New mode" }), "plan")
    await expect(canvas.getByText("Plan loosens permissions")).toBeInTheDocument()
    // The transcript keeps a few lines; the header, and its editor, scroll.
    const transcript = canvas.getByRole("region", { name: "Transcript" })
    await expect(transcript.getBoundingClientRect().height).toBeGreaterThanOrEqual(160)
    const window = canvas.getByTestId("window").getBoundingClientRect()
    const header = canvas.getByRole("banner")
    await expect(header.getBoundingClientRect().height).toBeLessThanOrEqual(window.height / 2)
    // Scrolled to show the field it put the keyboard in, whole.
    const bottomEdge = header.getBoundingClientRect().top + header.clientTop + header.clientHeight
    await expect(
      canvas.getByRole("combobox", { name: "New mode" }).getBoundingClientRect().bottom
    ).toBeLessThanOrEqual(bottomEdge)
    // A shadow below its bottom edge says there is more of it below. It is cast
    // onto the transcript, never over the header's content: from the header's
    // bottom border down, outside the header.
    // Shown by a scroll-state query, which the browser updates on a later frame.
    const shadow = header.querySelector<HTMLElement>('[data-slot="session-header-shadow"]')!
    await waitFor(() => expect(getComputedStyle(shadow).visibility).toBe("visible"))
    const cast = shadow.getBoundingClientRect()
    await expect(cast.top).toBeGreaterThanOrEqual(bottomEdge)
    await expect(cast.bottom).toBeGreaterThan(header.getBoundingClientRect().bottom)
    // A long title is cut to two lines; the whole of it is its tooltip.
    const title = canvas.getByRole("heading", { level: 1 })
    await expect(title.getBoundingClientRect().height).toBeLessThan(60)
    await expect(title).toHaveAttribute("title", expect.stringContaining("several lines"))
  }
})

/** Configuration changes in the transcript, named from the agent's options. */
export const ConfigRows = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({ sessions: [session(1, { title: "Config rows" })] }),
      chats: () => ({
        [sessionId(1)]: fakeChat(
          [
            {
              ...stamp("config-1", 1),
              type: "config",
              config: { mode: "default" }
            },
            {
              ...stamp("config-2", 2),
              type: "config",
              config: { mode: "acceptEdits", model: "opus" },
              previous: { mode: "default" }
            }
          ] satisfies ReadonlyArray<ConfigEntry>,
          { plans: {} }
        )
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Config rows" })
    await expect(
      await canvas.findByText("Session configuration · Mode: Ask · Model: Default (your settings)")
    ).toBeInTheDocument()
    await expect(
      canvas.getByText(/Mode set to Accept edits\. Model set to Opus\./)
    ).toBeInTheDocument()
  }
})

export const NotConnected = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        connection: { status: "retrying" },
        sessions: [session(1, { title: "Offline", state: "running", pendingQuestions: 1 })]
      }),
      chats: () => ({ [sessionId(1)]: fakeChat([question], { plans: {} }) })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas, userEvent }) {
    await canvas.findByRole("heading", { name: "Offline", level: 1 })
    // Why, in the main area, in plain words.
    await expect(canvas.getByText("The Agent Manager does not answer.")).toBeVisible()
    // Actions that need it wait, and say why; the draft can still be written.
    await expect(canvas.getByRole("button", { name: "Rename" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("button", { name: "Close session" })).toHaveAccessibleDescription(
      /The Agent Manager does not answer\./
    )
    await expect(canvas.getByRole("button", { name: "Cancel turn" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    // An answer can be begun, and waits to be sent.
    const other = await canvas.findByRole("textbox", { name: "Other answer" })
    await userEvent.type(other, "Green")
    await expect(other).toHaveValue("Green")
    await expect(canvas.getByRole("button", { name: "Send answer" })).toBeDisabled()
    const prompt = canvas.getByRole("textbox", { name: "Prompt" })
    await userEvent.type(prompt, "For later")
    await expect(prompt).toHaveValue("For later")
    await expect(canvas.getByRole("button", { name: "Send" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

/** A session in a workstream: the bar under the header links to it. */
export const InWorkstream = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        projects: [project(1, { name: "kunkodo" })],
        sessions: [session(1, { title: "Add the projects page" })],
        coordinator: {
          workstreams,
          attachments: [
            { sessionId: sessionId(1), workstreamId: coreWorkstream.id, attachedAt: now }
          ]
        }
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    const bar = await canvas.findByRole("group", { name: "Workstream" }, { timeout: 5000 })
    await within(bar).findByRole("link", { name: coreWorkstream.title })
  }
})

InWorkstream.test(
  "moves the session to another workstream, detaches it, and adds it again",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    const pick = async (name: string) => {
      await userEvent.click(bar.getByRole("combobox", { name: "Workstream" }))
      await userEvent.click(await findOption(canvasElement, new RegExp(`^${name}`)))
    }
    await userEvent.click(bar.getByRole("button", { name: "Move…" }))
    await pick("Desktop packaging")
    await userEvent.click(bar.getByRole("button", { name: "Move" }))
    await bar.findByRole("link", { name: "Desktop packaging" })
    await userEvent.click(bar.getByRole("button", { name: "Detach" }))
    await bar.findByText("None")
    await userEvent.click(bar.getByRole("button", { name: "Add to a workstream…" }))
    await pick("Inbox and checker")
    await userEvent.click(bar.getByRole("button", { name: "Add" }))
    await bar.findByRole("link", { name: "Inbox and checker" })
    // And its page lists the session.
    await userEvent.click(bar.getByRole("link", { name: "Inbox and checker" }))
    const sessions = await canvas.findByRole("list", { name: "Sessions" }, { timeout: 5000 })
    await expect(sessions).toHaveTextContent("Add the projects page")
  }
)

/**
 * A session in a workstream after the Coordinator went away: its workstream as
 * last read, said to be so, and nothing to change until it is back.
 */
export const InWorkstreamWhileCoordinatorUnavailable = meta.story({
  ...appStory,
  parameters: InWorkstream.input.parameters,
  async play({ canvas, loaded }) {
    const bar = await canvas.findByRole("group", { name: "Workstream" }, { timeout: 5000 })
    await within(bar).findByRole("link", { name: coreWorkstream.title })
    loadedApp(loaded).coordinator.loseConnection()
    await within(bar).findByText(/as last read/)
  }
})

InWorkstreamWhileCoordinatorUnavailable.test(
  "keeps the workstream last read, marked so, with every change blocked, until it is back",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    await expect(bar.getByRole("link", { name: coreWorkstream.title })).toBeInTheDocument()
    await expect(bar.queryByText("None")).toBeNull()
    for (const name of ["Move…", "Detach"])
      await expect(bar.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true")
    // A feed retries during the outage, and recovers at a later try.
    await loadedApp(loaded).coordinator.retriedWhileAway()
    loadedApp(loaded).coordinator.regainConnection()
    await waitFor(() => expect(bar.queryByText(/as last read/)).toBeNull(), { timeout: 5000 })
    // Changes wait until every feed has caught up, each at its own next try.
    await waitFor(
      () =>
        expect(bar.getByRole("button", { name: "Detach" })).not.toHaveAttribute(
          "aria-disabled",
          "true"
        ),
      { timeout: 5000 }
    )
  }
)

/**
 * The Agent Manager could not confirm the start's outcome. The live feed has
 * no attachment yet, so the engineer can choose a workstream.
 */
export const StartingInWorkstream = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        projects: [project(1, { name: "kunkodo" })],
        sessions: [
          session(1, {
            title: "Add the projects page",
            workstreamStart: { type: "failed", reason: "unconfirmed" }
          })
        ],
        coordinator: { workstreams }
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    const bar = await canvas.findByRole("group", { name: "Workstream" }, { timeout: 5000 })
    await within(bar).findByText("Not known yet")
  }
})

StartingInWorkstream.test(
  "allows an explicit choice while the start is unconfirmed, even if its attachment arrives",
  noSnapshot,
  async ({ canvas, canvasElement, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    await expect(bar.queryByText("None")).toBeNull()
    await userEvent.click(await bar.findByRole("button", { name: "Add to a workstream…" }))
    await expect(bar.getByText("Not known yet")).toBeInTheDocument()
    await userEvent.click(bar.getByRole("combobox", { name: "Workstream" }))
    await userEvent.click(await findOption(canvasElement, /^Desktop packaging/))
    loadedApp(loaded).coordinator.append({
      type: "session_attached",
      attachment: { sessionId: sessionId(1), workstreamId: coreWorkstream.id, attachedAt: now }
    })
    await bar.findByRole("link", { name: coreWorkstream.title })
    await userEvent.click(bar.getByRole("button", { name: "Move" }))
    await bar.findByRole("link", { name: "Desktop packaging" })
    await waitFor(() => expect(bar.queryByText("Saving…")).toBeNull())
    await expect(bar.queryByRole("alert")).toBeNull()
  }
)

StartingInWorkstream.test(
  "an attachment the feed has yet to reach is not known either",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          projects: [project(1, { name: "kunkodo" })],
          sessions: [
            session(1, {
              title: "Add the projects page",
              workstreamStart: { type: "attached", workstreamId: coreWorkstream.id, cursor: 99 }
            })
          ],
          coordinator: { workstreams }
        })
      } satisfies Partial<AppParameters>
    }
  },
  async ({ canvas }) => {
    const bar = within(canvas.getByRole("group", { name: "Workstream" }))
    await expect(bar.getByText("Not known yet")).toBeInTheDocument()
    await expect(bar.queryByText("None")).toBeNull()
    await expect(bar.queryByRole("button", { name: "Add to a workstream…" })).toBeNull()
  }
)

/**
 * A checker session's page: marked as a checker, with what it checks, and
 * its transcript as any session's.
 */
export const CheckerSession = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/sessions/${sessionId(20)}`,
      client: () => ({
        projects: [project(1, { name: "kunkodo" })],
        sessions: [session(20, { ...checkerSession })],
        coordinator: { workstreams, entries: checkedEntries }
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Check of Step 4", level: 1 }, { timeout: 5000 })
    await canvas.findByText(/A checker: Kunkodo started it/)
  }
})

CheckerSession.test(
  "names the checked turn and links to its session",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: "turn 7 of the agent session" })).toHaveAttribute(
      "href",
      `/sessions/${sessionId(1)}`
    )
  }
)

/** An event in the chat: the engineer's dispute, as a card that names the decision. */
export const EventInChat = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        projects: [project(1, { name: "kunkodo" })],
        sessions: [session(1, { title: "Build the store", agent: "codex" })],
        coordinator: { workstreams, entries: checkedEntries }
      }),
      chats: () => ({
        [sessionId(1)]: fakeChat([
          {
            ...stamp("event", 1),
            type: "event",
            messageId: "event-1" as UserMessageId,
            event: {
              type: "decision_disputed",
              workstreamId: coreWorkstream.id,
              decisionId: entryId(10),
              author: { type: "person", name: "Engineer" },
              reason: "No test or query uses the index."
            }
          }
        ])
      })
    } satisfies Partial<AppParameters>
  },
  async play({ canvas }) {
    const card = await canvas.findByRole(
      "article",
      { name: "Decision disputed" },
      { timeout: 5000 }
    )
    await within(card).findByRole("link", { name: "Index the log by cursor" })
  }
})

/** A session in the core workstream that follows its decision, a pull request and an issue. */
const following = (
  coordinator: FakeCoordinatorOptions = {},
  fields: Partial<SessionSummary> = {}
): Partial<AppParameters> => ({
  client: () => ({
    projects: [project(1, { name: "kunkodo" })],
    sessions: [session(1, { title: "Build the store", agent: "codex", ...fields })],
    coordinator: {
      workstreams,
      entries: coreEntries,
      attachments: [{ sessionId: sessionId(1), workstreamId: coreWorkstream.id, attachedAt: now }],
      subscriptions: sessionSubscriptions,
      forgeItems: [pullRequestRead, giteaIssueRead, commitRead],
      ...coordinator
    }
  })
})

type Coordinator = typeof CoordinatorClient.Service

const followingBar = (canvas: Pick<ReturnType<typeof within>, "findByRole">) =>
  canvas.findByRole("group", { name: "Following" }, { timeout: 5000 })

/** What the session follows, listed: each with its title and state, and Remove. */
export const Following = meta.story({
  ...appStory,
  parameters: { app: following() },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await bar.findByText("1 decision, 1 pull request, 1 issue")
    await userEvent.click(bar.getByRole("button", { name: "Show" }))
    await bar.findByRole("list", { name: "What the session follows" })
  }
})

Following.test(
  "lists only what it follows now, and Remove ends one once the feed confirms it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    const list = within(bar.getByRole("list", { name: "What the session follows" }))
    await expect(list.getAllByRole("listitem")).toHaveLength(3)
    await expect(
      list.getByRole("link", { name: "Derive each decision's status from the log" })
    ).toBeVisible()
    await expect(
      list.getByRole("button", { name: "Keep subscriptions in the Coordinator" })
    ).toBeVisible()
    await expect(list.getByText("Merged")).toBeVisible()
    // Ended: not listed.
    await expect(list.queryByText(/Wait for subscriptions/)).toBeNull()
    const [, pull] = list.getAllByRole("listitem")
    await userEvent.click(within(pull!).getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(list.getAllByRole("listitem")).toHaveLength(2))
    await expect(bar.getByText("1 decision, 1 issue")).toBeVisible()
  }
)

/** Following more on the session's behalf: a pull request's address. */
export const FollowForm = meta.story({
  ...appStory,
  parameters: { app: following() },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await bar.findByRole("form", { name: "Follow for the session" })
  }
})

FollowForm.test(
  "follows a pull request by its address, confirmed by the feed",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/pull/77/files"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("1 decision, 2 pull requests, 1 issue")
    await expect(bar.queryByRole("form", { name: "Follow for the session" })).toBeNull()
    const followed = [...loadedApp(loaded).client.coordinator.subscriptions.values()].at(-1)!
    await expect(followed.target).toMatchObject({
      type: "forge_item",
      item: { url: "https://github.com/kunkodo/kunkodo/pull/77" }
    })
    await expect(followed.createdBy).toEqual({ type: "person", name: "Engineer" })
  }
)

FollowForm.test(
  "follows a decision in its workstream, chosen by its choice",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await userEvent.click(bar.getByRole("radio", { name: "A decision in its workstream" }))
    // Its own decision is followed already, so it is not offered.
    await userEvent.click(bar.getByRole("combobox", { name: "Decision" }))
    await expect(
      within(canvasElement.ownerDocument.body).queryByRole("option", {
        name: "Derive each decision's status from the log"
      })
    ).toBeNull()
    await userEvent.click(await findOption(canvasElement, "Keep millisecond timestamps"))
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("2 decisions, 1 pull request, 1 issue")
  }
)

/** An address that is not a forge item's: the field says why, and nothing is sent. */
export const FollowAddressProblem = meta.story({
  ...appStory,
  parameters: { app: following() },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText(/is not the address of a pull request, issue or commit/)
  }
})

FollowAddressProblem.test(
  "marks the field, sends nothing, and says when the item is followed already",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    const address = bar.getByRole("textbox", { name: "Address" })
    await expect(address).toHaveAttribute("aria-invalid", "true")
    await expect(address).toHaveAccessibleDescription(
      /is not the address of a pull request, issue or commit/
    )
    await expect(loadedApp(loaded).client.coordinator.pending.getSnapshot()).toHaveLength(0)
    await userEvent.clear(address)
    await userEvent.type(address, "https://github.com/kunkodo/kunkodo/pull/12#discussion")
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("The session follows this item already.")
  }
)

/** A follow waiting for the Coordinator's answer: shown as pending, by what was sent. */
export const FollowPending = meta.story({
  ...appStory,
  parameters: { app: following({ handlers: { Subscribe: () => Effect.never } }) },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/issues/31"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("Following the issue github.com/kunkodo/kunkodo#31…")
  }
})

// Every follow sent, in order; the first never reaches the Coordinator.
let subscribeCalls: Array<{ readonly target: unknown; readonly idempotencyKey: string }> = []
const recordFollows = (rpc: Coordinator): Partial<Coordinator> => recordLostFollows(1)(rpc)
const recordLostFollows =
  (times: number) =>
  (rpc: Coordinator): Partial<Coordinator> => {
    subscribeCalls = []
    const lose = loseRequests(["Subscribe"], times)(rpc)
    return {
      Subscribe: ((input, options) => {
        subscribeCalls.push(input)
        return lose.Subscribe!(input, options)
      }) as Coordinator["Subscribe"]
    }
  }

/** A follow whose request was lost: not known whether it was saved, with Retry of the same. */
export const FollowReplyLost = meta.story({
  ...appStory,
  parameters: { app: following({ intercept: recordFollows }) },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/issues/31"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByRole("button", {
      name: "Retry following the issue github.com/kunkodo/kunkodo#31"
    })
  }
})

FollowReplyLost.test(
  "keeps the lost follow's Retry through another follow, and Retry sends it again under its key",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await expect(
      bar.getByText(/^The issue github.com\/kunkodo\/kunkodo#31: No reply came/)
    ).toBeVisible()
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/issues/32"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("1 decision, 1 pull request, 2 issues")
    // Issue 31 was never followed: its Retry stays.
    await userEvent.click(
      bar.getByRole("button", { name: "Retry following the issue github.com/kunkodo/kunkodo#31" })
    )
    await bar.findByText("1 decision, 1 pull request, 3 issues")
    const thirtyOne = {
      type: "forge_item",
      workstreamId: coreWorkstream.id,
      url: "https://github.com/kunkodo/kunkodo/issues/31"
    }
    await expect(subscribeCalls.map(({ target }) => target)).toEqual([
      thirtyOne,
      { ...thirtyOne, url: "https://github.com/kunkodo/kunkodo/issues/32" },
      thirtyOne
    ])
    await expect(subscribeCalls[2]!.idempotencyKey).toBe(subscribeCalls[0]!.idempotencyKey)
    await expect(subscribeCalls[1]!.idempotencyKey).not.toBe(subscribeCalls[0]!.idempotencyKey)
  }
)

/** Removing one: pending until the Coordinator answers and its feed shows it ended. */
export const RemovePending = meta.story({
  ...appStory,
  parameters: { app: following({ handlers: { Unsubscribe: () => Effect.never } }) },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Show" }))
    const list = within(await bar.findByRole("list", { name: "What the session follows" }))
    const [, pull] = list.getAllByRole("listitem")
    await userEvent.click(within(pull!).getByRole("button", { name: "Remove" }))
    await list.findByText("Removing…")
  }
})

/**
 * A closed session: it follows nothing now, and offers no Follow…; the
 * events that came after it closed are listed as not delivered, with why,
 * and Dismiss.
 */
export const ClosedWithUndeliveredEvents = meta.story({
  ...appStory,
  parameters: {
    app: following(
      {
        subscriptions: sessionSubscriptions.map((subscription) => ({
          ...subscription,
          ended: subscription.ended ?? { at: now - 600_000, reason: "session_closed" as const }
        })),
        events: undeliveredEvents
      },
      { closedAt: now - 600_000 }
    )
  },
  async play({ canvas }) {
    const bar = within(await followingBar(canvas))
    await bar.findByRole("heading", { name: "Not delivered" })
  }
})

ClosedWithUndeliveredEvents.test(
  "says why each was not delivered, offers no Follow…, and Dismiss puts one away",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await expect(bar.queryByRole("button", { name: "Follow…" })).toBeNull()
    await expect(bar.getByText("Nothing")).toBeVisible()
    await expect(
      bar.getByText(
        "Pull request merged (kunkodo/kunkodo#12): The agent could not be told. Its session closed."
      )
    ).toBeVisible()
    await expect(
      bar.getByText(
        "Dispute of “Derive each decision's status from the log”: The agent could not be told. Its session closed.",
        { exact: false }
      )
    ).toBeVisible()
    const [first] = bar.getAllByRole("button", { name: "Dismiss" })
    await userEvent.click(first!)
    await waitFor(() => expect(bar.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1))
  }
)

CheckerSession.test(
  "shows nothing followed and no Follow… for a checker",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.queryByRole("group", { name: "Following" })).toBeNull()
    await expect(canvas.queryByRole("button", { name: "Follow…" })).toBeNull()
  }
)

/** Events from a forge in the chat: a merge, and a comment from someone not vouched for. */
export const ForgeEventsInChat = meta.story({
  ...appStory,
  parameters: {
    app: {
      ...following(),
      chats: () => ({
        [sessionId(1)]: fakeChat([
          {
            ...stamp("event-1", 1),
            type: "event",
            messageId: "event-1" as UserMessageId,
            event: merged
          },
          {
            ...stamp("event-2", 2),
            type: "event",
            messageId: "event-2" as UserMessageId,
            event: unvouchedComment
          }
        ])
      })
    }
  },
  async play({ canvas }) {
    const card = await canvas.findByRole(
      "article",
      { name: "Pull request merged" },
      { timeout: 5000 }
    )
    // Its title, from what the Coordinator read.
    await within(card).findByRole("button", { name: "Keep subscriptions in the Coordinator" })
  }
})

FollowForm.test(
  "a session moved to another workstream follows an item again there, told apart in the list",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: following({
        attachments: [
          { sessionId: sessionId(1), workstreamId: workstreams[1]!.id, attachedAt: now }
        ]
      })
    }
  },
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/pull/12"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("1 decision, 2 pull requests, 1 issue")
    await userEvent.click(bar.getByRole("button", { name: "Show" }))
    const items = within(bar.getByRole("list", { name: "What the session follows" })).getAllByRole(
      "listitem"
    )
    await expect(items[1]).toHaveTextContent(`in ${coreWorkstream.title}`)
    await expect(items[3]).not.toHaveTextContent(`in ${coreWorkstream.title}`)
  }
)

FollowForm.test(
  "Cancel and Follow give the keyboard back to Follow…",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await userEvent.click(bar.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(bar.getByRole("button", { name: "Follow…" })).toHaveFocus())
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/issues/40"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await waitFor(() => expect(bar.getByRole("button", { name: "Follow…" })).toHaveFocus())
  }
)

const chooseDecisionMode = async (
  bar: ReturnType<typeof within>,
  userEvent: { click: (element: Element) => Promise<void> }
) => {
  await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
  await userEvent.click(bar.getByRole("radio", { name: "A decision in its workstream" }))
}

/** Following a decision: chosen in the picker by its choice. */
export const FollowDecisionPicker = meta.story({
  ...appStory,
  parameters: { app: following() },
  async play({ canvas, canvasElement, userEvent }) {
    const bar = within(await followingBar(canvas))
    await chooseDecisionMode(bar, userEvent)
    await userEvent.click(bar.getByRole("combobox", { name: "Decision" }))
    await userEvent.click(await findOption(canvasElement, "Keep millisecond timestamps"))
    await expect(bar.getByRole("combobox", { name: "Decision" })).toHaveTextContent(
      "Keep millisecond timestamps"
    )
  }
})

/** No decision left to follow: the session follows every one of its workstream. */
export const FollowNoDecisionToFollow = meta.story({
  ...appStory,
  parameters: {
    app: following({
      entries: coreEntries.filter(({ id }) => id === entryId(1) || id === entryId(2))
    })
  },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await chooseDecisionMode(bar, userEvent)
    await expect(bar.getByRole("combobox", { name: "Decision" })).toHaveTextContent(
      "No decision to follow"
    )
  }
})

FollowNoDecisionToFollow.test(
  "keeps Follow and the picker disabled, and says why",
  noSnapshot,
  async ({ canvas }) => {
    const bar = within(await followingBar(canvas))
    const reason = "The session follows every decision of its workstream that is not superseded."
    await expect(bar.getByText(reason)).toBeVisible()
    await expect(bar.getByRole("combobox", { name: "Decision" })).toBeDisabled()
    const follow = bar.getByRole("button", { name: "Follow" })
    await expect(follow).toHaveAttribute("aria-disabled", "true")
    await expect(follow).toHaveAccessibleDescription(reason)
  }
)

/**
 * A decision chosen, then superseded before it was sent: the choice is
 * cleared and says why, and nothing is sent.
 */
export const FollowDecisionNoLongerOffered = meta.story({
  ...appStory,
  parameters: { app: following() },
  async play({ canvas, canvasElement, loaded, userEvent }) {
    const bar = within(await followingBar(canvas))
    await chooseDecisionMode(bar, userEvent)
    await userEvent.click(bar.getByRole("combobox", { name: "Decision" }))
    await userEvent.click(await findOption(canvasElement, "Keep millisecond timestamps"))
    // Hidden while the engineer types an address, and superseded meanwhile.
    await userEvent.click(bar.getByRole("radio", { name: "A pull request, issue or commit" }))
    loadedApp(loaded).coordinator.append({
      type: "entry",
      entry: {
        id: entryId(60),
        workstreamId: coreWorkstream.id,
        author: { type: "person", name: "Engineer" },
        createdAt: now,
        body: {
          type: "decision",
          choice: "Keep second timestamps",
          optionsRejected: "",
          rationale: "Coarser is enough.",
          authority: "own-call",
          needsReview: false,
          supersedes: [entryId(3)],
          links: []
        }
      }
    })
    await userEvent.click(bar.getByRole("radio", { name: "A decision in its workstream" }))
    await bar.findByText(/The decision chosen can no longer be followed/)
  }
})

FollowDecisionNoLongerOffered.test(
  "shows no stale choice and sends nothing",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await expect(bar.getByRole("combobox", { name: "Decision" })).toHaveTextContent(
      "Choose a decision"
    )
    const before = [...loadedApp(loaded).client.coordinator.subscriptions.values()].length
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText("Choose a decision to follow.")
    await expect(loadedApp(loaded).client.coordinator.pending.getSnapshot()).toHaveLength(0)
    await expect([...loadedApp(loaded).client.coordinator.subscriptions.values()]).toHaveLength(
      before
    )
  }
)

/**
 * A removal the Coordinator answered and its feed has not shown yet: it says
 * so, and Remove stays unavailable until the feed shows it.
 */
export const RemoveAwaitingFeed = meta.story({
  ...appStory,
  parameters: {
    app: following({
      dropFeedsOn: ["Unsubscribe"],
      handlers: {
        Unsubscribe: () =>
          Effect.succeed({
            subscription: {
              ...sessionSubscriptions[1]!,
              ended: { at: now, reason: "removed" }
            },
            cursor: 99
          })
      }
    })
  },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Show" }))
    const list = within(await bar.findByRole("list", { name: "What the session follows" }))
    const [, pull] = list.getAllByRole("listitem")
    await userEvent.click(within(pull!).getByRole("button", { name: "Remove" }))
    await list.findByText("Removal sent. The Workstream Coordinator's feed has not shown it yet.")
    await waitFor(() =>
      expect(within(pull!).getByRole("button", { name: "Removal sent…" })).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    )
  }
})

Following.test(
  "keeps the keyboard on a removal, then on the next row once it is gone",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    const list = within(bar.getByRole("list", { name: "What the session follows" }))
    const [, pull] = list.getAllByRole("listitem")
    await userEvent.click(within(pull!).getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(list.getAllByRole("listitem")).toHaveLength(2))
    const [, issue] = list.getAllByRole("listitem")
    await waitFor(() =>
      expect(within(issue!).getByRole("button", { name: "Remove" })).toHaveFocus()
    )
  }
)

ClosedWithUndeliveredEvents.test(
  "gives the keyboard to the next Dismiss once one is dismissed",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    const [first] = bar.getAllByRole("button", { name: "Dismiss" })
    await userEvent.click(first!)
    await waitFor(() => expect(bar.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1))
    await waitFor(() => expect(bar.getByRole("button", { name: "Dismiss" })).toHaveFocus())
  }
)

FollowReplyLost.test(
  "tells apart lost follows of the same path at two hosts, and retries each with its own target",
  {
    ...noSnapshot,
    parameters: { ...noSnapshot.parameters, app: following({ intercept: recordLostFollows(2) }) }
  },
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://git.example.com/kunkodo/kunkodo/issues/31"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    const atGitea = await bar.findByRole("button", {
      name: "Retry following the issue git.example.com/kunkodo/kunkodo#31"
    })
    await userEvent.click(atGitea)
    await userEvent.click(
      bar.getByRole("button", { name: "Retry following the issue github.com/kunkodo/kunkodo#31" })
    )
    await bar.findByText("1 decision, 1 pull request, 3 issues")
    const urls = subscribeCalls.map(({ target }) => (target as { url: string }).url)
    await expect(urls).toEqual([
      "https://github.com/kunkodo/kunkodo/issues/31",
      "https://git.example.com/kunkodo/kunkodo/issues/31",
      "https://git.example.com/kunkodo/kunkodo/issues/31",
      "https://github.com/kunkodo/kunkodo/issues/31"
    ])
    await expect(subscribeCalls[2]!.idempotencyKey).toBe(subscribeCalls[1]!.idempotencyKey)
    await expect(subscribeCalls[3]!.idempotencyKey).toBe(subscribeCalls[0]!.idempotencyKey)
  }
)

// Once a follow is sent, the feeds drop and stay away until the test lets
// them back: the Coordinator answered, and its feed has not shown it.
let releaseFeeds = () => {}
const feedsHeldAfterFollow = (rpc: Coordinator): Partial<Coordinator> => {
  let heldFeeds: Promise<void> | undefined
  return {
    Subscribe: ((input, options) =>
      Effect.suspend(() => {
        if (heldFeeds === undefined) {
          const gate = Promise.withResolvers<void>()
          heldFeeds = gate.promise
          releaseFeeds = gate.resolve
        }
        return rpc.Subscribe(input, options)
      })) as Coordinator["Subscribe"],
    Changes: ((input: never, options: never) => {
      const changes = () =>
        (rpc.Changes as (input: never, options: never) => Stream.Stream<unknown, unknown>)(
          input,
          options
        )
      return heldFeeds === undefined
        ? changes()
        : Stream.unwrap(
            Effect.map(
              Effect.promise(() => heldFeeds!),
              changes
            )
          )
    }) as unknown as Coordinator["Changes"]
  }
}

/** A follow the Coordinator answered, and its feed has not shown yet: it says so. */
export const FollowAwaitingFeed = meta.story({
  ...appStory,
  parameters: {
    app: following({ dropFeedsOn: ["Subscribe"], intercept: feedsHeldAfterFollow })
  },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://github.com/kunkodo/kunkodo/issues/31"
    )
    await userEvent.click(bar.getByRole("button", { name: "Follow" }))
    await bar.findByText(
      "The issue github.com/kunkodo/kunkodo#31: sent. The Workstream Coordinator's feed has not shown it yet."
    )
  }
})

FollowAwaitingFeed.test(
  "settles once the feed catches up: the row goes and the item is listed",
  noSnapshot,
  async ({ canvas }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    releaseFeeds()
    await bar.findByText("1 decision, 1 pull request, 2 issues", undefined, { timeout: 5000 })
    await waitFor(() => expect(bar.queryByText(/: sent\. The Workstream/)).toBeNull())
  }
)

ClosedWithUndeliveredEvents.test(
  "keeps the keyboard in the bar when the last dismissal empties it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const bar = canvas.getByRole("group", { name: "Following" })
    for (const _ of [1, 2]) {
      await userEvent.click(within(bar).getAllByRole("button", { name: /^Dismiss/ })[0]!)
      await waitFor(() => expect(bar.ownerDocument.activeElement).not.toBe(bar.ownerDocument.body))
    }
    await waitFor(() => expect(within(bar).queryByRole("button", { name: /^Dismiss/ })).toBeNull())
    await expect(bar.ownerDocument.activeElement).not.toBe(bar.ownerDocument.body)
  }
)

FollowDecisionNoLongerOffered.test(
  "a choice made invalid stays cleared when it becomes valid again",
  noSnapshot,
  async ({ canvas, canvasElement, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    // Decision 5: chosen, then followed, then no longer followed.
    const app = loadedApp(loaded)
    await userEvent.click(bar.getByRole("combobox", { name: "Decision" }))
    await userEvent.click(await findOption(canvasElement, "Store reviews in their own table"))
    const subscription = {
      id: subscriptionId(70),
      subscriber: { type: "session", sessionId: sessionId(1) },
      target: { type: "decision", workstreamId: coreWorkstream.id, decisionId: entryId(5) },
      createdBy: { type: "person", name: "Engineer" },
      createdAt: now
    } as const
    app.coordinator.append({ type: "subscription", subscription })
    await bar.findByText(/The decision chosen can no longer be followed/)
    app.coordinator.append({
      type: "subscription",
      subscription: { ...subscription, ended: { at: now, reason: "removed" } }
    })
    await waitFor(() =>
      expect(
        [...app.client.coordinator.subscriptions.values()].find(({ id }) => id === subscription.id)
          ?.ended
      ).toBeDefined()
    )
    await expect(bar.getByRole("combobox", { name: "Decision" })).toHaveTextContent(
      "Choose a decision"
    )
  }
)

// Outside actions in the chat, the checker's stale finding in the bar, the
// follow form waiting on the Jira sites, and a turn opened from its evidence
// (evidence-pointers-jira 0002–0004, 0015).

const agentText = (text: string, cursor: number): TranscriptEntry => ({
  ...stamp(`agent:${cursor}`, cursor),
  type: "agent_message",
  messageId: `msg-${cursor}` as MessageId,
  content: [{ type: "text", text }]
})

const turnEnd = (cursor: number): TranscriptEntry => ({
  ...stamp(`end:${cursor}`, cursor),
  type: "turn_end",
  stopReason: "end_turn"
})

/** A session of each agent in the core workstream, with the outside actions they took. */
const withPointers = (agent: "codex" | "claude"): Partial<AppParameters> => ({
  path: `/sessions/${agent === "codex" ? sessionId(1) : sessionId(2)}`,
  client: () => ({
    projects: [project(1, { name: "kunkodo" })],
    sessions: [
      session(1, { title: "Build the store", agent: "codex" }),
      session(2, { title: "Retry the reads", agent: "claude" })
    ],
    coordinator: {
      workstreams,
      entries: [...coreEntries, ...pointerEntries],
      attachments: [
        { sessionId: sessionId(1), workstreamId: coreWorkstream.id, attachedAt: now },
        { sessionId: sessionId(2), workstreamId: coreWorkstream.id, attachedAt: now }
      ],
      forgeItems: [pullRequestRead, commitRead, jiraIssueRead]
    }
  }),
  chats: () => ({
    [sessionId(1)]: fakeChat([
      tool({
        ...stamp("gh", 1),
        toolCallId: "call-gh-pr-create" as ToolCallId,
        title: "gh pr create --fill",
        rawInput: { command: "gh pr create --fill", cwd: "/projects/kunkodo" },
        content: [
          {
            type: "content",
            content: { type: "text", text: "https://github.com/kunkodo/kunkodo/pull/12" }
          }
        ]
      }),
      agentText("Opened the pull request.", 2),
      turnEnd(3)
    ]),
    [sessionId(2)]: fakeChat([
      tool({
        ...stamp("push", 1),
        toolCallId: "call-pointer-51" as ToolCallId,
        name: "Bash",
        title: "git push",
        rawInput: { command: "git push" },
        content: [{ type: "content", content: { type: "text", text: "main -> main" } }]
      }),
      tool({
        ...stamp("comment", 2),
        toolCallId: "call-pointer-52" as ToolCallId,
        name: "mcp__claude_ai_Atlassian__addCommentToJiraIssue",
        kind: "other",
        title: "Comment on OPS-42",
        rawInput: { issueIdOrKey: "OPS-42", commentBody: "Rotated in staging." },
        content: []
      }),
      agentText("Pushed, and told Ops on the issue.", 3),
      turnEnd(4)
    ])
  })
})

/** Codex opened a pull request: the outside action after the call it was read from. */
export const OutsideActionInChat = meta.story({
  ...appStory,
  parameters: { app: withPointers("codex") },
  async play({ canvas }) {
    const card = await canvas.findByRole(
      "article",
      { name: "Pull request opened" },
      { timeout: 5000 }
    )
    await within(card).findByText("Keep subscriptions in the Coordinator")
  }
})

OutsideActionInChat.test(
  "names the agent, the item read, and leads to the entry in the log",
  noSnapshot,
  async ({ canvas }) => {
    const card = within(canvas.getByRole("article", { name: "Pull request opened" }))
    await expect(card.getByText("Codex opened the pull request:")).toBeVisible()
    await expect(card.getByText("Merged")).toBeVisible()
    await expect(card.getByRole("link", { name: "In the workstream's log" })).toHaveAttribute(
      "href",
      `/workstreams/${coreWorkstream.id}#entry-${entryId(50)}`
    )
    // After the tool call it was read from, before the agent's message.
    const rows = [...canvas.getByRole("list", { name: "Messages and activity" }).children].map(
      (row) => row.textContent ?? ""
    )
    const at = rows.findIndex((text) => text.includes("Codex opened the pull request"))
    await expect(rows[at - 1]).toContain("gh pr create")
    await expect(rows[at + 1]).toContain("Opened the pull request.")
  }
)

/** Claude pushed a commit and commented on a Jira issue: a card after each call. */
export const OutsideActionsInChatByClaude = meta.story({
  ...appStory,
  parameters: { app: withPointers("claude") },
  async play({ canvas }) {
    const card = await canvas.findByRole("article", { name: "Commented" }, { timeout: 5000 })
    await within(card).findByText("Rotate the webhook signing secret")
    await canvas.findByRole("article", { name: "Pushed" })
  }
})

/**
 * Opened at a turn from its evidence ("Open in session at turn N"): the
 * transcript at the turn's first row, which has the keyboard, rather than at
 * its end.
 */
const turnRows = (): TranscriptEntry[] =>
  Array.from({ length: 60 }, (_, index) => {
    const cursor = (index + 1) * 4
    return cursor === 40
      ? {
          ...stamp("turn-3", cursor),
          type: "user_message" as const,
          messageId: "turn-3" as UserMessageId,
          content: [{ type: "text" as const, text: "Derive each decision's status." }]
        }
      : agentText(`Step ${cursor} of the work.`, cursor)
  })

const openedAtTurn = (chat: () => FakeChatControls): Partial<AppParameters> => ({
  path: `/sessions/${sessionId(1)}#cursor-40`,
  client: () => ({
    projects: [project(1, { name: "kunkodo" })],
    sessions: [session(1, { title: "Build the store", agent: "codex" })]
  }),
  chats: () => ({ [sessionId(1)]: chat() })
})

/**
 * Typed into a field as the browser does for the engineer: a trusted input
 * event, which a page can make itself through the editing commands. A
 * testing library's typing dispatches untrusted events, which the app takes
 * for a script's (`TranscriptView`).
 */
const typeTrusted = (field: HTMLTextAreaElement, text: string) => {
  field.focus()
  field.ownerDocument.execCommand("insertText", false, text)
}

/**
 * Opened at a turn from its evidence ("Open in session at turn N"), its
 * transcript arriving after the page: the transcript at the turn's first row,
 * which has the keyboard, rather than at its end. A script's event meanwhile
 * changes nothing.
 */
export const OpenedAtTurn = meta.story({
  ...appStory,
  parameters: { app: openedAtTurn(() => fakeChat([])) },
  async play({ canvas, canvasElement, loaded }) {
    await canvas.findByRole("textbox", { name: "Prompt" }, { timeout: 5000 })
    canvasElement.ownerDocument.dispatchEvent(new Event("input", { bubbles: true }))
    const chat = loadedApp(loaded).chats[sessionId(1)]!
    for (const row of turnRows()) chat.putEntry(row)
    await canvas.findByText("Derive each decision's status.", {}, { timeout: 5000 })
    // The row as it is now: the list renders it afresh as it is measured.
    await waitFor(
      () => expect(canvas.getByText("Derive each decision's status.").closest("li")).toHaveFocus(),
      { timeout: 3000 }
    )
  }
})

/**
 * Opened at a turn whose transcript came only after the engineer began a
 * prompt: the transcript at its end, and the keyboard left in the prompt.
 */
export const OpenedAtTurnAfterTyping = meta.story({
  ...appStory,
  parameters: { app: openedAtTurn(() => fakeChat([])) },
  async play({ canvas, loaded }) {
    const prompt = await canvas.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "Prompt" },
      { timeout: 5000 }
    )
    typeTrusted(prompt, "Meanwhile")
    await waitFor(() => expect(prompt).toHaveValue("Meanwhile"))
    const chat = loadedApp(loaded).chats[sessionId(1)]!
    for (const row of turnRows()) chat.putEntry(row)
    // At the transcript's end, never scrolled back to the turn, and the keyboard stays.
    const transcript = canvas.getByRole("region", { name: "Transcript" })
    await waitFor(() => expect(canvas.getByText("Step 240 of the work.")).toBeVisible())
    await waitFor(() =>
      expect(transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight).toBeLessThan(
        25
      )
    )
    await expect(transcript.scrollTop).toBeGreaterThan(0)
    await expect(prompt).toHaveFocus()
  }
})

/** The checker's finding that a followed decision is stale, not delivered: apart, with Dismiss. */
export const StaleFindingNotDelivered = meta.story({
  ...appStory,
  parameters: {
    app: following({
      events: [
        {
          id: eventId(40),
          subscriber: { type: "session", sessionId: sessionId(1) },
          subscriptionId: subscriptionId(1),
          event: {
            type: "decision_stale",
            workstreamId: coreWorkstream.id,
            decisionId: entryId(2),
            author: { type: "agent", name: "Claude" },
            checkId: entryId(30),
            turn: { id: sessionId(1), turn: 8 },
            reason: "Turn 8 stores status in a column."
          },
          createdAt: now - 100_000,
          delivery: { type: "undelivered", at: now - 90_000, reason: "session_closed" }
        }
      ]
    })
  },
  async play({ canvas }) {
    const bar = within(await followingBar(canvas))
    await bar.findByText(
      "The checker's finding that “Derive each decision's status from the log” is stale: The agent could not be told. Its session closed."
    )
  }
})

/**
 * An address at a host that may be a Jira site the engineer added, before
 * the Coordinator listed its sites: the form says Follow waits for them, and
 * refuses nothing.
 */
export const FollowWaitingForSites = meta.story({
  ...appStory,
  parameters: { app: following({ handlers: { ListIntegrations: () => Effect.never } }) },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://jira.example.com/browse/INFRA-7"
    )
    await bar.findByText(/Follow waits until then/)
  }
})

FollowWaitingForSites.test(
  "holds Follow and marks nothing wrong",
  noSnapshot,
  async ({ canvas }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await expect(bar.getByRole("button", { name: "Follow" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(bar.getByRole("textbox", { name: "Address" })).not.toHaveAttribute("aria-invalid")
  }
)

FollowForm.test(
  "follows an issue at a Jira site the Coordinator lists",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: following({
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
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://jira.example.com/browse/INFRA-7"
    )
    const follow = bar.getByRole("button", { name: "Follow" })
    await waitFor(() => expect(follow).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(follow)
    await bar.findByText("1 decision, 1 pull request, 2 issues")
    const followed = [...loadedApp(loaded).client.coordinator.subscriptions.values()].at(-1)!
    await expect(followed.target).toMatchObject({
      type: "forge_item",
      item: { url: "https://jira.example.com/browse/INFRA-7", forge: { provider: "jira" } }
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

/**
 * A follow of an issue at an added Jira site, by a board's address, whose
 * request was lost: named and keyed by the issue it was sent as.
 */
export const FollowJiraReplyLost = meta.story({
  ...appStory,
  parameters: {
    app: following({ intercept: recordFollows, integrations: [jiraSiteListed] })
  },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(bar.getByRole("button", { name: "Follow…" }))
    await userEvent.type(
      bar.getByRole("textbox", { name: "Address" }),
      "https://jira.example.com/jira/software/c/projects/OPS/boards/3?selectedIssue=OPS-42"
    )
    const follow = bar.getByRole("button", { name: "Follow" })
    await waitFor(() => expect(follow).not.toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(follow)
    await bar.findByRole("button", { name: "Retry following the issue jira.example.com/OPS-42" })
  }
})

FollowJiraReplyLost.test(
  "keeps one attempt, by its name and key, when the site's token goes before Retry",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    const coordinator = loadedApp(loaded).client.coordinator
    await coordinator.removeForgeToken({ provider: "jira", host: "jira.example.com" })
    await waitFor(() =>
      expect(coordinator.integrations.getSnapshot().snapshot?.integrations).toEqual([])
    )
    await userEvent.click(
      bar.getByRole("button", { name: "Retry following the issue jira.example.com/OPS-42" })
    )
    await waitFor(() => expect(subscribeCalls).toHaveLength(2))
    await expect(subscribeCalls[1]).toEqual(subscribeCalls[0])
    const attempts = within(bar.getByRole("list", { name: "Follows under way" }))
    await waitFor(() =>
      expect(attempts.getByText(/^The issue jira.example.com\/OPS-42/)).toBeVisible()
    )
    await expect(attempts.getAllByRole("listitem")).toHaveLength(1)
  }
)

FollowAddressProblem.test(
  "drops the address's problem once it is edited",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: following({ handlers: { ListIntegrations: () => Effect.never } })
    }
  },
  async ({ canvas, userEvent }) => {
    const bar = within(canvas.getByRole("group", { name: "Following" }))
    const address = bar.getByRole("textbox", { name: "Address" })
    await userEvent.clear(address)
    await userEvent.type(address, "https://jira.example.com/browse/INFRA-7")
    await bar.findByText(/Follow waits until then/)
    await expect(address).not.toHaveAttribute("aria-invalid", "true")
    await expect(bar.queryByText(/is not the address of a pull request/)).toBeNull()
  }
)

/** The run link and the trigger card that introduces its step's prompt. */
export const WorkflowSession = meta.story({
  ...appStory,
  parameters: {
    app: {
      client: () => ({
        projects: [project(1)],
        sessions: [session(1, { title: "Check release notes", workflow: workflowOrigin })],
        workflows: { runs: [workflowRun()] }
      }),
      chats: () => ({
        [sessionId(1)]: fakeChat([
          {
            ...stamp("release-prompt"),
            type: "user_message",
            messageId: "release-prompt" as UserMessageId,
            content: [{ type: "text", text: "Check the release notes against the last build." }],
            workflow: { step: workflowOrigin, trigger: { type: "event", event: unvouchedComment } }
          }
        ])
      })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "workflow run" })
    await canvas.findByText("Workflow step")
    await expect(canvas.getByText("Not vouched for")).toBeVisible()
  }
})

const workflowOrigin = { runId, stepId: "check", iteration: 0 }

WorkflowSession.test(
  "Opens the run from the session’s origin",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("link", { name: "workflow run" }))
    await canvas.findByRole("heading", { name: "Check release" })
  }
)

// A session of a teammate's: not in this machine's list, attached from hers,
// with the transcript that her machine copied to the Coordinator.
const teammates = (
  chat: () => FakeChatControls,
  coordinator: FakeCoordinatorOptions = {}
): AppParameters => ({
  path: `/sessions/${sessionId(9)}`,
  client: () => ({
    projects: [project(1, { name: "kunkodo" })],
    sessions: [session(1, { title: "Build the store" })],
    coordinator: {
      team,
      workstreams,
      attachments: [
        {
          sessionId: sessionId(9),
          workstreamId: coreWorkstream.id,
          attachedAt: now,
          machineId: gracesLaptop.id
        }
      ],
      ...coordinator
    }
  }),
  chats: () => ({ [sessionId(9)]: chat() })
})
const said = (text: string, cursor: number): TranscriptEntry => ({
  ...stamp(`said-${cursor}`, cursor),
  type: "user_message",
  messageId: `said-${cursor}` as UserMessageId,
  content: [{ type: "text", text }]
})
const copied = { plans: {}, title: "Widen the cursors", state: "running" } as const

/**
 * A teammate's session, read from the Coordinator's copy: whose it is and
 * where, their prompts by their name, and one update cut in the copy. There is
 * no prompt box, and nothing to change.
 */
export const TeammatesSession = meta.story({
  ...appStory,
  parameters: {
    app: teammates(() =>
      fakeChat(
        [
          said("Widen every cursor to 64 bits, and test it on Postgres.", 1),
          { ...tool({ title: "Dump the change log" }), cursor: 2, through: 4, cut: 212_480 },
          agentText("The migration widens three columns.", 5)
        ],
        { ...copied, usage: { used: 42_000, size: 200_000 }, cuts: { 3: 212_480 } },
        { status: "live" }
      )
    )
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Widen the cursors", level: 1 }, { timeout: 5000 })
    await canvas.findByText(/Cut in this copy: 208 KB left out/)
  }
})

TeammatesSession.test(
  "names the teammate, and offers no prompt, attachment, follow or session action",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByText(/^Grace Hopper · grace-macbook · Working when/)).toBeVisible()
    await expect(canvas.getByText("Grace Hopper", { exact: true })).toBeVisible()
    await expect(
      within(canvas.getByRole("banner")).getByRole("link", { name: coreWorkstream.title })
    ).toBeVisible()
    await expect(canvas.queryByRole("textbox", { name: "Prompt" })).toBeNull()
    await expect(canvas.queryByRole("group", { name: "Workstream" })).toBeNull()
    await expect(canvas.queryByRole("group", { name: "Following" })).toBeNull()
    for (const name of [/Rename/, /Close session/, /Move/, /Detach/, /^Mode/, /^Model/])
      await expect(canvas.queryByRole("button", { name })).toBeNull()
  }
)

/** A teammate's agent waiting for them: its request to read, and no way to answer it here. */
export const TeammatesRequests = meta.story({
  ...appStory,
  parameters: {
    app: teammates(() =>
      fakeChat([permission, question], { ...copied, state: "requires_action" }, { status: "live" })
    )
  },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "Widen the cursors", level: 1 }, { timeout: 5000 })
    await canvas.findByText("Which color?")
  }
})

TeammatesRequests.test("offers no answer", noSnapshot, async ({ canvas }) => {
  await expect(canvas.getAllByText(/It can be answered on grace-macbook/)).toHaveLength(2)
  for (const name of ["Allow once", "Send answer", "Dismiss", "Go to request"])
    await expect(canvas.queryByRole("button", { name })).toBeNull()
})

/** A session of a teammate's whose transcript the Coordinator does not have. */
export const TeammatesSessionNotCopied = meta.story({
  ...appStory,
  parameters: { app: teammates(() => fakeChat([], { plans: {} }, { status: "missing" })) },
  async play({ canvas }) {
    await canvas.findByText(/has no transcript of this session/, {}, { timeout: 5000 })
  }
})

/**
 * Not on this machine, and the Coordinator away with nothing read: whether
 * another machine has it is not known, which is neither missing nor a
 * teammate's.
 */
export const WhereaboutsUnknown = meta.story({
  ...appStory,
  parameters: {
    app: teammates(() => fakeChat(), { connection: { status: "retrying" } })
  },
  async play({ canvas }) {
    await canvas.findByText(/cannot tell yet whether another one does/, {}, { timeout: 5000 })
  }
})

WhereaboutsUnknown.test(
  "opens it once the Coordinator's record has it",
  noSnapshot,
  async ({ canvas, loaded }) => {
    await expect(canvas.queryByText("No such session")).toBeNull()
    loadedApp(loaded).coordinator.regainConnection()
    await canvas.findByRole(
      "heading",
      { name: "Grace Hopper's session on grace-macbook", level: 1 },
      { timeout: 10_000 }
    )
  }
)

/** What this machine's session follows on a teammate's word, by their name. */
export const FollowingOnATeammatesWord = meta.story({
  ...appStory,
  parameters: {
    app: following({
      team,
      subscriptions: sessionSubscriptions.map((row) => ({
        ...row,
        createdBy:
          row.createdBy.type === "person"
            ? { type: "person", name: "Grace", memberId: grace.id }
            : row.createdBy
      }))
    })
  },
  async play({ canvas, userEvent }) {
    const bar = within(await followingBar(canvas))
    await userEvent.click(await bar.findByRole("button", { name: "Show" }))
    await bar.findByText("· followed on Grace Hopper's word")
  }
})

/** A question whose tool call was cut in the copy: marked on the question, shown in its place. */
export const TeammatesQuestionCut = meta.story({
  ...appStory,
  parameters: {
    app: teammates(() =>
      fakeChat(
        [
          tool({
            name: "AskUserQuestion",
            title: "Ask about colors",
            questionId: question.request.id,
            cut: 8000
          }),
          question
        ],
        { ...copied, state: "requires_action" },
        { status: "live" }
      )
    )
  },
  async play({ canvas }) {
    await canvas.findByText("Which color?", {}, { timeout: 5000 })
    await canvas.findByText(/Cut in this copy: 7\.8 KB left out/)
  }
})
