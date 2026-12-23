import type { IntegrationAction } from "@kunkodo/client"
import { useState } from "react"
import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { IntegrationsSection, type IntegrationsSectionProps } from "./IntegrationsSection.tsx"

const empty = { integrations: [], hostsWithoutToken: [] }
const github = { provider: "github", host: "github.com", login: "release-engineer" } as const

const meta = preview.meta({
  component: IntegrationsSection,
  args: {
    writes: true,
    state: { status: "ready", snapshot: empty },
    pending: [],
    onSetToken: fn(async () => ({ integration: github })),
    onRemoveToken: fn(async () => {}),
    onReload: fn()
  },
  decorators: [
    (Story) => (
      <main className="max-w-xl p-4">
        <Story />
      </main>
    )
  ]
})

export const WriteTokensEmpty = meta.story({})
export const WriteTokensLoading = meta.story({ args: { state: { status: "loading" } } })
export const WriteTokensOffline = meta.story({
  args: {
    state: { status: "loading", snapshot: empty },
    unavailable: "Not connected to the Agent Manager."
  }
})
export const WriteTokensUnavailable = meta.story({ args: { state: { status: "failed" } } })
export const WriteTokenAccount = meta.story({
  args: { state: { status: "ready", snapshot: { ...empty, integrations: [github] } } }
})
export const WriteTokenRemoving = meta.story({
  args: {
    state: { status: "ready", snapshot: { ...empty, integrations: [github] } },
    pending: [{ provider: github.provider, host: github.host, type: "remove-token" }]
  }
})

export const GiteaWriteToken = meta.story({
  play: async ({ canvas, userEvent }) => {
    const host = canvas.getByLabelText("Host", { exact: true })
    await userEvent.clear(host)
    await userEvent.type(host, "git.example.com")
    await canvas.findByText("write:issue", { exact: true })
  }
})

export const JiraWriteToken = meta.story({
  play: async ({ canvas, userEvent }) => {
    const host = canvas.getByLabelText("Host", { exact: true })
    await userEvent.clear(host)
    await userEvent.type(host, "release.atlassian.net")
    await canvas.findByText("read:jira-user", { exact: true })
  }
})

JiraWriteToken.test(
  "asks for no cloudId, which only the site itself can give",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.queryByLabelText(/cloudId/i)).toBeNull()
  }
)

export const JiraSiteUnconfirmed = meta.story({
  args: {
    onSetToken: fn(async () => {
      throw { _tag: "IntegrationActionFailed", outcome: "rejected", problem: "cloud_id_unverified" }
    })
  },
  play: async ({ canvas, userEvent }) => {
    const host = canvas.getByLabelText("Host", { exact: true })
    await userEvent.clear(host)
    await userEvent.type(host, "release.atlassian.net")
    await userEvent.type(canvas.getByLabelText("Email", { exact: true }), "ada@example.com")
    await userEvent.type(canvas.getByLabelText("API token", { exact: true }), "test-token")
    await userEvent.click(canvas.getByRole("button", { name: "Save token" }))
    await canvas.findByText(/release.atlassian.net did not confirm which Jira site it is/)
  }
})

const Saving = (args: IntegrationsSectionProps) => {
  const [pending, setPending] = useState<readonly IntegrationAction[]>([])
  return (
    <IntegrationsSection
      {...args}
      pending={pending}
      onSetToken={async (input) => {
        setPending([{ provider: input.provider, host: input.host, type: "set-token" }])
        try {
          return await args.onSetToken(input)
        } finally {
          setPending([])
        }
      }}
    />
  )
}

export const WriteTokenSaving = meta.story({
  args: { onSetToken: fn(() => new Promise<never>(() => {})) },
  render: (args) => <Saving {...args} />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByLabelText("Token", { exact: true }), "test-token")
    await userEvent.click(canvas.getByRole("button", { name: "Save token" }))
    await canvas.findByRole("button", { name: "Checking the token…" })
  }
})

WriteTokenSaving.test(
  "Clears the secret on send and disables another change for the host",
  noSnapshot,
  async ({ canvas, args }) => {
    await expect(canvas.getByLabelText("Token", { exact: true })).toHaveValue("")
    await expect(canvas.getByRole("button", { name: "Checking the token…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(args.onSetToken).toHaveBeenCalledTimes(1)
  }
)

export const WriteTokenSaved = meta.story({
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByLabelText("Token", { exact: true }), "test-token")
    await userEvent.click(canvas.getByRole("button", { name: "Save token" }))
    await canvas.findByText("Saved. Kunkodo writes to github.com as release-engineer.")
  }
})

export const WriteTokenUnconfirmed = meta.story({
  args: {
    onSetToken: fn(async () => {
      throw new Error("Lost reply")
    })
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByLabelText("Token", { exact: true }), "test-token")
    await userEvent.click(canvas.getByRole("button", { name: "Save token" }))
    await canvas.findByText(/No reply came from the Agent Manager/)
  }
})

export const WriteTokenRefused = meta.story({
  args: {
    onSetToken: fn(async () => {
      throw { _tag: "IntegrationActionFailed", outcome: "rejected", problem: "refused" }
    })
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByLabelText("Token", { exact: true }), "test-token")
    await userEvent.click(canvas.getByRole("button", { name: "Save token" }))
    await canvas.findByText(/GitHub did not accept the token/)
  }
})

GiteaWriteToken.test(
  "Explains what workflows can write on the host",
  noSnapshot,
  async ({ canvas }) => {
    await expect(
      canvas.getByText(/Workflows can write to pull requests and issues on this Gitea/)
    ).toBeVisible()
  }
)
