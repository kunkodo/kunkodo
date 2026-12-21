import { expect, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import {
  checksFailed,
  commitRead,
  engineerComment,
  giteaIssueRead,
  merged,
  pullRequestRead,
  pushed,
  unknownTrust,
  unvouchedComment
} from "../../test/forgeFixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { loadRouter, withRouter } from "../../test/withRouter.tsx"
import { EventCard } from "./EventCard.tsx"

// What the Coordinator read of each item: a lookup, as the session page has.
const read = new Map(
  [pullRequestRead, giteaIssueRead, commitRead].map((row) => [row.item.url, row])
)
const forgeItem = (url: string) => {
  const row = read.get(url)
  return row === undefined ? undefined : { ...row, cursor: 1 }
}

const meta = preview.meta({
  component: EventCard,
  loaders: [loadRouter],
  decorators: [withRouter],
  args: { event: merged, forgeItem }
})

/** A pull request merged by someone the forge vouches for: its title, state and checks. */
export const ForgeStateChanged = meta.story({
  async play({ canvas }) {
    await canvas.findByRole("article", { name: "Pull request merged" })
  }
})

ForgeStateChanged.test(
  "names the item by its title, with its address, and who merged it",
  noSnapshot,
  async ({ canvas }) => {
    const card = within(canvas.getByRole("article", { name: "Pull request merged" }))
    await expect(
      card.getByRole("button", { name: "Keep subscriptions in the Coordinator" })
    ).toBeVisible()
    await expect(card.getByText("kunkodo/kunkodo#12")).toBeVisible()
    await expect(card.getByText("was merged")).toBeVisible()
    await expect(card.getByText("maintainer")).toBeVisible()
    await expect(card.getByText("Vouched for")).toBeVisible()
  }
)

/** An item the Coordinator has read nothing of yet: named by its address. */
export const ForgeItemNotReadYet = meta.story({
  args: { forgeItem: () => undefined },
  async play({ canvas }) {
    await canvas.findByRole("button", { name: "kunkodo/kunkodo#12" })
  }
})

/**
 * A comment from someone the forge does not vouch for: the card and the
 * author are marked, and its words are shown as theirs.
 */
export const ForgeCommentUnvouched = meta.story({
  args: { event: unvouchedComment },
  async play({ canvas }) {
    await canvas.findByRole("article", { name: "New comment" })
  }
})

ForgeCommentUnvouched.test(
  "marks the author as not vouched for, and links to the comment",
  noSnapshot,
  async ({ canvas }) => {
    const card = within(canvas.getByRole("article", { name: "New comment" }))
    await expect(card.getByText("Not vouched for")).toBeVisible()
    await expect(
      card.getByText("Their comment, from someone the forge does not vouch for", { exact: false })
    ).toBeVisible()
    await expect(card.getByRole("button", { name: "Open the comment" })).toBeVisible()
    await expect(card.getByText("Rotate the staging certificates")).toBeVisible()
  }
)

/** A comment the engineer wrote at the forge, from the token's own account. */
export const ForgeCommentByEngineer = meta.story({
  args: { event: engineerComment },
  async play({ canvas }) {
    await canvas.findByText("You")
  }
})

/** New commits on a pull request: the forge names no one for a push. */
export const ForgeCommitsPushed = meta.story({
  args: { event: pushed },
  async play({ canvas }) {
    await canvas.findByText("someone the forge doesn't name")
  }
})

ForgeCommitsPushed.test(
  "says the new head, and that no one is named, as not vouched for",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.getByText("has new commits: its head is now 9b2e4c1")).toBeVisible()
    await expect(canvas.getByText("Not vouched for")).toBeVisible()
  }
)

/** A commit's checks failed. */
export const ForgeChecksChanged = meta.story({
  args: { event: checksFailed },
  async play({ canvas }) {
    await canvas.findByRole("article", { name: "Checks failed" })
  }
})

/** A trust level from a newer Coordinator: unknown, and marked as unvouched is, never trusted. */
export const ForgeUnknownTrust = meta.story({
  args: { event: unknownTrust },
  async play({ canvas }) {
    await canvas.findByText("Trust unknown (sponsor)")
  }
})

ForgeUnknownTrust.test("is not shown as vouched for", noSnapshot, async ({ canvas }) => {
  await expect(canvas.queryByText("Vouched for")).toBeNull()
  await expect(
    canvas.getByText("Their comment, from someone the forge does not vouch for", { exact: false })
  ).toBeVisible()
})
