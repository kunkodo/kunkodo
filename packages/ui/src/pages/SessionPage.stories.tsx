import type { ConfigEntry } from "@kunkodo/client"
import type { UserMessageId } from "@kunkodo/protocol"
import { useState } from "react"
import { createMemoryHistory } from "@tanstack/react-router"
import { expect, waitFor } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { App } from "../App.tsx"
import { Composer } from "../components/session/Composer.tsx"
import { SessionHeader } from "../components/session/SessionHeader.tsx"
import { TranscriptView } from "../components/session/TranscriptView.tsx"
import { permission, question, stamp } from "../test/chatFixtures.ts"
import { fakeChat, fakeClient, fakeHost } from "../test/fakeClient.ts"
import { claudeOptions, now, project, session, sessionId } from "../test/fixtures.ts"
import { SessionLayout, SessionView } from "./SessionPage.tsx"

const meta = preview.meta({
  component: SessionView,
  parameters: { layout: "fullscreen" },
  args: { shown: "missing" }
})

export const Claude = meta.story({
  render: () => {
    const { chat } = fakeChat([], {
      plans: {},
      usage: { used: 800, size: 100000, cost: { amount: 0.02, currency: "USD" } }
    })
    const { client } = fakeClient({
      calls: { session: () => chat },
      projects: [project(1, { name: "kunkodo" })],
      sessions: [session(1, { title: "Add the projects page", state: "running" })]
    })
    return (
      <App
        config={fakeHost().config}
        client={client}
        history={createMemoryHistory({ initialEntries: [`/sessions/${sessionId(1)}`] })}
      />
    )
  },
  async play({ canvas, userEvent }) {
    await expect(
      await canvas.findByRole("heading", { name: "Add the projects page" })
    ).toBeInTheDocument()
    await expect(canvas.getByRole("group", { name: "Usage" })).toHaveTextContent("0.02 USD")
    // Named from the start, not by its id until the editor opens.
    await userEvent.click(await canvas.findByRole("button", { name: "Mode: Ask" }))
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
})

export const Closed = meta.story({
  render: () => {
    const { client } = fakeClient({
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
    return (
      <App
        config={fakeHost().config}
        client={client}
        history={createMemoryHistory({ initialEntries: [`/sessions/${sessionId(2)}`] })}
      />
    )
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

export const CloseSharedCheckout = meta.story({
  render: () => {
    const { client } = fakeClient({
      sessions: [
        session(2, {
          title: "Shared checkout",
          agent: "codex",
          config: { mode: "workspace", model: "gpt-5.5-codex" },
          checkout: { type: "shared", path: "/projects/kunkodo" }
        })
      ]
    })
    return (
      <App
        config={fakeHost().config}
        client={client}
        history={createMemoryHistory({
          initialEntries: [`/sessions/${sessionId(2)}`]
        })}
      />
    )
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

function ChatJourney() {
  const [fixture] = useState(() => {
    const userId = "queued" as UserMessageId
    const pending = {
      ...stamp("queued", 2),
      type: "user_message",
      messageId: userId,
      content: [{ type: "text", text: "Queued follow-up" }]
    } as const
    const fake = fakeChat([permission, pending], { plans: {}, waitingPrompts: [userId] })
    fake.setProgress({
      status: "live",
      position: {
        cursor: 1,
        inFlight: [],
        status: { plans: {}, waitingPrompts: [userId] }
      }
    })
    let answer = 0
    return {
      fake,
      userId,
      client: fakeClient({
        sessions: [session(1, { title: "Chat review", headCursor: 1, state: "running" })],
        calls: {
          session: () => ({
            ...fake.chat,
            resolvePermission: async () => {
              answer++
              if (answer === 1) throw { _tag: "RpcClientError" }
              return { cursor: 8, confirmation: "sent-but-unconfirmed" }
            }
          })
        }
      })
    }
  })
  const [history] = useState(() =>
    createMemoryHistory({ initialEntries: [`/sessions/${sessionId(1)}`] })
  )
  const [host] = useState(() => fakeHost())
  return (
    <>
      <App config={host.config} client={fixture.client.client} history={history} />
      <div className="fixed right-4 bottom-20 flex gap-2 bg-background p-2">
        <button
          type="button"
          onClick={() => {
            fixture.fake.setProgress({
              status: "retrying",
              position: {
                cursor: 5,
                inFlight: [],
                status: {
                  plans: {},
                  waitingPrompts: [fixture.userId],
                  config: { mode: "acceptEdits", model: "opus" },
                  state: "idle"
                }
              }
            })
          }}
        >
          Replay ahead of list
        </button>
        <button
          type="button"
          onClick={() => {
            fixture.client.putSession(
              session(1, {
                title: "Chat review",
                headCursor: 12,
                state: "running",
                config: { mode: "plan", model: "sonnet" }
              })
            )
            fixture.fake.setProgress({
              status: "live",
              position: { cursor: 5, inFlight: [], status: { plans: {} } }
            })
          }}
        >
          List catches up
        </button>
        <button
          type="button"
          onClick={() => {
            fixture.fake.putEntry({
              ...permission,
              resolution: {
                outcome: { outcome: "selected", optionId: "once" },
                cursor: 8,
                timestamp: now
              }
            })
          }}
        >
          Confirm from the log
        </button>
      </div>
    </>
  )
}

export const ChatWiring = meta.story({
  render: () => <ChatJourney />,
  async play({ canvas, userEvent }) {
    await canvas.findByRole("heading", { name: "Chat review" })
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Cancel turn and drop waiting prompts" })
      ).toBeVisible()
    )
    // Closing says what it drops.
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    await expect(canvas.getByRole("form", { name: "Close session" })).toHaveTextContent(
      "The active turn will stop. The waiting prompt will be dropped."
    )
    await userEvent.keyboard("{Escape}")
    await userEvent.click(canvas.getByRole("button", { name: "Replay ahead of list" }))
    await expect(canvas.getByText("Reconnecting to the transcript…")).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Model: Opus" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Drop waiting prompts" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Allow once" })).toBeDisabled()
    await userEvent.click(canvas.getByRole("button", { name: "List catches up" }))
    await expect(await canvas.findByRole("button", { name: "Model: sonnet" })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Cancel turn" })).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Allow once" }))
    await expect(await canvas.findByText(/Could not send the answer/)).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Allow once" }))
    await expect(await canvas.findByText("Sent, awaiting confirmation")).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Confirm from the log" }))
    await expect(await canvas.findByText("Confirmed", { exact: true })).toBeVisible()
  }
})

// Two sessions, the first with a question waiting, to leave and come back to.
let drafting: ReturnType<typeof fakeClient> | undefined
export const DraftsKept = meta.story({
  render: () => {
    const { chat } = fakeChat([question], { plans: {} })
    drafting = fakeClient({
      projects: [project(1, { name: "kunkodo" })],
      sessions: [
        session(1, { title: "Ask about colors", pendingQuestions: 1 }),
        session(2, { title: "Other work" })
      ],
      calls: { session: (id) => (id === sessionId(1) ? chat : fakeChat().chat) }
    })
    return (
      <App
        config={fakeHost().config}
        client={drafting.client}
        history={createMemoryHistory({ initialEntries: [`/sessions/${sessionId(1)}`] })}
      />
    )
  },
  async play({ canvas, userEvent }) {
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
    drafting?.putSession(
      session(1, { title: "Ask about colors", pendingQuestions: 0, closedAt: now })
    )
    await userEvent.click(await canvas.findByRole("button", { name: /Show closed sessions/ }))
    await userEvent.click(canvas.getByRole("link", { name: /Ask about colors/ }))
    await canvas.findByRole("heading", { name: "Ask about colors", level: 1 })
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toHaveValue("")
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
    await expect(canvas.getByRole("banner").getBoundingClientRect().height).toBeLessThanOrEqual(
      window.height / 2
    )
    // A long title is cut to two lines; the whole of it is its tooltip.
    const title = canvas.getByRole("heading", { level: 1 })
    await expect(title.getBoundingClientRect().height).toBeLessThan(60)
    await expect(title).toHaveAttribute("title", expect.stringContaining("several lines"))
  }
})

export const NamesInTheTranscript = meta.story({
  render: () => {
    const { chat } = fakeChat(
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
    const { client } = fakeClient({
      calls: { session: () => chat },
      sessions: [session(1, { title: "Config rows" })]
    })
    return (
      <App
        config={fakeHost().config}
        client={client}
        history={createMemoryHistory({ initialEntries: [`/sessions/${sessionId(1)}`] })}
      />
    )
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
  render: () => {
    const { chat } = fakeChat([question], { plans: {} })
    const { client } = fakeClient({
      connection: { status: "retrying" },
      sessions: [session(1, { title: "Offline", state: "running", pendingQuestions: 1 })],
      calls: { session: () => chat }
    })
    return (
      <App
        config={fakeHost().config}
        client={client}
        history={createMemoryHistory({ initialEntries: [`/sessions/${sessionId(1)}`] })}
      />
    )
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

// Two sessions, each with a send whose reply the story gives when it chooses.
type Reply = PromiseWithResolvers<{
  messageId: UserMessageId
  cursor: number
  confirmation: "confirmed"
}>
let sends:
  | { readonly replies: Map<string, Reply>; readonly client: ReturnType<typeof fakeClient> }
  | undefined
const twoSessions = () => {
  const replies = new Map<string, Reply>()
  const chatFor = (id: string) => ({
    ...fakeChat().chat,
    prompt: () => {
      const reply: Reply = Promise.withResolvers()
      replies.set(id, reply)
      return reply.promise
    }
  })
  const chats = new Map([sessionId(1), sessionId(2)].map((id) => [id, chatFor(id)]))
  const client = fakeClient({
    projects: [project(1, { name: "kunkodo" })],
    sessions: [session(1, { title: "First" }), session(2, { title: "Second" })],
    calls: { session: (id) => chats.get(id) ?? fakeChat().chat }
  })
  sends = { replies, client }
  return (
    <App
      config={fakeHost().config}
      client={client.client}
      history={createMemoryHistory({ initialEntries: [`/sessions/${sessionId(1)}`] })}
    />
  )
}
const answer = (id: string) =>
  sends?.replies.get(id)?.resolve({
    messageId: `${id}-message` as UserMessageId,
    cursor: 11,
    confirmation: "confirmed"
  })

export const TwoSessionsSending = meta.story({
  render: twoSessions,
  async play({ canvas, userEvent }) {
    const open = async (title: string) => {
      await userEvent.click(canvas.getByRole("link", { name: new RegExp(title) }))
      await canvas.findByRole("heading", { name: title, level: 1 })
      return canvas.getByRole("textbox", { name: "Prompt" })
    }
    await canvas.findByRole("heading", { name: "First", level: 1 })
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "To the first{Enter}")
    await userEvent.type(await open("Second"), "To the second{Enter}")
    // The second's reply comes first: it settles the second alone.
    answer(sessionId(2))
    await waitFor(async () => expect(await open("Second")).toHaveValue(""))
    const first = await open("First")
    await expect(first).toHaveValue("To the first")
    await expect(canvas.getByRole("button", { name: "Sending…" })).toBeInTheDocument()
    answer(sessionId(1))
    await waitFor(() => expect(first).toHaveValue(""))
  }
})

export const ReplyAfterClosing = meta.story({
  render: twoSessions,
  async play({ canvas, userEvent }) {
    await canvas.findByRole("heading", { name: "First", level: 1 })
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "Late{Enter}")
    await userEvent.click(canvas.getByRole("link", { name: /Second/ }))
    await canvas.findByRole("heading", { name: "Second", level: 1 })
    // Closed elsewhere while its send waits; then the reply comes.
    sends?.client.putSession(session(1, { title: "First", closedAt: now }))
    answer(sessionId(1))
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
})
