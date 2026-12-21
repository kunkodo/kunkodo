import { ToolCallId, type ToolCallUpdate } from "@kunkodo/protocol"
import { expect, it } from "vitest"
import { ClaudeMessages } from "./drivers/ClaudeMessages.ts"
import { CodexMessages } from "./drivers/CodexMessages.ts"
import { NativeIds, ownId } from "./drivers/NativeIds.ts"
import { PointerActions } from "./PointerActions.ts"

const toolCallId = ToolCallId.make("call-1")
const pr = "https://github.com/team/project/pull/12"
const issue = "https://github.com/team/project/issues/12"
const teaPr = "https://gitea.test/team/project/pulls/12"
const teaIssue = "https://gitea.test/team/project/issues/12"
const commit = "https://github.com/team/project/commit/2222222"

const cases = [
  ["gh pr create --title New --body-file - <<'EOF'\nignored\nEOF", pr, "pull_request_opened", pr],
  ["cd repo && env GH_PROMPT_DISABLED=1 gh issue create", issue, "issue_opened", issue],
  ["gh pr merge 12 --squash", "✓ Squashed and merged pull request team/project#12", "merged", pr],
  ["gh pr comment 12 --body 'See you'", `${pr}#issuecomment-3`, "commented", pr],
  ["gh pr comment 12 --body 'See you'", "Commented on team/project#12", "commented", pr],
  ["gh pr review --repo team/project --approve 12", "", "commented", pr],
  [`gh issue comment ${issue} --body done`, "", "commented", issue],
  [
    "gh api repos/team/project/pulls -f title=test",
    JSON.stringify({ html_url: pr }),
    "pull_request_opened",
    pr
  ],
  ["gh api -X POST repos/team/project/issues", '{"number":12}', "issue_opened", issue],
  [
    "gh api repos/team/project/issues/12/comments -f body=done",
    JSON.stringify({ html_url: `${pr}#issuecomment-3` }),
    "commented",
    pr
  ],
  [
    "gh api repos/team/project/pulls/12/reviews -X POST",
    JSON.stringify({ state: "APPROVED", html_url: pr }),
    "commented",
    pr
  ],
  ["gh api repos/team/project/pulls/12/merge --method=PUT", '{"merged":true}', "merged", pr],
  ["tea pulls create --title New", `URL: ${teaPr}`, "pull_request_opened", teaPr],
  ["tea issues create --title New", `URL: ${teaIssue}`, "issue_opened", teaIssue],
  ["tea comment 12 done", `${teaIssue}#issuecomment-3`, "commented", teaIssue],
  [
    "git push origin main",
    "To git@github.com:team/project.git\n   1111111..2222222  main -> main",
    "pushed",
    commit
  ],
  [
    "git push origin main",
    "To ssh://git@gitea.test:2222/team/project.git\n + 1111111...2222222  main -> main (forced update)",
    "pushed",
    "https://gitea.test/team/project/commit/2222222"
  ]
] as const

function shell(
  name: "Bash" | "shell",
  command: string,
  output: string,
  status: ToolCallUpdate["status"] = "completed",
  exitCode = 0
) {
  const actions = new PointerActions()
  actions.add({
    toolCallId,
    name,
    status: "in_progress",
    rawInput: {
      command: name === "shell" ? `/bin/bash -lc "${command.replaceAll('"', '\\"')}"` : command
    }
  })
  if (name === "shell") {
    for (const text of [output.slice(0, 10), output.slice(10)])
      actions.chunk(toolCallId, { type: "content", content: { type: "text", text } })
  }
  actions.add({ toolCallId, status, rawOutput: name === "Bash" ? output : { exitCode } })
  return actions.result
}

