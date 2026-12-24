import type {
  ChooseWorkflowVersion,
  EnableWorkflow,
  WorkflowAction,
  WorkflowActionState
} from "@kunkodo/client"
import { EnablementId, WorkflowBody, WorkflowId, WorkflowRequestError } from "@kunkodo/protocol"
import { createTransaction } from "@tanstack/react-db"
import { Schema } from "effect"
import { expect, fn, mocked, waitFor } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { App } from "../App.tsx"
import { appStory, loadedApp } from "../test/appStory.tsx"
import { workstream } from "../test/fakeCoordinator.ts"
import type { FakeClientOptions } from "../test/fakeClient.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { grace, team } from "../test/teamFixtures.ts"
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
    await expect(canvas.getByText(/The branch can be taken up to 2 times/)).toBeVisible()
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
    await userEvent.click(canvas.getByRole("button", { name: "Enable Check release version 1" }))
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
    await canvas.findAllByRole("button", { name: "Start run" })
    await expect((await canvas.findAllByText(/Confirmed\./))[0]!).toBeVisible()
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
    await expect(canvas.getByRole("button", { name: "Start run" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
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
    await expect(canvas.getByRole("button", { name: "Disable" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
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
    await userEvent.click(canvas.getByRole("button", { name: "Accept Check release version 2" }))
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
    await expect(
      canvas.getByRole("button", { name: "Accept Check release version 2" })
    ).toBeDisabled()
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
    await expect(canvas.getByRole("button", { name: "Start run" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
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
    await expect(
      canvas.getByRole("button", { name: "Enable Check release version 1" })
    ).toBeDisabled()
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
    await userEvent.click(canvas.getByRole("button", { name: "Enable Check release version 1" }))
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
    await expect(
      canvas.getByText("Accept Check release version 3", { exact: true })
    ).not.toBeVisible()
  }
)

export const SubscriptionRefused = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {
            enablements: [
              enablement({ syncError: "The Coordinator could not find the workstream." })
            ]
          },
          updated
        )
    }
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByText("Review version 2"))
  }
})

SubscriptionRefused.test(
  "Explains the refusal and leaves only Disable available",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByRole("button", { name: "Start run" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("button", { name: /^Accept/ })).toBeDisabled()
    await expect(canvas.getByRole("button", { name: /^Decline/ })).toBeDisabled()
    await expect(canvas.getByRole("button", { name: "Disable" })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByText(/could not find the workstream/)).toHaveTextContent(
      /isn’t running/
    )
  }
)

Enable.test(
  "Keeps the workflow under review when a workflow is saved",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const app = loadedApp(loaded)
    const other = WorkflowId.make("01a28007-0000-7000-8000-000000000002")
    app.coordinator.append({
      type: "workflow_version",
      workflow: { ...original.workflow, id: other, name: "Audit release" },
      version: { ...original.version, workflowId: other }
    })
    await canvas.findByRole("option", { name: "Audit release" })
    await expect(canvas.getByLabelText("Workflow", { exact: true })).toHaveValue(workflowId)
    await expect(canvas.getByLabelText("Workstream", { exact: true })).toHaveValue(
      workflowWorkstream.id
    )
    await userEvent.click(canvas.getByRole("button", { name: "Enable Check release version 1" }))
    await expect(app.client.workflows.enable).toHaveBeenCalledWith(enableInput)
  }
)

EnableUnconfirmed.test(
  "Keeps keyboard focus in the enablements when dismissing a request",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    canvas.getByRole("button", { name: "Dismiss" }).focus()
    await userEvent.keyboard("{Enter}")
    await expect(canvas.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument()
    await expect(
      canvas.getByRole("region", { name: "Enabled on this Agent Manager" })
    ).toHaveFocus()
  }
)

