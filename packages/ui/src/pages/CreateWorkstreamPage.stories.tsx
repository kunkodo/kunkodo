import { useState } from "react"
import { expect, fn } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { CreateWorkstreamForm, type CreateWorkstreamFormProps } from "./CreateWorkstreamPage.tsx"
import { Page } from "./Page.tsx"

/** The form as its page holds it: the title and brief are the page's to keep. */
function Form(props: CreateWorkstreamFormProps) {
  const [title, setTitle] = useState(props.title)
  const [brief, setBrief] = useState(props.brief)
  return (
    <Page title="New workstream">
      <CreateWorkstreamForm
        {...props}
        title={title}
        brief={brief}
        onTitleChange={setTitle}
        onBriefChange={setBrief}
      />
    </Page>
  )
}

const input = {
  title: "Workstream Coordinator core",
  brief: "Build the Coordinator's core.",
  idempotencyKey: "01a28004-0000-7000-8000-000000000001"
}

const meta = preview.meta({
  component: CreateWorkstreamForm,
  parameters: { layout: "fullscreen" },
  render: (args) => <Form {...args} />,
  args: {
    title: "",
    brief: "",
    onTitleChange: fn(),
    onBriefChange: fn(),
    state: undefined,
    onCreate: fn(),
    onRetry: fn()
  }
})

/** Empty: Create waits for a title. */
export const Empty = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("button", { name: "Create workstream" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

Empty.test(
  "sends the trimmed title and the brief under a new key",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const title = canvas.getByRole("textbox", { name: "Title" })
    const brief = canvas.getByRole("textbox", { name: "Brief (optional)" })
    await expect(title).toHaveAttribute("maxlength", "200")
    await expect(brief).toHaveAttribute("maxlength", "100000")
    await userEvent.type(title, "  Inbox  ")
    await userEvent.type(brief, "Triage.")
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    await expect(args.onCreate).toHaveBeenCalledWith({
      title: "Inbox",
      brief: "Triage.",
      idempotencyKey: expect.any(String)
    })
  }
)

/** Filled in, ready to create. */
export const Filled = meta.story({ args: { title: input.title, brief: input.brief } })

/** Being created: the fields locked until the answer. */
export const Creating = meta.story({
  args: { title: input.title, brief: input.brief, state: { status: "sending", input } },
  async play({ canvas }) {
    await expect(canvas.getByRole("button", { name: "Creating…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("textbox", { name: "Title" })).toHaveAttribute("readonly")
  }
})

Creating.test("does not send twice", noSnapshot, async ({ canvas, args, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Creating…" }))
  await expect(args.onCreate).not.toHaveBeenCalled()
})

/** Refused by the Coordinator: said as such, with no Retry. */
export const Refused = meta.story({
  args: {
    title: input.title,
    brief: input.brief,
    state: {
      status: "failed",
      input,
      failure: {
        kind: "rejected",
        message: "The Workstream Coordinator could not read or write its data."
      }
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent("could not read or write its data")
  }
})

Refused.test(
  "offers no Retry, and the same text again goes under the same key",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
    await userEvent.click(canvas.getByRole("button", { name: "Create workstream" }))
    await expect(args.onCreate).toHaveBeenCalledWith(input)
  }
)

/** Sent, and the reply lost: it may have been made, so Retry sends the same under the same key. */
export const ReplyLost = meta.story({
  args: {
    title: input.title,
    brief: input.brief,
    state: {
      status: "failed",
      input,
      failure: {
        kind: "lost",
        message:
          "No reply came from the Workstream Coordinator, so it is not known whether it was saved."
      }
    }
  }
})

ReplyLost.test("Retry asks for the same again", noSnapshot, async ({ canvas, args, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
  await expect(args.onRetry).toHaveBeenCalledOnce()
})

/** The Coordinator unavailable: nothing can be created, and the form says why. */
export const Unavailable = meta.story({
  args: {
    title: input.title,
    unavailable:
      "The Workstream Coordinator is unavailable. Workstreams cannot be read or changed until it is back; sessions still work."
  },
  async play({ canvas }) {
    await expect(
      canvas.getByRole("button", { name: "Create workstream" })
    ).toHaveAccessibleDescription(/Workstream Coordinator is unavailable/)
  }
})

/** Created, and the feed has not shown it yet: the form waits for it. */
export const Unconfirmed = meta.story({
  args: {
    title: input.title,
    brief: input.brief,
    state: { status: "unconfirmed", input, answer: {} }
  },
  async play({ canvas }) {
    await expect(
      canvas.getByText("Created. The Workstream Coordinator's feed has not shown it yet.")
    ).toBeInTheDocument()
  }
})
