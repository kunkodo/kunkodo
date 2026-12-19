import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { callId, patch, permission, question } from "../../test/chatFixtures.ts"
import { claudeOptions } from "../../test/fixtures.ts"
import { PermissionCard, QuestionCard } from "./RequestCard.tsx"

const meta = preview.meta({
  component: PermissionCard,
  args: { entry: permission, pending: [], onAnswer: fn() }
})

export const PermissionOptions = meta.story({
  async play({ canvas, userEvent, args }) {
    await expect(canvas.getByText("pnpm test", { exact: true })).toBeVisible()
    await expect(canvas.getByRole("button", { name: "Allow once" })).toBeEnabled()
    await expect(canvas.getByRole("button", { name: "Deny once" })).toBeEnabled()
    await expect(canvas.getByRole("button", { name: "Always deny tests" })).toBeEnabled()
    await expect(canvas.getByRole("button", { name: "Ask another reviewer" })).toBeEnabled()
    await userEvent.click(
      canvas.getByRole("button", { name: "Always allow tests (for this session)" })
    )
    await expect(args.onAnswer).toHaveBeenCalledWith({ outcome: "selected", optionId: "always" })
  }
})

export const ClaudePlanApproval = meta.story({
  args: {
    modes: claudeOptions.modes,
    entry: {
      ...permission,
      request: {
        ...permission.request,
        title: "Approve this plan?",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: callId,
            name: "ExitPlanMode",
            rawInput: {
              plan: "**Update the settings screen.**",
              allowedPrompts: [{ tool: "Bash", prompt: "run the tests" }],
              planFilePath: ""
            },
            content: [
              {
                type: "content",
                content: { type: "text", text: "**Update the settings screen.**" }
              }
            ]
          }
        },
        options: [
          { optionId: "reject_once", kind: "reject_once", name: "Keep planning" },
          {
            optionId: "default",
            kind: "allow_once",
            name: "Approve, and ask before edits and commands"
          },
          { optionId: "acceptEdits", kind: "allow_always", name: "Approve, and accept edits" }
        ]
      }
    }
  },
  async play({ canvas, userEvent, args }) {
    await expect(canvas.getByText("Update the settings screen.")).toBeVisible()
    // Every argument but the plan, which is the text above, is listed.
    await expect(canvas.getByText(/"prompt": "run the tests"/)).toBeVisible()
    await expect(canvas.getByText(/"planFilePath": ""/)).toBeVisible()
    await expect(canvas.queryByText(/"plan":/)).toBeNull()
    await expect(
      canvas.getByRole("button", { name: "Approve, and ask before edits and commands" })
    ).toBeEnabled()
    await expect(
      canvas.getByRole("button", { name: "Approve, and accept edits (loosens permissions)" })
    ).toBeEnabled()
    await userEvent.click(canvas.getByRole("button", { name: "Keep planning" }))
    await expect(args.onAnswer).toHaveBeenCalledWith({
      outcome: "selected",
      optionId: "reject_once"
    })
  }
})

const action = {
  type: "permission",
  timestamp: 1,
  input: { requestId: permission.request.id, outcome: { outcome: "selected", optionId: "once" } }
} as const

export const Sending = meta.story({
  args: { pending: [action] },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Sending answer…")
  }
})

export const Sent = meta.story({
  args: { feedback: { status: "sent-but-unconfirmed", action } },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Sent, awaiting confirmation")
    await expect(canvas.queryByRole("button", { name: "Allow once" })).toBeNull()
  }
})

export const Failed = meta.story({
  args: { feedback: { status: "failed", message: "The Agent Manager cannot be reached." } },
  async play({ canvas }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent("Could not send the answer.")
    await expect(canvas.getByRole("button", { name: "Allow once" })).toBeEnabled()
  }
})

export const Confirmed = meta.story({
  args: {
    entry: { ...permission, resolution: { outcome: action.input.outcome, timestamp: 2, cursor: 4 } }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Confirmed")
  }
})

export const CodexSingleSelect = meta.story({
  render: () => <QuestionCard entry={question} pending={[]} onAnswer={single} />,
  async play({ canvas, userEvent }) {
    const red = canvas.getByRole("radio", { name: "Red Warm" })
    await userEvent.click(red)
    await userEvent.type(canvas.getByRole("textbox", { name: "Other answer" }), "Purple")
    await expect(red).not.toBeChecked()
    await userEvent.click(canvas.getByRole("button", { name: "Send answer" }))
    await expect(single).toHaveBeenCalledWith({
      outcome: "answered",
      answers: [{ selected: [], other: "Purple" }]
    })
  }
})
const single = fn()

