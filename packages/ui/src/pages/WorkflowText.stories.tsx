import { expect } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { App } from "../App.tsx"
import { appStory } from "../test/appStory.tsx"
import type { FakeClientOptions } from "../test/fakeClient.ts"
import { now, sessionId } from "../test/fixtures.ts"
import {
  enablement,
  enablementId,
  runId,
  workflowPointer,
  workflowProject,
  workflowRun,
  workflowVersions,
  workflowWorkstream
} from "../test/workflowFixtures.ts"

const meta = preview.meta({ component: App, parameters: { layout: "fullscreen" } })
const path = "/workflows"
const library = workflowVersions()

const clientOptions = (
  workflows: FakeClientOptions["workflows"] = {},
  versions = library
): FakeClientOptions => ({
  projects: [workflowProject],
  coordinator: { workstreams: [workflowWorkstream], workflowVersions: versions },
  workflows
})

/** Nothing inside the page's column may reach past it. */
const overflowing = (root: HTMLElement) => {
  const column = root.querySelector("h1")!.closest("div.mx-auto") as HTMLElement
  const limit = column.getBoundingClientRect().right + 0.5
  const found: string[] = []
  for (const element of Array.from(column.querySelectorAll<HTMLElement>("*"))) {
    const { right, width } = element.getBoundingClientRect()
    if (width > 0 && right > limit)
      found.push(
        `${element.tagName.toLowerCase()} "${(element.textContent ?? "").slice(0, 40)}" +${Math.round(right - limit)}px`
      )
  }
  return found
}

const long = (length: number, letter = "w") => letter.repeat(length)
const longUrl = `https://github.com/kunkodo/kunkodo/issues/${long(180, "9")}`
const longDefinition = {
  name: long(100, "N"),
  trigger: { type: "manual" },
  steps: [
    {
      id: `a${long(49, "s")}`,
      type: "agent",
      agent: "codex",
      mode: long(100, "m"),
      model: long(200, "o"),
      session: "new",
      prompt: long(400, "p")
    },
    {
      id: `b${long(49, "t")}`,
      type: "write",
      target: { type: "address", url: longUrl },
      action: { type: "labels", add: [long(50, "l"), long(50, "k")], remove: [long(50, "r")] }
    },
    {
      id: `c${long(49, "u")}`,
      type: "write",
      target: { type: "address", url: longUrl },
      action: { type: "jira_transition", status: long(255, "j") }
    },
    {
      id: `d${long(49, "v")}`,
      type: "branch",
      when: { step: `a${long(49, "s")}`, field: "lastMessage", equals: long(1000, "e") },
      goto: `a${long(49, "s")}`,
      cap: 20
    }
  ]
} as const

export const LongWorkflowText = meta.story({
  ...appStory,
  parameters: {
    app: {
      path,
      client: () =>
        clientOptions(
          {
            enablements: [enablement({ workflowName: longDefinition.name })],
            runs: [workflowRun({ workflowName: longDefinition.name })],
            actions: [
              {
                type: "start",
                input: { enablementId },
                key: "k",
                status: "failed",
                cause: { _tag: "WorkflowRequestError", message: long(300, "x") }
              }
            ]
          },
          workflowVersions([longDefinition])
        )
    }
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText("Outside writes")
    await expect(overflowing(canvasElement)).toEqual([])
  }
})

export const LongRunText = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/workflows/runs/${runId}`,
      client: () => ({
        projects: [workflowProject],
        workflows: {
          runs: [
            workflowRun({
              workflowName: longDefinition.name,
              state: "failed",
              endedAt: now + 1,
              reason: long(300, "f"),
              steps: [
                {
                  runId,
                  stepId: longDefinition.steps[0].id,
                  iteration: 0,
                  startedAt: now,
                  type: "agent",
                  state: "completed",
                  endedAt: now + 1,
                  sessionId: sessionId(1),
                  result: { ended: "completed", lastMessage: long(600, "g"), decisions: [] }
                },
                {
                  runId,
                  stepId: longDefinition.steps[1].id,
                  iteration: 0,
                  startedAt: now,
                  type: "write",
                  state: "failed",
                  endedAt: now + 1,
                  sessionId: null,
                  result: { outcome: "failed", reason: long(300, "h") }
                }
              ]
            })
          ]
        },
        coordinator: {
          workstreams: [workflowWorkstream],
          workflowVersions: workflowVersions([longDefinition])
        }
      })
    }
  },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await canvas.findByText("Last message")
    await userEvent.click(canvas.getByText("Last message"))
    await expect(overflowing(canvasElement)).toEqual([])
  }
})

export const LongWorkflowLogText = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: `/workstreams/${workflowWorkstream.id}`,
      client: () => ({
        projects: [workflowProject],
        workflows: { runs: [workflowRun({ workflowName: longDefinition.name })] },
        coordinator: {
          workstreams: [workflowWorkstream],
          entries: [
            {
              ...workflowPointer,
              body: {
                ...workflowPointer.body,
                workflow: { ...workflowPointer.body.workflow, name: longDefinition.name },
                run: { ...workflowPointer.body.run, stepId: longDefinition.steps[1].id },
                action: {
                  type: "labels_changed",
                  added: [long(50, "l"), long(50, "k")],
                  removed: [long(50, "r")]
                }
              }
            }
          ]
        }
      })
    }
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole("heading", { name: "Workflow runs" })
    await canvas.findByText(/^Added /)
    await expect(overflowing(canvasElement)).toEqual([])
  }
})
