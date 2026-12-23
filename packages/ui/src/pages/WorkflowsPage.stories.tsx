import type { ChooseWorkflowVersion, EnableWorkflow, WorkflowActionState } from "@kunkodo/client"
import { WorkflowRequestError } from "@kunkodo/protocol"
import { expect, fn } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { App } from "../App.tsx"
import { appStory, loadedApp } from "../test/appStory.tsx"
import type { FakeClientOptions } from "../test/fakeClient.ts"
import { noSnapshot } from "../test/storyTest.ts"
import {
  agentStep,
  enablement,
  enablementId,
  workflowId,
  workflowProject,
  workflowRun,
  workflowVersions,
  workflowWorkstream,
  writeStep
} from "../test/workflowFixtures.ts"

const meta = preview.meta({ component: App, parameters: { layout: "fullscreen" } })
const path = "/workflows"

const library = workflowVersions()
const original = library[0]!
const updated = workflowVersions([
  { name: "Check release", trigger: { type: "manual" }, steps: [agentStep] },
  {
    name: "Check release",
    trigger: { type: "manual" },
    steps: [{ ...agentStep, prompt: "Check release notes and migration instructions." }]
  }
])

const clientOptions = (
  workflows: FakeClientOptions["workflows"] = {},
  versions = library
): FakeClientOptions => ({
  projects: [workflowProject],
  coordinator: { workstreams: [workflowWorkstream], workflowVersions: versions },
  workflows
})

const enableInput = {
  workflowId,
  workstreamId: workflowWorkstream.id,
  projectId: workflowProject.id,
  version: 1
}

export const Empty = meta.story({
  ...appStory,
  parameters: { app: { path } },
  play: async ({ canvas }) => {
    await canvas.findByText(/No workflows have been saved/)
  }
})

export const Loading = meta.story({
  ...appStory,
  parameters: {
    app: { path, client: () => ({ coordinator: { connection: { status: "connecting" } } }) }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Workflows" })
  }
})

export const LibraryOffline = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => ({ coordinator: { connection: { status: "retrying" } } })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Workflows" })
  }
})

export const EnablementUnavailable = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => clientOptions({ enablementStatus: "missing" }) } },
  play: async ({ canvas }) => {
    await canvas.findByText("Workflow enablements are unavailable from this Agent Manager.")
  }
})

export const VersionDetails = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({}, [
          original,
          ...workflowVersions([
            {
              name: "Check release",
              trigger: { type: "event", kinds: ["forge_comment_added"] },
              steps: [
                agentStep,
                {
                  type: "branch",
                  id: "retry",
                  when: { step: "check", field: "ended", equals: "failed" },
                  goto: "check",
                  cap: 2
                },
                writeStep,
                {
                  type: "branch",
                  id: "finish",
                  when: { step: "report", field: "outcome", equals: "done" },
                  goto: { type: "end" }
                }
              ]
            }
          ]).map((row) => ({
            workflow: { ...row.workflow, latestVersion: 2 },
            version: { ...row.version, version: 2 }
          }))
        ])
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Outside writes")
    await expect(canvas.getByLabelText("Version", { exact: true })).toHaveValue("2")
    await expect(
      canvas.getByText("Loop cap · 2. The run fails when the cap is reached.")
    ).toBeVisible()
  }
})

VersionDetails.test(
  "Shows the selected saved version",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.selectOptions(canvas.getByLabelText("Version", { exact: true }), "1")
    await expect(canvas.getByText("There are no write steps in this version.")).toBeVisible()
  }
)

export const Enable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          calls: {
            enable: fn(
              async (input: EnableWorkflow) =>
                ({
                  type: "enable",
                  input,
                  key: "save-release",
                  status: "sending"
                }) as const
            )
          }
        })
    }
  },
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole("option", { name: "Release readiness" })
    await userEvent.selectOptions(
      canvas.getByLabelText("Workstream", { exact: true }),
      workflowWorkstream.id
    )
    await userEvent.selectOptions(
      canvas.getByLabelText("Project", { exact: true }),
      workflowProject.id
    )
  }
})