VersionOffer.test(
  "Keeps keyboard focus in the enablements when a reviewed offer is replaced",
  noSnapshot,
  async ({ canvas, loaded }) => {
    canvas.getByRole("button", { name: /^Accept/ }).focus()
    const latest = updated[1]!
    loadedApp(loaded).coordinator.append({
      type: "workflow_version",
      workflow: { ...latest.workflow, latestVersion: 3 },
      version: { ...latest.version, version: 3 }
    })
    await canvas.findByText("Review version 3")
    await expect(canvas.getByRole("button", { name: "Disable" })).toHaveFocus()
  }
)

VersionDetails.test(
  "Shows that no workstream has enabled the selected workflow",
  noSnapshot,
  async ({ canvas }) => {
    await canvas.findByText("No workstreams currently have this workflow enabled.")
  }
)

VersionOffer.test(
  "Omits the write consent for an offer without writes",
  noSnapshot,
  async ({ canvas }) => {
    await expect(
      canvas.getByRole("button", { name: "Accept Check release version 2" })
    ).toBeVisible()
    await expect(canvas.queryByText(/Accepting Check release.*write token/)).not.toBeInTheDocument()
  }
)

VersionOffer.test(
  "Explains the host-specific write tokens before accepting",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () =>
          clientOptions({ enablements: [enablement()] }, [
            original,
            ...workflowVersions([
              {
                name: "Check release",
                trigger: { type: "manual" },
                steps: [
                  { ...agentStep, prompt: "Check release notes and migration instructions." },
                  writeStep
                ]
              }
            ]).map((row) => ({
              workflow: { ...row.workflow, latestVersion: 2 },
              version: { ...row.version, version: 2 }
            }))
          ])
      }
    }
  },
  async ({ canvas }) => {
    await expect(
      canvas.getByText(/Accepting Check release.*the write token for each host/)
    ).toBeVisible()
  }
)

export const UnvouchedVersion = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({}, [
          {
            ...original,
            version: {
              ...original.version,
              session: { ...original.version.session, unvouchedEvent: true }
            }
          }
        ])
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/doesn’t vouch for/)
  }
})

export const StepUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {},
          workflowVersions([
            {
              name: "Check release",
              trigger: { type: "manual" },
              steps: [{ type: "unknown", raw: { type: "wait", id: "pause" } }]
            }
          ])
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Step unavailable (wait).")
  }
})

export const NoWorkstreamToEnable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => ({
        ...clientOptions(),
        coordinator: { workflowVersions: library }
      })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("There are no workstreams available for this workflow.")
  }
})

export const NoRegisteredProject = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => ({ ...clientOptions(), projects: [] }) } },
  play: async ({ canvas }) => {
    await canvas.findByText("Register a project on this Agent Manager before enabling a workflow.")
  }
})

export const RequestNotSent = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => clientOptions({ enablements: [enablement()] }) } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Start run" }))
    await canvas.findByText(/The request could not be sent/)
  }
})

export const RunsWithoutLibrary = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => clientOptions({ runs: [workflowRun()] }, []) } },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "Check release · Version 1" })
  }
})

export const StartUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [{ ...startAction, status: "sent-but-unconfirmed" }]
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/hasn’t confirmed what happened/)
  }
})

export const StartFailed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({
          enablements: [enablement()],
          actions: [
            {
              ...startAction,
              status: "failed",
              cause: new WorkflowRequestError({
                message: "The workflow version could not be loaded."
              })
            }
          ]
        })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/workflow version could not be loaded/)
  }
})

const decline = {
  type: "choose-version",
  input: { enablementId, expectedVersion: 1, version: 2, accept: false },
  key: "decline-release"
} as const

export const DecliningVersion = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {
            enablements: [enablement()],
            actions: [{ ...decline, status: "sending" }]
          },
          updated
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Waiting for confirmation/)
  }
})

export const VersionChoiceUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {
            enablements: [enablement()],
            actions: [{ ...decline, status: "sent-but-unconfirmed" }]
          },
          updated
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/hasn’t confirmed what happened/)
  }
})