for (const name of ["Bash", "shell"] as const) {
  it.each(cases)(`${name} recognizes %s`, (command, output, action, target) => {
    expect(shell(name, command, output)).toMatchObject([{ action, toolCallId, link: { target } }])
  })

  it.each([
    ["echo 'gh pr create'", pr],
    ["cat <<EOF\ngh pr create\nEOF", pr],
    ["gh pr create || true", pr],
    ["! gh pr create", pr],
    ["command -v gh pr create", pr],
    [`env --help gh pr comment ${pr}`, "Usage: env [OPTION]..."],
    ["gh pr create &", pr],
    ["gh pr create --web", pr],
    ["gh pr merge --auto 12", pr],
    ["gh pr merge 12 -R team/project", "✓ Added to the merge queue"],
    ["gh pr merge 12 -R team/project", "Pull request is already merged"],
    ["gh api repos/team/project/pulls", pr],
    ["gh api -X PUT repos/team/project/pulls/12/merge", '{"merged":false}'],
    ["gh api -X POST repos/team/project/pulls/12/reviews", '{"state":"PENDING"}'],
    ["gh api -X POST repos/team/project/issues/12/comments", '{"id":34}'],
    ["git push --dry-run", "To https://github.com/team/project.git\n1111111..2222222 main -> main"],
    ["git push", "To https://github.com/team/project.git\n * [new branch] main -> main"],
    ["git push", "Everything up-to-date"]
  ])(`${name} does not infer an action from %s`, (command, output) => {
    expect(shell(name, command, output)).toEqual([])
  })
  it(`${name} excludes failed and cancelled calls`, () => {
    expect(shell(name, "gh pr create", pr, "failed")).toEqual([])
    expect(shell(name, "gh pr create", pr, "cancelled")).toEqual([])
  })
}

it("requires Codex exit code zero even with a completed status", () => {
  expect(shell("shell", "gh pr create", pr, "completed", 1)).toEqual([])
})

it("uses Codex's replacement content and the same commit only once per push", () => {
  const actions = new PointerActions()
  actions.add({ name: "shell", toolCallId, rawInput: { command: "git push" } })
  actions.chunk(toolCallId, { type: "content", content: { type: "text", text: "main -> main" } })
  actions.add({
    toolCallId,
    status: "completed",
    rawOutput: { exitCode: 0 },
    content: [
      {
        type: "content",
        content: {
          type: "text",
          text: "To https://user:password@github.com/team/project.git\n1111111..2222222 main -> main\n1111111..2222222 other -> other\n2222222..3333333 third -> third"
        }
      }
    ]
  })
  expect(actions.result.map(({ link }) => link.target)).toEqual([
    commit,
    commit.replace("2222222", "3333333")
  ])
})

for (const driver of ["Claude", "Codex"]) {
  it.each([
    ["create_pull_request", {}, { url: pr }, "pull_request_opened", pr],
    ["create_issue", {}, { html_url: issue }, "issue_opened", issue],
    ["issue_write", { method: "create" }, { url: issue }, "issue_opened", issue],
    [
      "add_issue_comment",
      { issue_number: 12 },
      { html_url: pr + "#issuecomment-2" },
      "commented",
      pr
    ],
    ["pull_request_review_write", { method: "submit_pending" }, { html_url: pr }, "commented", pr],
    ["merge_pull_request", { pullNumber: 12 }, { merged: true, sha: "2222222" }, "merged", pr]
  ] as const)(`${driver} recognizes GitHub MCP %s`, (tool, args, result, action, target) => {
    const actions = new PointerActions()
    const call = {
      toolCallId,
      name: `mcp__github__${tool}`,
      rawInput: { owner: "team", repo: "project", ...args }
    }
    actions.add({ ...call, status: "in_progress" })
    actions.add({
      ...(driver === "Claude" ? { toolCallId } : call),
      status: "completed",
      rawOutput: JSON.stringify(result)
    })
    expect(actions.result).toMatchObject([{ action, link: { target }, toolCallId }])
  })
}