Enable.test(
  "Submits the version, workstream and project",
  noSnapshot,
  async ({ canvas, userEvent, loaded }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Enable version 1" }))
    await expect(loadedApp(loaded).client.workflows.enable).toHaveBeenCalledWith(enableInput)
  }
)

const enableAction = { type: "enable", key: "save-release", input: enableInput } as const

export const Enabling = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => clientOptions({ actions: [{ ...enableAction, status: "sending" }] })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Waiting for confirmation/)
  }
})

export const Enabled = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [{ ...enableAction, status: "confirmed" }],
          calls: {
            startRun: fn(
              async () =>
                ({
                  type: "start",
                  key: "release-start",
                  input: { enablementId },
                  status: "sending"
                }) as const
            ),
            disable: fn(
              async () =>
                ({
                  type: "disable",
                  key: "disable-release",
                  input: { enablementId },
                  status: "sending"
                }) as const
            )
          }
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("button", { name: "Start run" })
    await expect(canvas.getByText(/Confirmed\./)).toBeVisible()
  }
})

Enabled.test(
  "Starts manually and disables the selected enablement",
  noSnapshot,
  async ({ canvas, userEvent, loaded }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Start run" }))
    await userEvent.click(canvas.getByRole("button", { name: "Disable" }))
    const { workflows } = loadedApp(loaded).client
    await expect(workflows.startRun).toHaveBeenCalledWith(enablementId)
    await expect(workflows.disable).toHaveBeenCalledWith(enablementId)
  }
)

export const EnableUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          actions: [{ ...enableAction, status: "sent-but-unconfirmed" }],
          calls: { retry: fn(async () => ({ ...enableAction, status: "sending" }) as const) }
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/hasn’t confirmed what happened/)
  }
})

EnableUnconfirmed.test(
  "Retries the saved key after choosing another version, then dismisses it",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () =>
          clientOptions(
            {
              actions: [{ ...enableAction, status: "sent-but-unconfirmed" }],
              calls: { retry: fn(async () => ({ ...enableAction, status: "sending" }) as const) }
            },
            updated
          )
      }
    }
  },
  async ({ canvas, userEvent, loaded }) => {
    await userEvent.selectOptions(canvas.getByLabelText("Version", { exact: true }), "2")
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(loadedApp(loaded).client.workflows.retry).toHaveBeenCalledWith(enableAction.key)
    await userEvent.click(canvas.getByRole("button", { name: "Dismiss" }))
    await expect(canvas.queryByText(/hasn’t confirmed what happened/)).not.toBeInTheDocument()
  }
)

export const EnableFailed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          actions: [
            {
              ...enableAction,
              status: "failed",
              cause: new WorkflowRequestError({
                message: "The project was removed from this Agent Manager."
              })
            }
          ]
        })
    }
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "The project was removed from this Agent Manager."
    )
  }
})

export const Disabling = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [
            { type: "disable", input: { enablementId }, key: "disable-release", status: "sending" }
          ]
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Version 1 · Disabled")
    await expect(canvas.getByRole("button", { name: "Start run" })).toBeDisabled()
  }
})

export const DisableUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [
            {
              type: "disable",
              input: { enablementId },
              key: "disable-release",
              status: "sent-but-unconfirmed"
            }
          ]
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Version 1 · Enabled")
    await expect(canvas.getByRole("button", { name: "Disable" })).toBeDisabled()
  }
})

const offerClient = (syncing = false) =>
  clientOptions(
    {
      enablements: [enablement({ syncing })],
      calls: {
        chooseVersion: fn(
          async (input: ChooseWorkflowVersion) =>
            ({
              type: "choose-version",
              input,
              key: "choose-release",
              status: "sending"
            }) as const
        )
      }
    },
    updated
  )