const batch = fn()
export const ClaudeQuestionBatch = meta.story({
  render: () => (
    <QuestionCard
      entry={{
        ...question,
        request: {
          ...question.request,
          questions: [
            {
              ...question.request.questions[0],
              multiSelect: true,
              options: [
                { label: "Red", description: "Warm", preview: "Red text preview" },
                { label: "Blue", description: "" }
              ]
            },
            {
              header: "Name",
              question: "Name the palette",
              options: [],
              multiSelect: false,
              allowOther: true
            }
          ]
        }
      }}
      pending={[]}
      onAnswer={batch}
    />
  ),
  async play({ canvas, userEvent }) {
    const submit = canvas.getByRole("button", { name: "Send answers" })
    await expect(submit).toBeDisabled()
    await userEvent.click(canvas.getByText("Preview of Red"))
    await expect(canvas.getByText("Red text preview")).toBeVisible()
    await userEvent.click(canvas.getByRole("checkbox", { name: "Blue" }))
    await userEvent.click(canvas.getByRole("checkbox", { name: "Red Warm" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Your answer" }), "Sunset")
    await userEvent.click(submit)
    await expect(batch).toHaveBeenCalledWith({
      outcome: "answered",
      answers: [{ selected: [1, 0] }, { selected: [], other: "Sunset" }]
    })
  }
})

export const Withdrawn = meta.story({
  render: () => (
    <QuestionCard
      entry={{
        ...question,
        resolution: { outcome: { outcome: "cancelled" }, timestamp: 2, cursor: 5 }
      }}
      pending={[]}
      onAnswer={fn()}
    />
  ),
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Closed without an answer")
    await expect(canvas.getByText("Which color?")).toBeVisible()
  }
})

export const CodexFileChangeApproval = meta.story({
  args: {
    entry: {
      ...permission,
      request: {
        ...permission.request,
        title: "Edit /project/src/config.ts?",
        description: "Update the configuration.\nCodex wants to write in /project.",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: callId,
            name: "apply_patch",
            kind: "edit",
            status: "paused",
            title: "/project/src/config.ts",
            rawInput: { changes: [{ path: "/project/src/config.ts", operation: "modify" }] },
            content: [
              {
                type: "diff",
                changes: [{ path: "/project/src/config.ts", operation: "modify" }],
                patch: { format: "git_patch", text: patch }
              }
            ]
          }
        }
      }
    }
  },
  async play({ canvas }) {
    await expect(
      await canvas.findByLabelText("Diff for /project/src/config.ts", undefined, { timeout: 5000 })
    ).toHaveTextContent("export const color")
    await expect(canvas.getByText(/Codex wants to write/)).toHaveClass("whitespace-pre-wrap")
  }
})

export const ClaudeEditApproval = meta.story({
  args: {
    entry: {
      ...permission,
      request: {
        ...permission.request,
        title: "Edit src/config.ts?",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: callId,
            name: "Edit",
            kind: "edit",
            rawInput: {
              file_path: "/project/src/config.ts",
              old_string: "const old = 1;\nconst preserved = 2",
              new_string: "const changed = 1;\nconst preserved = 2",
              replace_all: false
            }
          }
        }
      }
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText("Before", { exact: true })).toBeVisible()
    await expect(canvas.getByText("After", { exact: true })).toBeVisible()
    await expect(canvas.getByText(/const old = 1/)).toBeVisible()
    await expect(canvas.getByText(/const changed = 1/)).toBeVisible()
    await expect(canvas.queryByText(/"old_string"/)).toBeNull()
    // Not shown by the view, so listed: a false value too.
    await expect(canvas.getByText(/"replace_all": false/)).toBeVisible()
  }
})

export const ClaudeEditWithPathOnlyDiff = meta.story({
  args: {
    entry: {
      ...permission,
      request: {
        ...permission.request,
        title: "Edit src/config.ts?",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: callId,
            name: "Edit",
            kind: "edit",
            // A diff may name its path without the change.
            content: [
              { type: "diff", changes: [{ path: "/project/src/config.ts", operation: "modify" }] }
            ],
            rawInput: {
              file_path: "/project/src/config.ts",
              old_string: "const old = 1",
              new_string: "const changed = 1"
            }
          }
        }
      }
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText(/const old = 1/)).toBeVisible()
    await expect(canvas.getByText(/const changed = 1/)).toBeVisible()
  }
})

/** The element whose own text is exactly this, whitespace and all. */
const exactly = (text: string) => (_: string, element: Element | null) =>
  element?.textContent === text && [...element.children].every((c) => c.textContent !== text)

export const ClaudeWritePathWithSpaces = meta.story({
  args: {
    entry: {
      ...permission,
      request: {
        ...permission.request,
        title: "Write /a  b?",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: callId,
            name: "Write",
            kind: "edit",
            rawInput: { file_path: "/a  b", content: "x" }
          }
        }
      }
    }
  },
  async play({ canvas }) {
    // innerText is the text as laid out: collapsed spaces would be lost.
    const path = canvas.getByText(exactly("/a  b"))
    await expect(path.innerText).toBe("/a  b")
    await expect(canvas.getByRole("heading").innerText).toBe("Write /a  b?")
  }
})

const spacedOptions = [
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "always", kind: "allow_always", name: "Allow Read(//tmp/a  b) for this session" }
] as const

