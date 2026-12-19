// Rows as the Agent Manager sends them, for tests and stories only.
import type {
  AgentDefaults,
  AgentOptions,
  AgentStatus,
  Project,
  ProjectId,
  SessionId,
  SessionSummary
} from "@kunkodo/protocol"

/** A UUIDv7-shaped id whose last digits are `n`, so that ids sort by `n`. */
const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`

export const projectId = (n: number) => uuid("01a28000", n) as ProjectId
export const sessionId = (n: number) => uuid("01a28001", n) as SessionId

/** Noon, 16 December 2026, in Unix milliseconds. */
export const now = Date.UTC(2026, 11, 16, 12)

export const project = (n: number, fields: Partial<Project> = {}): Project => ({
  id: projectId(n),
  name: `project-${n}`,
  path: `/Users/engineer/code/project-${n}`,
  createdAt: now - 86_400_000 + n,
  ...fields
})

export const session = (n: number, fields: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sessionId(n),
  projectId: projectId(1),
  agent: "claude",
  title: `Session ${n}`,
  checkout: {
    type: "worktree",
    path: `/Users/engineer/code/project-1/.kunkodo/worktrees/${n}`,
    branch: `kunkodo/${sessionId(n)}`,
    removed: false
  },
  state: "idle",
  headCursor: 10,
  config: { mode: "default" },
  createdAt: now - 3_600_000 + n * 1000,
  updatedAt: now - 3_600_000 + n * 1000,
  pendingPermissions: 0,
  pendingQuestions: 0,
  ...fields
})

export const readyStatus: Record<"claude" | "codex", AgentStatus> = {
  claude: {
    found: true,
    path: "/usr/local/bin/claude",
    version: "2.1.330",
    requiredVersion: "2.1.326",
    loggedIn: true,
    plan: "max"
  },
  codex: {
    found: true,
    path: "/usr/local/bin/codex",
    version: "0.177.4",
    requiredVersion: "0.177.4",
    loggedIn: true,
    plan: "pro"
  }
}

// The modes as the drivers offer them (ClaudeDriver.ts, CodexDriver.ts).
export const claudeOptions: AgentOptions = {
  modes: [
    {
      id: "default",
      name: "Ask",
      description:
        "Asks you before edits and commands. Your own Claude Code rules and hooks can still allow one without asking.",
      loosens: false
    },
    {
      id: "acceptEdits",
      name: "Accept edits",
      description:
        "Changes files in the session's folder without asking. It asks before other commands, unless your own Claude Code rules or hooks allow them.",
      loosens: true
    },
    {
      id: "plan",
      name: "Plan",
      description:
        "Reads and plans, and asks you to approve the plan before it changes files. Where Claude Code has an automatic mode, its classifier can let commands run meanwhile without asking you.",
      loosens: true
    },
    {
      id: "dontAsk",
      name: "Don't ask",
      description:
        "Never asks for permission. What your own Claude Code rules and hooks do not allow is refused.",
      loosens: false
    },
    {
      id: "auto",
      name: "Auto",
      description:
        "Claude Code's classifier decides in your place what may run, and asks you when it cannot decide.",
      loosens: true
    },
    {
      id: "bypassPermissions",
      name: "Full access",
      description: "Edits and commands run without approval.",
      loosens: true
    }
  ],
  models: [
    // Claude Code's picker: it does not say which model a session without one
    // gets, since the engineer's own settings can choose it.
    { id: "default", name: "Default (recommended)", description: "Opus for most work." },
    { id: "opus", name: "Opus", description: "The most capable model." },
    { id: "haiku", name: "Haiku", description: "The fastest model." }
  ],
  modelsFrom: "agent"
}

export const codexOptions: AgentOptions = {
  modes: [
    {
      id: "read-only",
      name: "Read only",
      description:
        "Reads, and asks you before it changes anything. Your own Codex rules, hooks and trusted projects can still allow a change without asking.",
      loosens: false
    },
    {
      id: "workspace",
      name: "Workspace",
      description:
        "Works in the session's folder, and asks you to go beyond it. Your own Codex settings can widen that sandbox, or allow more without asking.",
      loosens: false
    },
    {
      id: "workspace-never-ask",
      name: "Workspace, never ask",
      description:
        "Works in the session's folder without permission prompts. What the sandbox stops fails, usually a commit too. What your own Codex settings allow still runs.",
      loosens: false
    },
    {
      id: "auto",
      name: "Auto",
      description:
        "As Workspace, but Codex's automatic reviewer answers permission requests in your place.",
      loosens: true
    },
    {
      id: "full-access",
      name: "Full access",
      description: "No sandbox, and no permission prompts.",
      loosens: true
    }
  ],
  models: [
    {
      id: "gpt-5.5-codex",
      name: "GPT-5.5 Codex",
      description: "For most coding work.",
      isDefault: true
    },
    { id: "gpt-5.5-mini", name: "GPT-5.5 mini" }
  ],
  modelsFrom: "agent"
}

export const defaults: Record<"claude" | "codex", AgentDefaults> = {
  claude: { mode: "default", standardMode: "default" },
  codex: { mode: "workspace", standardMode: "workspace" }
}