export const VersionChoiceFailed = meta.story({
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
                ...decline,
                status: "failed",
                cause: new WorkflowRequestError({
                  message: "The workflow’s enabled version has changed."
                })
              }
            ]
          },
          updated
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/enabled version has changed/)
  }
})

export const EveryWriteAction = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {},
          workflowVersions([
            {
              name: "Check release",
              trigger: { type: "decisions_written" },
              steps: [
                { ...agentStep, model: "gpt-5.5-codex" },
                { ...agentStep, id: "continue", session: "continue", prompt: "Record the result." },
                {
                  id: "say",
                  type: "write",
                  target: { type: "address", url: "https://github.com/kunkodo/kunkodo/issues/33" },
                  action: { type: "comment", text: "The release notes were checked." }
                },
                {
                  id: "label",
                  type: "write",
                  target: { type: "address", url: "https://github.com/kunkodo/kunkodo/issues/33" },
                  action: { type: "labels", add: ["checked"], remove: ["needs-check"] }
                },
                {
                  id: "close",
                  type: "write",
                  target: { type: "address", url: "https://github.com/kunkodo/kunkodo/issues/33" },
                  action: { type: "state", state: "closed" }
                },
                {
                  id: "reopen",
                  type: "write",
                  target: { type: "address", url: "https://github.com/kunkodo/kunkodo/issues/33" },
                  action: { type: "state", state: "open" }
                },
                {
                  id: "move",
                  type: "write",
                  target: { type: "address", url: "https://release.atlassian.net/browse/REL-7" },
                  action: { type: "jira_transition", status: "Done" }
                }
              ]
            }
          ])
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Outside writes")
  }
})

export const TriggerItemWrite = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {},
          workflowVersions([
            {
              name: "Check release",
              trigger: { type: "event", kinds: ["forge_comment_added"] },
              steps: [
                {
                  ...writeStep,
                  target: { type: "trigger_item" },
                  action: { type: "comment", text: "The release notes were checked." }
                }
              ]
            }
          ])
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("The release notes were checked.")
  }
})

VersionDetails.test(
  "Describes the limit as a cap on taking the branch",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByText(/The branch can be taken up to 2 times/)).toBeVisible()
  }
)

export const UnavailableWorkflowForms = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {},
          workflowVersions([
            {
              name: "Check release",
              trigger: { type: "unknown", raw: { type: "scheduled" } },
              steps: [
                agentStep,
                {
                  id: "write",
                  type: "write",
                  action: { type: "unknown", raw: { type: "merge" } },
                  target: { type: "unknown", raw: { type: "search" } }
                },
                {
                  id: "branch",
                  type: "branch",
                  when: { step: "check", field: "ended", equals: "failed" },
                  goto: { type: "unknown", raw: { type: "pause" } }
                }
              ]
            }
          ])
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Trigger unavailable \(scheduled\)/)
    await expect(
      canvas.getAllByText(/Write action unavailable \(merge\) · an unavailable target \(search\)/)
    ).toHaveLength(2)
    await expect(canvas.getByText(/go to an unavailable target \(pause\)/)).toBeVisible()
  }
})

// As the app reads what a later version of Kunkodo saved.
const laterVersion = (fields: object = {}) => ({
  ...original.version,
  body: Schema.decodeUnknownSync(WorkflowBody)({
    type: "data",
    definition: {
      name: "Check release",
      trigger: { type: "event", kinds: ["forge_comment_added"], onlyVouched: true },
      steps: [agentStep, { ...agentStep, id: "pause", type: "wait" }],
      ...fields
    }
  })
})