export const VersionOffer = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => offerClient() } },
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("Review version 2")
    await userEvent.selectOptions(canvas.getByLabelText("Version"), "1")
    await userEvent.click(canvas.getByText("Review version 2"))
    await expect(
      canvas.getByText("Check release notes and migration instructions.", { exact: true })
    ).toBeVisible()
  }
})

VersionOffer.test(
  "Accepts or declines the reviewed version against the enabled version",
  noSnapshot,
  async ({ canvas, userEvent, loaded }) => {
    const { workflows } = loadedApp(loaded).client
    await userEvent.click(canvas.getByRole("button", { name: "Accept version 2" }))
    await userEvent.click(canvas.getByRole("button", { name: "Decline version 2" }))
    await expect(workflows.chooseVersion).toHaveBeenNthCalledWith(1, {
      enablementId,
      expectedVersion: 1,
      version: 2,
      accept: true
    })
    await expect(workflows.chooseVersion).toHaveBeenNthCalledWith(2, {
      enablementId,
      expectedVersion: 1,
      version: 2,
      accept: false
    })
  }
)

export const Syncing = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => offerClient(true) } },
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("Review version 2")
    await userEvent.selectOptions(canvas.getByLabelText("Version"), "1")
    await userEvent.click(canvas.getByText("Review version 2"))
    await expect(canvas.getByRole("button", { name: "Accept version 2" })).toBeDisabled()
    await expect(canvas.getByRole("button", { name: "Decline version 2" })).toBeDisabled()
  }
})

const startAction = {
  type: "start",
  input: { enablementId },
  key: "release-start"
} as const satisfies Pick<WorkflowActionState, "type" | "input" | "key">

export const Starting = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [{ ...startAction, status: "sending" }]
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Waiting for confirmation/)
    await expect(canvas.getByRole("button", { name: "Start run" })).toBeDisabled()
  }
})

export const Started = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [{ ...startAction, status: "confirmed" }],
          runs: [workflowRun()]
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "Open run" })
  }
})

Started.test(
  "Opens a start confirmed by the feed without a receipt",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("link", { name: "Open run" }))
    await canvas.findByRole("heading", { name: "Running · Open" })
  }
)

export const AcceptingVersion = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {
            enablements: [enablement()],
            actions: [
              {
                type: "choose-version",
                input: { enablementId, expectedVersion: 1, version: 2, accept: true },
                key: "choose-release",
                status: "sending"
              }
            ]
          },
          updated
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Version 2 · Enabled")
    await canvas.findByText(/Waiting for confirmation/)
  }
})

export const DefinitionUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({}, [
          {
            ...original,
            version: { ...original.version, body: { type: "unknown", raw: { type: "code" } } }
          }
        ])
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Definition unavailable (code).")
    await expect(canvas.getByRole("button", { name: "Enable version 1" })).toBeDisabled()
  }
})

Enable.test(
  "Keeps the reviewed version selected when another is saved",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const latest = updated[1]!
    const app = loadedApp(loaded)
    app.coordinator.append({ type: "workflow_version", ...latest })
    await canvas.findByRole("option", { name: "Version 2" })
    await expect(canvas.getByLabelText("Version", { exact: true })).toHaveValue("1")
    await userEvent.click(canvas.getByRole("button", { name: "Enable version 1" }))
    await expect(app.client.workflows.enable).toHaveBeenCalledWith(enableInput)
  }
)

VersionOffer.test(
  "Closes the review of a superseded offer",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const latest = updated[1]!
    loadedApp(loaded).coordinator.append({
      type: "workflow_version",
      workflow: { ...latest.workflow, latestVersion: 3 },
      version: { ...latest.version, version: 3 }
    })
    const summary = await canvas.findByText("Review version 3")
    await expect(summary.parentElement).not.toHaveAttribute("open")
    await expect(canvas.getByText("Accept version 3", { exact: true })).not.toBeVisible()
  }
)
