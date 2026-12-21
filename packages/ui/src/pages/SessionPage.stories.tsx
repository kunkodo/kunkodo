import type { ConfigEntry } from "@kunkodo/client"
import type { UserMessageId } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { Composer } from "../components/session/Composer.tsx"
import { SessionHeader } from "../components/session/SessionHeader.tsx"
import { TranscriptView } from "../components/session/TranscriptView.tsx"
import { appStory, loadedApp, type AppParameters } from "../test/appStory.tsx"
import { permission, question, stamp } from "../test/chatFixtures.ts"
import { fakeChat, type FakeChat } from "../test/fakeClient.ts"
import { claudeOptions, now, project, session, sessionId } from "../test/fixtures.ts"
import { held } from "../test/held.ts"
import {
  checkedEntries,
  checkerSession,
  coreWorkstream,
  entryId,
  workstreams
} from "../test/workstreamFixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { SessionLayout, SessionView } from "./SessionPage.tsx"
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
