// What the Agent Manager records of the core workstream's turns, for stories
// only (evidence-pointers-jira 0002, 0003, 0004): a turn's evidence, a
// checker's stale verdicts, and the outside actions an agent took.
import type { DecisionEvidence } from "@kunkodo/client"
import type { Entry, EntryId, EvidenceBody, Link, ProjectId } from "@kunkodo/protocol"
import { makeLink, ToolCallId } from "@kunkodo/protocol"
import { entryId } from "./fakeCoordinator.ts"
import { now, projectId, sessionId } from "./fixtures.ts"
import { commit, giteaIssue, jiraIssue, pullRequest } from "./forgeFixtures.ts"
import { coreWorkstream } from "./workstreamFixtures.ts"

const codex = { type: "agent", name: "Codex" } as const
const claude = { type: "agent", name: "Claude" } as const

type Evidence = Omit<EvidenceBody, "type" | "turn" | "decisions" | "lateDecisions" | "project">

/** What turn 3 of session 1 did: two commits, four files, and three test runs. */
export const turnEvidence: Evidence = {
  commits: [
    {
      sha: "4a1a352d319508c1b1369f5e1433c2402fda82f8",
      subject: "Derive each decision's status from the log"
    },
    {
      sha: "9b2e4c1f00aa6d7e8f90123456789abcdef01234",
      subject: "Test the status of a superseded decision"
    }
  ],
  files: [
    {
      path: "packages/protocol/src/DecisionStatus.ts",
      status: "modified",
      added: 84,
      removed: 12,
      hunks: [
        { oldStart: 1, oldLines: 20, newStart: 1, newLines: 42 },
        { oldStart: 88, oldLines: 6, newStart: 110, newLines: 58 }
      ]
    },
    {
      path: "packages/protocol/src/DecisionStatus.test.ts",
      status: "added",
      added: 140,
      removed: 0,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 140 }]
    },
    {
      path: "apps/workstream-coordinator/src/Store.ts",
      previousPath: "apps/workstream-coordinator/src/Db.ts",
      status: "renamed",
      added: 6,
      removed: 4,
      hunks: [{ oldStart: 12, oldLines: 4, newStart: 12, newLines: 6 }]
    },
    {
      path: "docs/status-diagram.png",
      status: "added",
      added: 0,
      removed: 0,
      binary: true,
      hunks: []
    }
  ],
  diff: "",
  cut: false,
  tests: [
    {
      command: "pnpm --filter @kunkodo/protocol test",
      result: "passed",
      toolCallId: ToolCallId.make("call-tests-1")
    },
    {
      command: "pnpm exec vitest run src/DecisionStatus.test.ts",
      result: "failed",
      toolCallId: ToolCallId.make("call-tests-2")
    },
    { command: "bun test", result: "unknown", toolCallId: ToolCallId.make("call-tests-3") }
  ],
  span: { fromCursor: 40, toCursor: 96 }
}

/** An evidence entry of the core workstream, as the Agent Manager writes it in the session's name. */
export const evidenceEntry = (
  n: number,
  fields: {
    readonly turn: { readonly id: ReturnType<typeof sessionId>; readonly turn: number }
    readonly decisions: ReadonlyArray<EntryId>
    readonly lateDecisions?: ReadonlyArray<EntryId>
    readonly author?: Entry["author"]
    readonly evidence?: Partial<Evidence>
  }
): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author: fields.author ?? codex,
  session: fields.turn,
  createdAt: now - 3_600_000 + n * 60_000,
  body: {
    type: "evidence",
    turn: fields.turn,
    decisions: fields.decisions,
    lateDecisions: fields.lateDecisions ?? [],
    project: projectId(1) as ProjectId,
    ...turnEvidence,
    ...fields.evidence
  }
})

/** A decision's view of evidence, as `workstreamHistory` gives it. */
export const decisionEvidence = (fields: Partial<DecisionEvidence> = {}): DecisionEvidence => ({
  entryId: entryId(40),
  commits: turnEvidence.commits,
  files: turnEvidence.files,
  cut: false,
  tests: turnEvidence.tests,
  span: turnEvidence.span,
  turn: { id: sessionId(1), turn: 3 },
  late: false,
  ...fields
})

/** A pointer entry: an outside action the Agent Manager saw an agent take, in its name. */
export const pointerEntry = (
  n: number,
  fields: {
    readonly action: string
    readonly link: Link
    readonly turn: { readonly id: ReturnType<typeof sessionId>; readonly turn: number }
    readonly author?: Entry["author"]
    readonly toolCallId?: string
  }
): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author: fields.author ?? codex,
  session: fields.turn,
  createdAt: now - 3_600_000 + n * 60_000,
  body: {
    type: "pointer",
    turn: fields.turn,
    action: fields.action,
    link: fields.link,
    toolCallId: ToolCallId.make(fields.toolCallId ?? `call-pointer-${n}`)
  }
})

/** Codex opened the pull request; Claude pushed a commit and commented on a Jira issue. */
export const pointerEntries: ReadonlyArray<Entry> = [
  pointerEntry(50, {
    action: "pull_request_opened",
    link: makeLink({ target: pullRequest.url }),
    turn: { id: sessionId(1), turn: 5 },
    toolCallId: "call-gh-pr-create"
  }),
  pointerEntry(51, {
    action: "pushed",
    link: makeLink({ target: commit.url }),
    turn: { id: sessionId(2), turn: 3 },
    author: claude
  }),
  pointerEntry(52, {
    action: "commented",
    link: makeLink({ target: jiraIssue.url }),
    turn: { id: sessionId(2), turn: 4 },
    author: claude
  })
]

/**
 * A check of turn 8 of session 1 that wrote no decision but touched the
 * files of decision 3, approved: Claude's checker found it upended.
 */
export const staleCheck: Entry = {
  id: entryId(30),
  workstreamId: coreWorkstream.id,
  author: claude,
  session: { id: sessionId(21), turn: 1 },
  createdAt: now - 3_600_000 + 30 * 60_000,
  body: {
    type: "check",
    checkedTurn: { id: sessionId(1), turn: 8 },
    results: [],
    stale: [
      {
        decisionId: entryId(3),
        verdict: "upended",
        reason: "Turn 8 moved every timestamp to seconds: millisecond timestamps no longer hold."
      }
    ],
    undeclared: ""
  }
}

/** Codex opened an issue at a Gitea; Claude merged the pull request. */
export const openedAndMerged: ReadonlyArray<Entry> = [
  pointerEntry(53, {
    action: "issue_opened",
    link: makeLink({ target: giteaIssue.url }),
    turn: { id: sessionId(1), turn: 6 }
  }),
  pointerEntry(54, {
    action: "merged",
    link: makeLink({ target: pullRequest.url }),
    turn: { id: sessionId(2), turn: 5 },
    author: claude
  })
]

/** Codex's checker found that turn 8 of session 1 kept decision 3's choice. */
export const holdsCheck: Entry = {
  ...staleCheck,
  id: entryId(31),
  author: codex,
  body: {
    type: "check",
    checkedTurn: { id: sessionId(1), turn: 8 },
    results: [],
    stale: [
      {
        decisionId: entryId(3),
        verdict: "holds",
        reason: "Turn 8 renamed the timestamp helper; it still stores milliseconds."
      }
    ],
    undeclared: ""
  }
}