StepUnavailable.test(
  "Shows a known kind with an unknown setting as unavailable, and cannot enable it",
  {
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => clientOptions({}, [{ ...original, version: laterVersion() }])
      }
    }
  },
  async ({ canvas }) => {
    await expect(canvas.getByText(/Trigger unavailable \(event\)/)).toBeVisible()
    await expect(
      canvas.getByText(/This version uses features Kunkodo can’t show. Update Kunkodo/)
    ).toBeVisible()
    await expect(
      canvas.getByRole("button", { name: "Enable Check release version 1" })
    ).toBeDisabled()
  }
)

const auditId = WorkflowId.make("01a28007-0000-7000-8000-000000000002")
const withAudit = [
  {
    workflow: { ...original.workflow, id: auditId, name: "Audit release" },
    version: { ...original.version, workflowId: auditId }
  },
  ...library
]

export const DefinitionSettingsUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions({}, [
          { ...original, version: laterVersion({ concurrency: 1, trigger: { type: "manual" } }) }
        ])
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Definition unavailable \(it has settings this version of Kunkodo/)
    await expect(
      canvas.getByRole("button", { name: "Enable Check release version 1" })
    ).toBeDisabled()
  }
})

export const SelectedWorkflowMissing = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => clientOptions({}, withAudit) } },
  play: async ({ canvas, loaded, userEvent }) => {
    const select = await canvas.findByLabelText("Workflow", { exact: true })
    await userEvent.selectOptions(select, workflowId)
    await expect(select).toHaveValue(workflowId)
    const collection = loadedApp(loaded).client.coordinator.workflowVersions
    const transaction = createTransaction({ autoCommit: false, mutationFn: async () => {} })
    transaction.mutate(() => collection.delete(`${workflowId}:1`))
    await canvas.findByText(/selected workflow is no longer in the library/)
  }
})

Enable.test(
  "Keeps the version under review when its workflow leaves the library and returns",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const { coordinator, client } = loadedApp(loaded)
    coordinator.append({ type: "workflow_version", ...updated[1]! })
    coordinator.append({ type: "workflow_version", ...withAudit[0]! })
    await canvas.findByRole("option", { name: "Version 2" })
    const workflow = canvas.getByLabelText("Workflow", { exact: true })
    const version = () => canvas.getByLabelText("Version", { exact: true })
    await expect(version()).toHaveValue("1")
    const collection = client.coordinator.workflowVersions
    const transaction = createTransaction({ autoCommit: false, mutationFn: async () => {} })
    transaction.mutate(() => collection.delete([`${workflowId}:1`, `${workflowId}:2`]))
    try {
      await canvas.findByText(/selected workflow is no longer in the library/)
    } finally {
      transaction.rollback()
    }
    await canvas.findByRole("option", { name: "Version 2" })
    await expect(version()).toHaveValue("1")
    // Another workflow has a choice of its own.
    await userEvent.selectOptions(workflow, auditId)
    await userEvent.selectOptions(workflow, workflowId)
    await expect(version()).toHaveValue("1")
    await userEvent.selectOptions(version(), "2")
    await expect(version()).toHaveValue("2")
  }
)

Enable.test(
  "Restores a missing workflow unless the engineer chooses another",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const { coordinator, client } = loadedApp(loaded)
    coordinator.append({ ...withAudit[0]!, type: "workflow_version" })
    await canvas.findByRole("option", { name: "Audit release" })
    const collection = client.coordinator.workflowVersions
    const remove = () => {
      const transaction = createTransaction({ autoCommit: false, mutationFn: async () => {} })
      transaction.mutate(() => collection.delete(`${workflowId}:1`))
      return transaction
    }
    const first = remove()
    try {
      await canvas.findByText(/selected workflow is no longer in the library/)
    } finally {
      first.rollback()
    }
    await canvas.findByRole("option", { name: "Check release" })
    const select = canvas.getByLabelText("Workflow", { exact: true })
    await expect(select).toHaveValue(workflowId)
    const second = remove()
    try {
      await canvas.findByText(/selected workflow is no longer in the library/)
      await userEvent.selectOptions(select, auditId)
    } finally {
      second.rollback()
    }
    await canvas.findByRole("option", { name: "Check release" })
    await expect(select).toHaveValue(auditId)
  }
)

