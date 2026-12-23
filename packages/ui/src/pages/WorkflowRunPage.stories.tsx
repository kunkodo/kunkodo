import type { WorkflowRunRow } from "@kunkodo/client"
import { WorkflowRequestError, type WorkflowPointerBody } from "@kunkodo/protocol"
import { expect, fn, mocked } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { App } from "../App.tsx"
import { appStory, loadedApp } from "../test/appStory.tsx"
import { entryId, workstream, workstreamId } from "../test/fakeCoordinator.ts"
import { now, session, sessionId } from "../test/fixtures.ts"
import { unvouchedComment } from "../test/forgeFixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import {
  agentStep,
  runId,
  workflowPointer,
  workflowProject,
  workflowRun,
  workflowVersions,
  workflowWorkstream,
  writeStep
} from "../test/workflowFixtures.ts"

const meta = preview.meta({ component: App, parameters: { layout: "fullscreen" } })
const path = `/workflows/runs/${runId}`
const started = { runId, stepId: "check", iteration: 0, startedAt: now }
const withStep = (state: string = "running", fields: Partial<WorkflowRunRow> = {}) =>
  workflowRun({
    state,
    currentStep: started,
    steps: [
      { ...started, type: "agent", state, sessionId: sessionId(1), result: null, endedAt: null }
    ],
    ...fields
  })

const onCancel = () =>
  fn(async () => ({
    type: "cancel" as const,
    input: { runId },
    key: "cancel-release",
    status: "sending" as const
  }))

const reading = (run: WorkflowRunRow, writes = false) => ({
  projects: [workflowProject],
  sessions: [session(1, { workflow: started })],
  workflows: { runs: [run], calls: { cancelRun: onCancel() } },
  coordinator: {
    workflowVersions: workflowVersions([
      {
        name: "Check release",
        trigger: { type: "manual" },
        steps: writes ? [agentStep, writeStep] : [agentStep]
      }
    ]),
    workstreams: [workflowWorkstream],
    entries: writes ? [workflowPointer] : []
  }
})

export const RunLoading = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => ({ workflows: { runStatus: "connecting" } }) } },
  play: async ({ canvas }) => {
    await canvas.findByText(/finish loading workflow runs/)
  }
})

export const RunUnavailable = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => ({ workflows: { runStatus: "missing" } }) } },
  play: async ({ canvas }) => {
    await canvas.findByText(/Workflow runs are unavailable/)
  }
})

export const RunMissing = meta.story({
  ...appStory,
  parameters: { app: { path } },
  play: async ({ canvas }) => {
    await canvas.findByText(/no record of this run/)
  }
})

export const RunOffline = meta.story({
  ...appStory,
  parameters: {
    app: { path, client: () => ({ ...reading(withStep()), connection: { status: "retrying" } }) }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Showing the run as last read/)
    await expect(canvas.getByRole("button", { name: "Cancel run" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

export const RunStarting = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => reading(workflowRun({ state: "starting" })) } },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Starting · Open" })
    await canvas.findByText("Not started")
  }
})

export const RunRunning = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => reading(withStep()) } },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "Open session" })
  }
})

RunRunning.test(
  "Requests cancellation for this run",
  noSnapshot,
  async ({ canvas, userEvent, loaded }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Cancel run" }))
    await expect(loadedApp(loaded).client.workflows.cancelRun).toHaveBeenCalledWith(runId)
  }
)

export const RunConfirming = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            state: "confirming",
            steps: [
              {
                ...started,
                stepId: "report",
                type: "write",
                state: "confirming",
                sessionId: null,
                result: null,
                endedAt: null
              }
            ]
          }),
          true
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Confirming · Open" })
    await canvas.findByText("Confirming · Open · Attempt 1")
  }
})

export const RunCancelling = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({ state: "cancelling", reason: "Checking whether the last write landed." })
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Cancelling · Open" })
    await expect(canvas.queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument()
  }
})

export const CancelUnconfirmed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const options = reading(withStep())
        return {
          ...options,
          workflows: {
            ...options.workflows,
            actions: [
              {
                type: "cancel",
                input: { runId },
                key: "cancel-release",
                status: "sent-but-unconfirmed"
              }
            ]
          }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/hasn’t confirmed what happened/)
  }
})

export const RunCancelled = meta.story({
  ...appStory,
  parameters: {
    app: { path, client: () => reading(workflowRun({ state: "cancelled", endedAt: now + 60_000 })) }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Cancelled · Ended" })
  }
})

