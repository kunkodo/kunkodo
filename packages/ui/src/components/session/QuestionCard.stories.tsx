import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { question } from "../../test/chatFixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { QuestionCard } from "./RequestCard.tsx"

const meta = preview.meta({
  component: QuestionCard,
  args: { entry: question, pending: [], onAnswer: fn() }
})

/** Codex's question with one choice, or another answer typed. */
export const Question = meta.story({})

Question.test(
  "another answer typed replaces the choice",
  noSnapshot,
  async ({ canvas, userEvent, args }) => {
    const red = canvas.getByRole("radio", { name: "Red Warm" })
    await userEvent.click(red)
    await userEvent.type(canvas.getByRole("textbox", { name: "Other answer" }), "Purple")
    await expect(red).not.toBeChecked()
    await userEvent.click(canvas.getByRole("button", { name: "Send answer" }))
    await expect(args.onAnswer).toHaveBeenCalledWith({
      outcome: "answered",
      answers: [{ selected: [], other: "Purple" }]
    })
  }
)

Question.test("Dismiss cancels the question", noSnapshot, async ({ canvas, userEvent, args }) => {
  await expect(canvas.getByRole("button", { name: "Send answer" })).toBeDisabled()
  await userEvent.click(canvas.getByRole("button", { name: "Dismiss" }))
  await expect(args.onAnswer).toHaveBeenCalledWith({ outcome: "cancelled" })
})

/** Claude's batch of questions, one with several choices, the first choice's preview open. */
export const ClaudeQuestionBatch = meta.story({
  args: {
    entry: {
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
    }
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByText("Preview of Red"))
  }
})

ClaudeQuestionBatch.test(
  "sends every question's answer, the choices in the order picked",
  noSnapshot,
  async ({ canvas, userEvent, args }) => {
    await expect(canvas.getByText("Red text preview")).toBeVisible()
    const submit = canvas.getByRole("button", { name: "Send answers" })
    await expect(submit).toBeDisabled()
    await userEvent.click(canvas.getByRole("checkbox", { name: "Blue" }))
    await userEvent.click(canvas.getByRole("checkbox", { name: "Red Warm" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Your answer" }), "Sunset")
    await userEvent.click(submit)
    await expect(args.onAnswer).toHaveBeenCalledWith({
      outcome: "answered",
      answers: [{ selected: [1, 0] }, { selected: [], other: "Sunset" }]
    })
  }
)

/** A question the agent withdrew: closed, without an answer. */
export const Withdrawn = meta.story({
  args: {
    entry: {
      ...question,
      resolution: { outcome: { outcome: "cancelled" }, timestamp: 2, cursor: 5 }
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("Closed without an answer")
    await expect(canvas.getByText("Which color?")).toBeVisible()
  }
})
