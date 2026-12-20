import { WorkstreamActionFailed } from "@kunkodo/client"
import { StoreError } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { held } from "../../test/held.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { coreWorkstream } from "../../test/workstreamFixtures.ts"
import { type NoteInput, NoteComposer, type WrittenEntry } from "./NoteComposer.tsx"

type Answer = WrittenEntry & { readonly confirmation: string }

const written: WrittenEntry = { entry: { id: "01a28003-0000-7000-8000-000000000099" }, cursor: 12 }

const meta = preview.meta({
  component: NoteComposer,
  decorators: [
    (Story) => (
      <div className="w-[560px]">
        <Story />
      </div>
    )
  ],
  args: {
    draftKey: coreWorkstream.id,
    onWrite: fn(async (): Promise<Answer> => ({ ...written, confirmation: "confirmed" })),
    shows: () => false
  }
})

const write = async (
  canvas: { getByRole: (role: string, options: { name: string }) => HTMLElement },
  userEvent: {
    type: (element: HTMLElement, text: string) => Promise<void>
    click: (element: HTMLElement) => Promise<void>
  }
) => {
  await userEvent.type(canvas.getByRole("textbox", { name: "Note" }), "Paging can wait.")
  await userEvent.click(canvas.getByRole("button", { name: "Add note" }))
}

/** Empty: Add note waits for text. */
export const Empty = meta.story({})

const writing = held<[NoteInput], Answer>()

/** Being written: the text locked until the Coordinator answers. */
export const Pending = meta.story({
  args: { onWrite: writing.fn },
  async play({ canvas, userEvent }) {
    await write(canvas, userEvent)
    await canvas.findByRole("button", { name: "Writing…" })
  }
})

const failing = (outcome: "rejected" | "reply-unconfirmed") =>
  fn(async (input: NoteInput): Promise<Answer> => {
    throw new WorkstreamActionFailed({
      idempotencyKey: input.idempotencyKey,
      outcome,
      cause: new StoreError({ message: "disk full" })
    })
  })

/** Refused by the Coordinator: the text stays, and nothing offers Retry. */
export const Refused = meta.story({
  args: { onWrite: failing("rejected") },
  async play({ canvas, userEvent }) {
    await write(canvas, userEvent)
    await canvas.findByRole("alert")
  }
})

Refused.test("offers no Retry and keeps the text", noSnapshot, async ({ canvas }) => {
  await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
  await expect(canvas.getByRole("textbox", { name: "Note" })).toHaveValue("Paging can wait.")
})

Refused.test(
  "shows the validation message and keeps a note that could not be sent",
  {
    ...noSnapshot,
    args: {
      onWrite: fn(async (input: NoteInput): Promise<Answer> => {
        throw new WorkstreamActionFailed({
          idempotencyKey: input.idempotencyKey,
          outcome: "invalid",
          cause: new Error("Expected text with no unpaired surrogate and no NUL")
        })
      })
    }
  },
  async ({ canvas }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Not sent: invalid input. Expected text with no unpaired surrogate and no NUL"
    )
    await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
    const note = canvas.getByRole("textbox", { name: "Note" })
    await expect(note).toHaveValue("Paging can wait.")
    await expect(note).toHaveAttribute("maxlength", "100000")
  }
)

/** Sent, and the reply lost: Retry, with the same note under the same key. */
export const ReplyLost = meta.story({
  args: { onWrite: failing("reply-unconfirmed") },
  async play({ canvas, userEvent }) {
    await write(canvas, userEvent)
    await canvas.findByRole("button", { name: "Retry" })
  }
})

/** The composer, with a button that takes the Coordinator away, as a dropped connection does. */
function GoesOffline(props: React.ComponentProps<typeof NoteComposer>) {
  const [offline, setOffline] = useState(false)
  return (
    <>
      <NoteComposer
        {...props}
        unavailable={offline ? "The Workstream Coordinator is unavailable." : undefined}
      />
      <button type="button" onClick={() => setOffline(true)}>
        Lose the Coordinator
      </button>
    </>
  )
}

ReplyLost.test(
  "Retry waits while the Coordinator is unavailable, keeping the key",
  { ...noSnapshot, render: (args) => <GoesOffline {...args} /> },
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Lose the Coordinator" }))
    const retry = canvas.getByRole("button", { name: "Retry" })
    await expect(retry).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(retry)
    await expect(args.onWrite).toHaveBeenCalledOnce()
  }
)

/** Answered, and not in the log yet: the box keeps the note until it shows. */
export const Unconfirmed = meta.story({
  args: {
    onWrite: fn(async (): Promise<Answer> => ({ ...written, confirmation: "sent-but-unconfirmed" }))
  },
  async play({ canvas, userEvent }) {
    await write(canvas, userEvent)
    await canvas.findByText("Note sent. The Workstream Coordinator's feed has not shown it yet.")
  }
})

/** The composer, with a button that has the log show the note, as the feed would. */
function ShownLater(props: React.ComponentProps<typeof NoteComposer>) {
  const [shown, setShown] = useState(false)
  return (
    <>
      <NoteComposer {...props} shows={(answer) => shown && answer.entry.id === written.entry.id} />
      <button type="button" onClick={() => setShown(true)}>
        The log shows it
      </button>
    </>
  )
}

Unconfirmed.test(
  "settles once the log shows the note, and empties the box",
  { ...noSnapshot, render: (args) => <ShownLater {...args} /> },
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "The log shows it" }))
    await expect(canvas.queryByText(/has not shown it yet/)).toBeNull()
    await expect(canvas.getByRole("textbox", { name: "Note" })).toHaveValue("")
  }
)