export const RunAgentResult = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            state: "completed",
            endedAt: now + 60_000,
            steps: [
              {
                ...started,
                type: "agent",
                state: "completed",
                endedAt: now + 60_000,
                sessionId: sessionId(1),
                result: {
                  ended: "completed",
                  lastMessage: "The notes match the build.",
                  decisions: [entryId(1)]
                }
              }
            ]
          })
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "Decision 1" })
  }
})

export const RunWriteResult = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            state: "completed",
            endedAt: now + 60_000,
            steps: [
              {
                ...started,
                stepId: "report",
                type: "write",
                state: "completed",
                sessionId: null,
                endedAt: now + 60_000,
                result: { outcome: "done" }
              }
            ]
          }),
          true
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "Open write in workstream log" })
  }
})

RunWriteResult.test(
  "Opens the write in its log and links back to the run",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("link", { name: "Open write in workstream log" }))
    await canvas.findByText("Posted a comment.")
    await expect(canvas.getByRole("article", { name: "Outside action" })).toHaveFocus()
  }
)

export const RunWriteFailed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            state: "failed",
            endedAt: now + 60_000,
            steps: [
              {
                ...started,
                stepId: "report",
                type: "write",
                state: "failed",
                sessionId: null,
                endedAt: now + 60_000,
                result: { outcome: "failed", reason: "The token is missing write access." }
              }
            ]
          }),
          true
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Write failed. The token is missing write access.")
  }
})

export const RunBranchTaken = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const run = workflowRun({
          state: "completed",
          endedAt: now + 60_000,
          steps: [
            {
              ...started,
              stepId: "finish",
              type: "branch",
              state: "completed",
              sessionId: null,
              endedAt: now + 60_000,
              result: { goto: { type: "end" } }
            }
          ]
        })
        const options = reading(run)
        return {
          ...options,
          coordinator: {
            ...options.coordinator,
            workflowVersions: workflowVersions([
              {
                name: "Check release",
                trigger: { type: "manual" },
                steps: [
                  agentStep,
                  {
                    type: "branch",
                    id: "finish",
                    when: { step: "check", field: "ended", equals: "completed" },
                    goto: { type: "end" }
                  }
                ]
              }
            ])
          }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Went to the end of the run.")
  }
})

export const RunLaterState = meta.story({
  ...appStory,
  parameters: { app: { path, client: () => reading(withStep("recovering")) } },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Recovering · Open" })
    await canvas.findByText("Recovering · Open · Attempt 1")
    await expect(canvas.getByRole("button", { name: "Cancel run" })).toBeEnabled()
  }
})

export const RunEventTrigger = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            trigger: {
              type: "event",
              event: unvouchedComment
            }
          })
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Not vouched for")
  }
})

export const RunDecisionsTrigger = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            trigger: {
              type: "decisions_written",
              sessionId: sessionId(1),
              turn: 2,
              decisions: [entryId(1)]
            }
          })
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "turn 2 of a session" })
  }
})

export const WorkstreamRuns = meta.story({
  ...appStory,
  parameters: {
    app: { path: `/workstreams/${workflowWorkstream.id}`, client: () => reading(withStep()) }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Workflow runs" })
    await canvas.findByRole("link", { name: "Check release · Version 1" })
  }
})

export const RunDefinitionUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => ({
        ...reading(withStep()),
        coordinator: { workstreams: [workflowWorkstream] }
      })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("The saved definition for this version is unavailable.")
    await expect(canvas.getByRole("link", { name: "Open session" })).toBeVisible()
  }
})