Enable.test(
  "Names the current workflow and the version’s saved name after a rename",
  noSnapshot,
  async ({ canvas, loaded }) => {
    const latest = updated[1]!
    loadedApp(loaded).coordinator.append({
      type: "workflow_version",
      workflow: { ...latest.workflow, name: "Release audit" },
      version: latest.version
    })
    await canvas.findByRole("option", { name: "Release audit" })
    await expect(canvas.getByLabelText("Version", { exact: true })).toHaveValue("1")
    await expect(
      canvas.getByRole("button", {
        name: "Enable Release audit version 1 (saved as “Check release”)"
      })
    ).toBeVisible()
  }
)

Enable.test(
  "Omits write consent for a version without write steps",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.queryByText(/make the outside writes listed above/)).not.toBeInTheDocument()
  }
)

TriggerItemWrite.test(
  "Explains the host-specific write tokens before enabling",
  noSnapshot,
  async ({ canvas }) => {
    await expect(
      canvas.getByText(/Enabling Check release.*the write token for each host/)
    ).toBeVisible()
  }
)

const billing = workstream(8, { title: "Billing" })
const billingEnablement = EnablementId.make("01a28008-0000-7000-8000-000000000002")

Enabled.test(
  "Returns focus to the lower enablement after dismissing its feedback",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        client: () => ({
          ...clientOptions({
            enablements: [
              enablement(),
              enablement({ id: billingEnablement, workstreamId: billing.id, cursor: 2 })
            ],
            actions: [
              { ...startAction, status: "confirmed" },
              {
                ...startAction,
                key: "billing-start",
                input: { enablementId: billingEnablement },
                status: "confirmed"
              }
            ]
          }),
          coordinator: { workstreams: [workflowWorkstream, billing], workflowVersions: library }
        })
      }
    }
  },
  async ({ canvas, userEvent }) => {
    canvas.getAllByRole("button", { name: "Dismiss" })[1]!.focus()
    await userEvent.keyboard("{Enter}")
    await expect(canvas.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1)
    await expect(canvas.getAllByRole("button", { name: "Disable" })[1]!).toHaveFocus()
  }
)

Enabled.test(
  "Start and Disable keep keyboard focus while sending",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const app = loadedApp(loaded)
    const sending = (action: WorkflowAction) => async () => {
      const state = { ...action, key: "keyboard-request", status: "sending" } as const
      app.setWorkflowActions([state])
      return state
    }
    mocked(app.client.workflows.startRun).mockImplementation(
      sending({ type: "start", input: { enablementId } })
    )
    mocked(app.client.workflows.disable).mockImplementation(
      sending({ type: "disable", input: { enablementId } })
    )
    const focused = new Map<string, boolean>()
    for (const name of ["Start run", "Disable"]) {
      const button = canvas.getByRole("button", { name })
      button.focus()
      await userEvent.keyboard("{Enter}")
      await canvas.findByText(/Waiting for confirmation/)
      focused.set(name, button === document.activeElement)
      app.setWorkflowActions([])
      await waitFor(() =>
        expect(canvas.queryByText(/Waiting for confirmation/)).not.toBeInTheDocument()
      )
    }
    await expect(Object.fromEntries(focused)).toEqual({ "Start run": true, Disable: true })
  }
)

/** A version a teammate's agent wrote: whose it was, before anyone enables it. */
export const WrittenForATeammate = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const options = clientOptions(
          {},
          library.map(({ workflow, version }) => ({
            workflow,
            // Under the name she had then.
            version: { ...version, member: { id: grace.id, name: "Grace" } }
          }))
        )
        return { ...options, coordinator: { ...options.coordinator, team } }
      }
    }
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/^Written by Codex for/)).toHaveTextContent(
      "Written by Codex for Grace Hopper (was Grace)."
    )
  }
})