export const ChoiceWithSpaces = meta.story({
  args: { entry: { ...permission, request: { ...permission.request, options: spacedOptions } } },
  async play({ canvas }) {
    // The rule a choice grants must read as it is, spaces included.
    const choice = canvas.getByRole("button", { name: /Allow Read/ })
    await expect(choice.innerText).toContain("Allow Read(//tmp/a  b) for this session")
  }
})

export const ChoiceWithSpacesNarrow = meta.story({
  args: {
    entry: {
      ...permission,
      request: {
        ...permission.request,
        options: [
          spacedOptions[0],
          {
            optionId: "always",
            kind: "allow_always",
            name: "Allow Read(//Users/engineer/code/clients/acme/monorepo/packages/web/**) for this session"
          }
        ]
      }
    }
  },
  decorators: [
    (Story) => (
      <div data-testid="narrow" className="w-64">
        <Story />
      </div>
    )
  ],
  async play({ canvas }) {
    const card = canvas.getByTestId("narrow").getBoundingClientRect()
    const choice = canvas.getByRole("button", { name: /Allow Read/ })
    // Wrapped inside its button, which stays inside the card: the grant's
    // scope, at its end, is in sight.
    await expect(choice.scrollWidth).toBeLessThanOrEqual(choice.clientWidth)
    await expect(choice.getBoundingClientRect().right).toBeLessThanOrEqual(card.right)
    const scope = canvas.getByText(/for this session/)
    await expect(scope.getBoundingClientRect().right).toBeLessThanOrEqual(card.right)
  }
})

export const ChosenWithSpaces = meta.story({
  args: {
    entry: {
      ...permission,
      request: { ...permission.request, options: spacedOptions },
      resolution: { outcome: { outcome: "selected", optionId: "always" }, timestamp: 2, cursor: 4 }
    }
  },
  async play({ canvas }) {
    const chosen = canvas.getByText(/Allow Read/)
    await expect(chosen.innerText).toContain("Allow Read(//tmp/a  b) for this session")
  }
})

export const ClaudeWriteApproval = meta.story({
  args: {
    entry: {
      ...permission,
      request: {
        ...permission.request,
        title: "Write src/config.ts?",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: callId,
            name: "Write",
            kind: "edit",
            rawInput: {
              file_path: "/project/src/config.ts",
              content: "const setting = true\nexport { setting }"
            }
          }
        }
      }
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText("File contents")).toBeVisible()
    await expect(canvas.getByText(/const setting = true/)).toBeVisible()
  }
})

const toolPermission = (toolCall: Record<string, unknown>) => ({
  ...permission,
  request: {
    ...permission.request,
    subject: { type: "tool_call", toolCall: { toolCallId: callId, ...toolCall } }
  }
})

export const McpToolArguments = meta.story({
  args: {
    entry: toolPermission({
      name: "mcp__example__deploy",
      kind: "other",
      title: "example: deploy",
      rawInput: { command: "publish", target: "production" }
    }) as typeof permission
  },
  async play({ canvas }) {
    await expect(canvas.getByText(/"target": "production"/)).toBeVisible()
    await expect(canvas.getByText(/"command": "publish"/)).toBeVisible()
  }
})

export const ClaudeCommandArguments = meta.story({
  args: {
    entry: toolPermission({
      name: "Bash",
      kind: "execute",
      rawInput: {
        command: "pnpm test",
        description: "Run the tests",
        dangerouslyDisableSandbox: true
      }
    }) as typeof permission
  },
  async play({ canvas }) {
    await expect(canvas.getByText("pnpm test", { exact: true })).toBeVisible()
    await expect(canvas.getByText(/"dangerouslyDisableSandbox": true/)).toBeVisible()
    await expect(canvas.getByText(/"description": "Run the tests"/)).toBeVisible()
  }
})

export const CodexCommandInFolderWithSpaces = meta.story({
  args: {
    entry: toolPermission({
      name: "shell",
      kind: "execute",
      rawInput: { command: "ls", cwd: "/my  project" }
    }) as typeof permission
  },
  async play({ canvas }) {
    await expect(canvas.getByText(exactly("Command in /my  project")).innerText).toBe(
      "Command in /my  project"
    )
  }
})

export const CodexCommandArguments = meta.story({
  args: {
    entry: toolPermission({
      name: "shell",
      kind: "execute",
      rawInput: { command: "git push", cwd: "/project" }
    }) as typeof permission
  },
  async play({ canvas }) {
    await expect(canvas.getByText("Command in /project")).toBeVisible()
    await expect(canvas.getByText("git push", { exact: true })).toBeVisible()
    await expect(canvas.queryByText("Other arguments")).toBeNull()
  }
})

const dismiss = fn()
export const Dismiss = meta.story({
  render: () => <QuestionCard entry={question} pending={[]} onAnswer={dismiss} />,
  async play({ canvas, userEvent }) {
    await expect(canvas.getByRole("button", { name: "Send answer" })).toBeDisabled()
    await userEvent.click(canvas.getByRole("button", { name: "Dismiss" }))
    await expect(dismiss).toHaveBeenCalledWith({ outcome: "cancelled" })
  }
})
