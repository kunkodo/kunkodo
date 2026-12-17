import type { UserMessageId } from "@kunkodo/protocol"
import { useState } from "react"
import { createMemoryHistory } from "@tanstack/react-router"
import { expect, waitFor } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { App } from "../App.tsx"
import { permission, stamp } from "../test/chatFixtures.ts"
import { fakeChat, fakeClient, fakeHost } from "../test/fakeClient.ts"
import { now, project, session, sessionId } from "../test/fixtures.ts"
import { SessionView } from "./SessionPage.tsx"

const meta = preview.meta({
  component: SessionView,
  parameters: { layout: "fullscreen" },
  args: { ready: true }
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
    await userEvent.click(canvas.getByRole("button", { name: "Mode: default" }))
    const mode = await canvas.findByRole("combobox", { name: "New mode" })
    await userEvent.selectOptions(mode, "acceptEdits")
    await expect(canvas.getByText("Accept edits loosens permissions")).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Mode: Ask" })).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await expect(await canvas.findByRole("button", { name: "Mode: Accept edits" })).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Rename" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Session name" }), " now")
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
    await expect(canvas.getByRole("textbox", { name: "Message" })).toBeDisabled()
    await expect(canvas.getByText("This session is closed.")).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Remove worktree" }))
    await userEvent.click(canvas.getByRole("button", { name: "Remove checkout" }))
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "This worktree is still registered as a project."
    )
  }
})

export const Missing = meta.story({})
export const Loading = meta.story({ args: { ready: false } })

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
    await expect(canvas.getByRole("textbox", { name: "Message" })).toBeEnabled()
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
        history: 1,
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
                history: 1,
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
              position: { history: 1, cursor: 5, inFlight: [], status: { plans: {} } }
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
      expect(canvas.getByRole("button", { name: "Cancel turn and queue" })).toBeVisible()
    )
    await userEvent.click(canvas.getByRole("button", { name: "Replay ahead of list" }))
    await expect(canvas.getByText("Reconnecting to the transcript…")).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Model: opus" })).toBeVisible()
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