export const WorkstreamRunsEmpty = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/workstreams/${workflowWorkstream.id}`,
      client: () => {
        const options = reading(workflowRun({ workstreamId: workstreamId(8) }))
        return {
          ...options,
          coordinator: { ...options.coordinator, workstreams: [workflowWorkstream, workstream(8)] }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Workflow runs" })
  }
})

WorkstreamRunsEmpty.test(
  "Describes the empty workstream, even with runs elsewhere",
  noSnapshot,
  async ({ canvas }) => {
    await canvas.findByText("No runs for this workstream on this Agent Manager yet.")
  }
)

export const LoopedStep = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          withStep("running", {
            currentStep: { ...started, iteration: 1 },
            steps: [
              {
                ...started,
                type: "agent",
                state: "completed",
                sessionId: sessionId(1),
                endedAt: now + 1,
                result: { ended: "failed", lastMessage: "", decisions: [] }
              },
              {
                ...started,
                type: "agent",
                state: "running",
                iteration: 1,
                startedAt: now + 2,
                sessionId: sessionId(1),
                endedAt: null,
                result: null
              }
            ]
          })
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Running · Open · Attempt 2")
  }
})

const completedWrite = {
  ...started,
  type: "write",
  stepId: "report",
  state: "completed",
  sessionId: null,
  endedAt: now + 1,
  result: { outcome: "done" }
} as const

export const MultipleWriteLinks = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const options = reading(
          workflowRun({ state: "completed", endedAt: now + 1, steps: [completedWrite] }),
          true
        )
        return {
          ...options,
          coordinator: {
            ...options.coordinator,
            workflowVersions: workflowVersions([
              {
                name: "Check release",
                trigger: { type: "manual" },
                steps: [
                  {
                    ...writeStep,
                    action: { type: "labels", add: ["checked"], remove: ["needs-check"] }
                  }
                ]
              }
            ]),
            entries: [
              {
                ...workflowPointer,
                body: {
                  ...workflowPointer.body,
                  action: { type: "labels_changed", added: ["checked"], removed: [] }
                }
              },
              {
                ...workflowPointer,
                id: entryId(91),
                body: {
                  ...workflowPointer.body,
                  action: { type: "labels_changed", added: [], removed: ["needs-check"] }
                }
              }
            ]
          }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByRole("link", { name: "Open write 2 in workstream log" })
  }
})

export const BranchCapReached = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            state: "failed",
            endedAt: now + 1,
            reason: 'Branch "repeat" reached its cap of 3.'
          })
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText('Branch "repeat" reached its cap of 3.')
  }
})

export const WriteLogUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const options = reading(workflowRun({ steps: [completedWrite] }), true)
        return {
          ...options,
          coordinator: { ...options.coordinator, connection: { status: "retrying" } }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Write entries may be missing/)
  }
})

export const LaterTriggerAndResult = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        reading(
          workflowRun({
            trigger: { type: "unknown", raw: { type: "scheduled" } },
            steps: [{ ...completedWrite, result: { type: "unknown", raw: { type: "batch" } } }]
          }),
          true
        )
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Trigger unavailable (scheduled).")
    await canvas.findByText("Result unavailable in this version of Kunkodo.")
  }
})

const cancel = { type: "cancel", input: { runId }, key: "cancel-release" } as const

export const CancelSending = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const options = reading(withStep())
        return {
          ...options,
          workflows: { ...options.workflows, actions: [{ ...cancel, status: "sending" }] }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Waiting for confirmation/)
  }
})

export const CancelFailed = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () => {
        const options = reading(withStep())
        return {
          ...options,
          workflows: {
            ...options.workflows,
            actions: [
              {
                ...cancel,
                status: "failed",
                cause: new WorkflowRequestError({ message: "The run could not be found." })
              }
            ]
          }
        }
      }
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/The run could not be found/)
  }
})

export const WorkstreamRunsUnavailable = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/workstreams/${workflowWorkstream.id}`,
      client: () => ({
        workflows: { runStatus: "missing" },
        coordinator: { workstreams: [workflowWorkstream] }
      })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Workflow runs are unavailable/)
  }
})

export const WorkflowWritesInLog = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/workstreams/${workflowWorkstream.id}`,
      client: () => ({
        coordinator: {
          workstreams: [workflowWorkstream],
          entries: (
            [
              { type: "commented" },
              { type: "labels_changed", added: ["ready"], removed: ["blocked"] },
              { type: "closed" },
              { type: "reopened" },
              { type: "transitioned", status: "Done" }
            ] satisfies readonly WorkflowPointerBody["action"][]
          ).map((action, index) => ({
            ...workflowPointer,
            id: entryId(90 + index),
            body: { ...workflowPointer.body, action }
          }))
        }
      })
    }
  },
  play: async ({ canvas }) => {
    await canvas.findByText("Moved the issue to Done.")
    canvas
      .getAllByRole("article", { name: "Outside action" })[0]
      ?.scrollIntoView({ block: "start" })
  }
})

RunRunning.test(
  "Cancel keeps keyboard focus while sending",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const app = loadedApp(loaded)
    mocked(app.client.workflows.cancelRun).mockImplementation(async () => {
      const action = {
        type: "cancel",
        input: { runId },
        key: "keyboard-cancel",
        status: "sending"
      } as const
      app.setWorkflowActions([action])
      return action
    })
    const button = canvas.getByRole("button", { name: "Cancel run" })
    button.focus()
    await userEvent.keyboard("{Enter}")
    await canvas.findByText(/Waiting for confirmation/)
    await expect(button).toHaveFocus()
  }
)
