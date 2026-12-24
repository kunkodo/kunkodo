import { expect, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import {
  checksFailed,
  commitRead,
  engineerComment,
  giteaIssueRead,
  jiraCommentHidden,
  jiraCommentVouched,
  jiraIssueRead,
  jiraStatusChanged,
  merged,
  pullRequestRead,
  pushed,
  teammateComment,
  unknownTrust,
  unvouchedComment
} from "../../test/forgeFixtures.ts"
import { entryId } from "../../test/fakeCoordinator.ts"
import { sessionId } from "../../test/fixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { coreWorkstream } from "../../test/workstreamFixtures.ts"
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

/** A comment from the account of the Coordinator's token, which no member is known by. */
export const ForgeCommentByEngineer = meta.story({
  args: { event: engineerComment },
  async play({ canvas }) {
    await canvas.findByText("Integration account")
    await expect(canvas.queryByText("You")).toBeNull()
  }
})

/** A comment by a teammate, whose account their machine reported: named, and not "You". */
export const ForgeCommentByTeammate = meta.story({
  args: { event: teammateComment },
  async play({ canvas }) {
    await canvas.findByText("Grace Hopper")
    await expect(canvas.queryByText("You")).toBeNull()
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

const staleEvent = (checker: "Claude" | "Codex", own: boolean) =>
  ({
    type: "decision_stale",
    workstreamId: coreWorkstream.id,
    decisionId: entryId(3),
    author: { type: "agent", name: checker },
    checkId: entryId(30),
    turn: { id: own ? sessionId(1) : sessionId(2), turn: 8 },
    reason: "Turn 8 moved timestamps to seconds, so **millisecond timestamps** no longer hold."
  }) as const

/**
 * A checker, here Codex's, found that a turn of this session upended an
 * approved decision: the decision, the turn, and the checker's reason.
 */
export const DecisionStale = meta.story({
  args: {
    event: staleEvent("Codex", true),
    sessionId: sessionId(1),
    decisionName: () => "Keep millisecond timestamps"
  },
  async play({ canvas }) {
    await canvas.findByRole("article", { name: "Decision stale" })
  }
})

DecisionStale.test(
  "names the checker, the turn as this session's, the decision and the reason",
  noSnapshot,
  async ({ canvas }) => {
    const card = within(canvas.getByRole("article", { name: "Decision stale" }))
    await expect(card.getByText(/Codex, checking turn 8 of this session/)).toBeVisible()
    await expect(card.getByRole("link", { name: "Keep millisecond timestamps" })).toBeVisible()
    await expect(card.getByText("millisecond timestamps")).toBeVisible()
    await expect(card.queryByRole("link", { name: "another session" })).toBeNull()
  }
)

/** Claude's checker found that another session's turn upended it: that session is a link. */
export const DecisionStaleByClaude = meta.story({
  args: {
    event: staleEvent("Claude", false),
    sessionId: sessionId(1),
    decisionName: () => "Keep millisecond timestamps"
  },
  async play({ canvas }) {
    await canvas.findByRole("link", { name: "another session" })
  }
})

/** A Jira issue's status moved, by someone Jira vouches for: its name and its state. */
export const JiraStatusChanged = meta.story({
  args: { event: jiraStatusChanged, forgeItem: () => ({ ...jiraIssueRead, cursor: 1 }) },
  async play({ canvas }) {
    await canvas.findByRole("article", { name: "Issue moved to In Review" })
  }
})

JiraStatusChanged.test(
  "names the issue by its title and key, with its status and state",
  noSnapshot,
  async ({ canvas }) => {
    const card = within(canvas.getByRole("article", { name: "Issue moved to In Review" }))
    await expect(
      card.getByRole("button", { name: "Rotate the webhook signing secret" })
    ).toBeVisible()
    await expect(card.getByText("OPS-42")).toBeVisible()
    await expect(card.getByText("moved to In Review, which is open")).toBeVisible()
    await expect(card.getByText("Status: In Review")).toBeVisible()
    await expect(card.getByText("Open")).toBeVisible()
    await expect(card.getByText("Vouched for")).toBeVisible()
  }
)

/** A comment on a Jira issue by someone who can be assigned its issues. */
export const JiraCommentVouched = meta.story({
  args: { event: jiraCommentVouched, forgeItem: () => ({ ...jiraIssueRead, cursor: 1 }) },
  async play({ canvas }) {
    await canvas.findByText("Priya Lead")
  }
})

/** A comment by an author Jira hides: not named, not vouched for, and marked. */
export const JiraCommentHidden = meta.story({
  args: { event: jiraCommentHidden, forgeItem: () => ({ ...jiraIssueRead, cursor: 1 }) },
  async play({ canvas }) {
    await canvas.findByText("someone Jira doesn't name")
  }
})

JiraCommentHidden.test(
  "says the comment is from someone Jira does not vouch for",
  noSnapshot,
  async ({ canvas }) => {
    await expect(
      canvas.getByText("Their comment, from someone Jira does not vouch for", { exact: false })
    ).toBeVisible()
    await expect(canvas.getByText("Not vouched for")).toBeVisible()
  }
)