it("uses the GitHub MCP review confirmation with the request's pull number", () => {
  const actions = new PointerActions()
  actions.add({
    toolCallId,
    name: "mcp__github__pull_request_review_write",
    rawInput: {
      owner: "team",
      repo: "project",
      pullNumber: 12,
      method: "submit_pending",
      event: "APPROVE"
    },
    status: "completed",
    rawOutput: "pending pull request review successfully submitted"
  })
  expect(actions.result).toMatchObject([{ action: "commented", link: { target: pr } }])
})

it.each([
  ["mcp__unknown__create_pull_request", {}, { url: pr }, "completed"],
  [
    "mcp__atlassian__createJiraIssue",
    {},
    { url: "https://test.atlassian.net/browse/ABC-12" },
    "completed"
  ],
  [
    "mcp__atlassian__addCommentToJiraIssue",
    {},
    { url: "https://test.atlassian.net/browse/ABC-12" },
    "completed"
  ],
  ["mcp__github__create_pull_request", {}, { url: pr }, "cancelled"],
  ["mcp__github__create_pull_request", {}, { url: pr }, "failed"],
  ["mcp__github__create_pull_request", {}, { url: pr, isError: true }, "completed"],
  ["mcp__github__merge_pull_request", {}, { merged: false, url: pr }, "completed"],
  ["mcp__github__pull_request_review_write", { method: "create" }, { url: pr }, "completed"],
  ["mcp__github__issue_write", { method: "update" }, { url: issue }, "completed"]
] as const)("ignores non-actions from %s", (name, rawInput, result, status) => {
  const actions = new PointerActions()
  actions.add({ toolCallId, name, rawInput, status, rawOutput: JSON.stringify(result) })
  expect(actions.result).toEqual([])
})

it("records a Claude Bash push from its output instead of the SDK classification", () => {
  const actions = new PointerActions()
  const messages = new ClaudeMessages("/repo", new NativeIds(), (update) => {
    if (update.sessionUpdate === "tool_call_update") actions.add(update)
  })
  messages.assistant({
    message: {
      id: "m",
      content: [
        {
          type: "tool_use",
          id: "push",
          name: "Bash",
          input: { command: "git push" }
        }
      ]
    }
  })
  messages.user({
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "push",
          is_error: false,
          content: "To https://github.com/team/project.git\n1111111..2222222 main -> main"
        }
      ]
    },
    tool_use_result: { gitOperation: { push: { branch: "main" } } }
  })
  expect(actions.result).toMatchObject([{ action: "pushed", link: { target: commit } }])
})

it("reads GitHub MCP results from the drivers' native tool notifications", () => {
  const actions = new PointerActions()
  const claude = new ClaudeMessages("/repo", new NativeIds(), (update) => {
    if (update.sessionUpdate === "tool_call_update") actions.add(update)
  })
  const codex = new CodexMessages(
    "/repo",
    new NativeIds(),
    (update) => {
      if (update.sessionUpdate === "tool_call_update") actions.add(update)
    },
    () => false
  )
  const input = { owner: "team", repo: "project" }
  claude.assistant({
    message: {
      id: "m",
      content: [
        {
          type: "tool_use",
          id: "claude",
          name: "mcp__github__create_pull_request",
          input
        }
      ]
    }
  })
  claude.user({
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "claude",
          is_error: false,
          content: [{ type: "text", text: JSON.stringify({ url: pr }) }]
        }
      ]
    }
  })
  for (const isError of [true, false]) {
    codex.receive("item/completed", {
      item: {
        type: "mcpToolCall",
        id: "codex-" + isError,
        server: "github",
        tool: "create_issue",
        arguments: input,
        status: "completed",
        result: { isError, content: [], structuredContent: { issue: { url: issue } } }
      }
    })
  }
  expect(actions.result).toMatchObject([
    { toolCallId: ownId("claude"), action: "pull_request_opened", link: { target: pr } },
    { toolCallId: "codex-false", action: "issue_opened", link: { target: issue } }
  ])
})
