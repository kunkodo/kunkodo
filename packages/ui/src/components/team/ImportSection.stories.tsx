import type { WorkstreamImportResult } from "@kunkodo/client"
import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import type { ImportState } from "../../hooks/useImport.ts"
import { sessionId } from "../../test/fixtures.ts"
import { giteaIssue, pullRequest } from "../../test/forgeFixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { coreWorkstream, entryId, workstreams } from "../../test/workstreamFixtures.ts"
import { ImportSection } from "./ImportSection.tsx"

const listed: ImportState = { workstreams, reading: false, chosen: [], items: {} }
const [core, packaging, inbox] = workstreams

const meta = preview.meta({
  component: ImportSection,
  decorators: [
    (Story) => (
      <div className="w-[640px]">
        <Story />
      </div>
    )
  ],
  args: {
    state: listed,
    present: () => false,
    onList: fn(),
    onChoose: fn(),
    onImport: fn(),
    onRetry: fn(),
    onAbandon: fn(),
    session: (id) => (id === sessionId(1) ? "Build the store" : "Spike retries"),
    decisionName: () => "Derive each decision's status from the log"
  }
})

/** Before the workstreams left behind are asked for: that starts this machine's Coordinator. */
export const NotRead = meta.story({
  args: { state: { reading: false, chosen: [], items: {} } }
})

NotRead.test("reads them when asked", noSnapshot, async ({ canvas, args, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Show this machine's workstreams" }))
  await expect(args.onList).toHaveBeenCalledOnce()
})

/** This machine's own Coordinator starting, to read them. */
export const Reading = meta.story({
  args: { state: { reading: true, chosen: [], items: {} } }
})

/** They could not be read. */
export const ReadFailed = meta.story({
  args: {
    state: {
      reading: false,
      problem: "This machine's own Coordinator could not be read. Try again.",
      chosen: [],
      items: {}
    }
  }
})

/** Choosing: two chosen, and one the team has already. */
export const Choosing = meta.story({
  args: {
    state: { ...listed, chosen: [core!.id, packaging!.id] },
    present: (id) => id === inbox!.id
  }
})

Choosing.test(
  "imports those chosen, and never one the team has",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.getByRole("checkbox", { name: /Inbox and checker/ })).toBeDisabled()
    await userEvent.click(canvas.getByRole("checkbox", { name: /Agent Manager core/ }))
    await expect(args.onChoose).toHaveBeenCalledWith(workstreams[4]!.id, true)
    await userEvent.click(canvas.getByRole("button", { name: "Import 2 workstreams" }))
    await expect(args.onImport).toHaveBeenCalledWith(expect.arrayContaining([core!.id]))
  }
)

Choosing.test(
  "offers none while it is not known what the team has",
  { ...noSnapshot, args: { present: () => "unknown" as const } },
  async ({ canvas }) => {
    for (const box of canvas.getAllByRole("checkbox")) await expect(box).toBeDisabled()
    await expect(canvas.getByRole("button", { name: "Import" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
)

/** One on its way, and the next waiting for it. */
export const Importing = meta.story({
  args: {
    state: {
      ...listed,
      chosen: [core!.id, packaging!.id],
      items: { [core!.id]: { status: "importing" }, [packaging!.id]: { status: "waiting" } }
    }
  }
})

const result = {
  workstreamId: coreWorkstream.id,
  cursor: 40,
  sessions: [
    {
      sessionId: sessionId(1),
      follows: [
        { type: "forge_item", workstreamId: coreWorkstream.id, item: pullRequest },
        { type: "decision", workstreamId: coreWorkstream.id, decisionId: entryId(2) }
      ],
      events: 3
    },
    {
      sessionId: sessionId(2),
      follows: [{ type: "forge_item", workstreamId: coreWorkstream.id, item: giteaIssue }],
      events: 0
    }
  ],
  workflows: [{ sessionId: sessionId(2), name: "Check release", version: 2, enablements: 1 }]
} satisfies WorkstreamImportResult

/** Imported: what its sessions followed and what was enabled, to do again, by session. */
export const LeftBehind = meta.story({
  args: {
    state: {
      ...listed,
      workstreams: [core!, packaging!],
      items: {
        [core!.id]: { status: "done", result },
        [packaging!.id]: {
          status: "done",
          result: { workstreamId: packaging!.id, cursor: 41, sessions: [], workflows: [] }
        }
      }
    },
    present: () => true
  }
})

LeftBehind.test("names each by its session", noSnapshot, async ({ canvas }) => {
  const list = canvas.getByRole("list", { name: "What did not move" })
  await expect(list).toHaveTextContent(
    /Build the store.*kunkodo\/kunkodo#12.*3 earlier events stay/
  )
  await expect(list).toHaveTextContent(/Spike retries.*version 2 of the workflow “Check release”/)
  await expect(canvas.getByText(/Nothing was left behind/)).toBeVisible()
})

/** One refused, for its workflow's name, and one without an answer. */
export const RefusedAndUnconfirmed = meta.story({
  args: {
    state: {
      ...listed,
      workstreams: [core!, packaging!],
      chosen: [core!.id, packaging!.id],
      items: {
        [core!.id]: {
          status: "refused",
          problem:
            "The team's library already has another workflow named “Check release”. Nothing was imported."
        },
        [packaging!.id]: {
          status: "unconfirmed",
          transferId: "transfer",
          problem:
            "No answer came, so it is not known whether it was imported. Retry sends the same import, which is never made twice."
        }
      }
    }
  }
})

RefusedAndUnconfirmed.test(
  "imports nothing else until the one without an answer is retried or given up",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Import 1 workstream" }))
    await expect(args.onImport).not.toHaveBeenCalled()
    await expect(canvas.getByText(/^Waiting for the answer about Desktop packaging/)).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledExactlyOnceWith(packaging!.id)
    await userEvent.click(canvas.getByRole("button", { name: "Go on without its answer" }))
    await expect(args.onAbandon).toHaveBeenCalledExactlyOnceWith(packaging!.id)
  }
)

/** No answer came, and the team's record has the workstream: imported, what stayed not known. */
export const UnansweredAndThere = meta.story({
  args: {
    state: {
      ...listed,
      workstreams: [packaging!],
      items: {
        [packaging!.id]: { status: "unconfirmed", transferId: "transfer", problem: "No answer." }
      }
    },
    present: () => true
  }
})

/** An import without an answer whose workstream the list read since does not have. */
export const UnansweredNotListed = meta.story({
  args: {
    state: {
      ...listed,
      workstreams: [packaging!],
      titles: { [core!.id]: core!.title, [packaging!.id]: packaging!.title },
      chosen: [packaging!.id],
      items: {
        [core!.id]: {
          status: "unconfirmed",
          transferId: "transfer",
          problem:
            "No answer came, so it is not known whether it was imported. Retry sends the same import, which is never made twice."
        }
      }
    }
  }
})

UnansweredNotListed.test(
  "keeps its title and both ways on",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(
      canvas.getByText(/^Waiting for the answer about Workstream Coordinator core/)
    ).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledExactlyOnceWith(core!.id)
    await userEvent.click(canvas.getByRole("button", { name: "Go on without its answer" }))
    await expect(args.onAbandon).toHaveBeenCalledExactlyOnceWith(core!.id)
  }
)

/** The Coordinator left behind had none. */
export const NoWorkstreams = meta.story({
  args: { state: { ...listed, workstreams: [] } }
})
