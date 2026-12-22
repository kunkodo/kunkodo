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

const cases = [
  ["gh pr create --title New --body-file - <<'EOF'\nignored\nEOF", pr, "pull_request_opened", pr],
  ["gh pr merge 12 --repo team/project --squash", "", "merged", pr],
  [
    "gh pr merge 12 --squash",
    "✓ Squashed and merged pull request team/project#12 (Add auto-merge support)",
    "merged",
    pr
  ],
  ["git push && gh pr create --fill -R team/project", pr, "pull_request_opened", pr],
  [
    "cat > body.md <<'EOF'\nIssue body\nEOF\ngh issue create -R team/project --body-file body.md | tail -1",
    issue,
    "issue_opened",
    issue
  ],
  [
    "cat body.md && tea pulls create --repo gitea.test/team/project --title New",
    `URL: ${teaPr}`,
    "pull_request_opened",
    teaPr
  ],
  ["gh issue comment 12 --body done", `${pr}#issuecomment-2`, "commented", pr],
  [
    "gh api repos/{owner}/{repo}/issues --input body.json",
    JSON.stringify({ html_url: issue }),
    "issue_opened",
    issue
  ],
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
  ["tea comment 12 done", `${teaIssue}#issuecomment-3`, "commented", teaIssue]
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
  return actions
}

for (const name of ["Bash", "shell"] as const) {
  it.each(cases)(`${name} recognizes %s`, (command, output, action, target) => {
    expect(shell(name, command, output).result).toMatchObject([
      { action, toolCallId, link: { target } }
    ])
  })

  it.each([
    ["echo 'gh pr create'", pr],
    ["cat <<EOF\ngh pr create\nEOF", pr],
    [`gh pr create || echo ${pr}`, pr],
    ["gh pr create --fill", `A pull request already exists:\n${pr}`],
    [`gh pr merge ${pr}`, ""],
    [`gh pr merge ${pr} -m --auto`, ""],
    [`gh pr merge ${pr} -r --auto`, ""],
    [`gh pr merge ${pr} -s -d --auto`, ""],
    [`gh pr comment -w ${pr}`, ""],
    ["gh api -XGET repos/team/project/pulls -f state=open", JSON.stringify([{ html_url: pr }])],
    ["gh api -XPOST repos/team/project/pulls/12/comments", JSON.stringify([{ html_url: pr }])],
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
    expect(shell(name, command, output).result).toEqual([])
  })
  it(`${name} excludes failed and cancelled calls`, () => {
    expect(shell(name, "gh pr create", pr, "failed").result).toEqual([])
    expect(shell(name, "gh pr create", pr, "cancelled").result).toEqual([])
  })
}

it("requires Codex exit code zero even with a completed status", () => {
  expect(shell("shell", "gh pr create", pr, "completed", 1).result).toEqual([])
})

for (const name of ["Bash", "shell"] as const) {
  it.each([
    ["git commit -m x && git push origin main", [], "origin"],
    ["git push 2>&1 | tail -2", [], undefined],
    ["git -C inner push -u origin main", ["inner"], "origin"],
    ["cd repo && git -C inner push -u origin main", ["repo", "inner"], "origin"],
    [
      "cd /work/repo && git add -A && git commit -m work && git push -q origin main",
      ["/work/repo"],
      "origin"
    ],
    ["git push -f origin main", [], "origin"],
    ["git push -q origin main", [], "origin"],
    ["git push -d origin main", [], "origin"],
    ["git push -o notice origin main", [], "origin"]
  ] as const)(`${name} finds a push candidate in %s`, (command, directories, remote) => {
    const actions = shell(name, command, "")
    expect(actions.result).toEqual([])
    expect(actions.observations).toEqual([
      {
        toolCallId,
        directories,
        ...(remote === undefined ? {} : { remote })
      }
    ])
  })

  it(`${name} keeps the literal directory of an unqualified forge command`, () => {
    const actions = shell(name, "cd repo && env GH_PROMPT_DISABLED=1 gh issue create", issue)
    expect(actions.observations).toMatchObject([
      {
        checkoutCandidate: { action: "issue_opened", toolCallId, link: { target: issue } },
        directoryChanges: ["repo"]
      }
    ])
  })

  it.each(["-n", "-nf", "-fn", "-un", "--dry-run"])(`${name} excludes a push with %s`, (flag) => {
    expect(shell(name, `git push ${flag} origin main`, "").observations).toEqual([])
  })

  it.each([
    "cd ../other || exit 1; git push",
    "pushd ../other && git push",
    "cd repo; git push",
    "cd repo\ngit push",
    "(cd repo && git push)",
    "cd repo && git status || git push",
    'cd "$ROOT" && git push'
  ])(`${name} leaves a shell directory change unresolved in %s`, (command) =>
    expect(shell(name, command, "").observations).toEqual([])
  )
  it(`${name} attributes a forge write that names its repository after an unresolved directory change`, () => {
    expect(
      shell(name, "cd ../other; gh issue create -R team/project --title t --body b", issue).result
    ).toEqual([
      expect.objectContaining({
        action: "issue_opened",
        link: expect.objectContaining({ target: issue })
      })
    ])
    expect(shell(name, 'cd "$ROOT" && gh pr create --repo team/project --fill', pr).result).toEqual(
      [
        expect.objectContaining({
          action: "pull_request_opened",
          link: expect.objectContaining({ target: pr })
        })
      ]
    )
    expect(
      shell(name, "cd ../other; gh issue create --title t --body b", issue).observations
    ).toEqual([])
    expect(
      shell(name, "cd ../other; git push && gh pr create -R team/project", pr).observations
    ).toEqual([expect.objectContaining({ action: "pull_request_opened" })])
  })
  it(`${name} rejects unrelated result addresses in compound writes`, () => {
    expect(
      shell(name, "git push && gh pr create -R team/project", pr.replace("team/", "other/")).result
    ).toEqual([])
    expect(
      shell(
        name,
        "git push && gh pr create -R team/project",
        pr.replace("github.com", "elsewhere.test").replace("/pull/", "/pulls/")
      ).result
    ).toEqual([])
    expect(shell(name, "git push && gh pr create -R team/project", issue).result).toEqual([])
    expect(
      shell(name, "gh pr create -R team/project; (gh pr view -R team/project)", pr).observations
    ).toEqual([])
  })

  it(`${name} excludes failed and cancelled pushes`, () => {
    expect(shell(name, "git push", "", "failed").observations).toEqual([])
    expect(shell(name, "git push", "", "cancelled").observations).toEqual([])
  })
}

it("uses Codex replacement content for the printed item", () => {
  const actions = new PointerActions()
  actions.add({ name: "shell", toolCallId, rawInput: { command: "gh pr create" } })
  actions.chunk(toolCallId, { type: "content", content: { type: "text", text: "incomplete" } })
  actions.add({
    toolCallId,
    status: "completed",
    rawOutput: { exitCode: 0 },
    content: [{ type: "content", content: { type: "text", text: pr } }]
  })
  expect(actions.result).toMatchObject([{ action: "pull_request_opened", link: { target: pr } }])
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

const jiraIssue = "https://test.atlassian.net/browse/ABC-12"
const jiraCloud = "11111111-2222-4333-8444-555555555555"

for (const driver of ["Claude", "Codex"]) {
  it.each([
    ["atlassian", "createJiraIssue", {}, { url: jiraIssue }, "issue_opened"],
    [
      "claude_ai_Atlassian",
      "createJiraIssue",
      { cloudId: "https://test.atlassian.net", projectKey: "ABC" },
      {
        id: "10012",
        key: "ABC-12",
        self: `https://api.atlassian.com/ex/jira/${jiraCloud}/rest/api/3/issue/10012`
      },
      "issue_opened"
    ],
    [
      "atlassian",
      "addCommentToJiraIssue",
      { cloudId: "test.atlassian.net", issueIdOrKey: "abc-12" },
      { id: "10100", body: "See https://test.atlassian.net/browse/ABC-99" },
      "commented"
    ],
    [
      "atlassian",
      "addOrEditJiraIssueComment",
      { issueIdOrKey: jiraIssue, commentBody: "Shipped." },
      { commentId: "10100", body: "Shipped. See https://test.atlassian.net/browse/ABC-99" },
      "commented"
    ],
    [
      "atlassian",
      "addOrEditJiraIssueComment",
      { cloudId: "test.atlassian.net", issueIdOrKey: "ABC-12", commentBody: "Hi" },
      {
        id: "10101",
        self: `https://api.atlassian.com/ex/jira/${jiraCloud}/rest/api/3/issue/10012/comment/10101`
      },
      "commented"
    ],
    [
      "atlassian",
      "createJiraIssue",
      { cloudId: jiraCloud, projectKey: "ABC" },
      { id: "10012", key: "ABC-12", self: "https://test.atlassian.net/rest/api/3/issue/10012" },
      "issue_opened"
    ],
    [
      "atlassian-mcp-server",
      "addCommentToJiraIssue",
      { cloudId: jiraCloud, issueIdOrKey: "ABC-12" },
      { result: { webUrl: `${jiraIssue}?focusedCommentId=10100` } },
      "commented"
    ]
  ] as const)(
    `${driver} recognizes Atlassian MCP %s %s on an atlassian.net site`,
    (server, tool, args, result, action) => {
      const actions = new PointerActions()
      const call = { toolCallId, name: `mcp__${server}__${tool}`, rawInput: args }
      actions.add({ ...call, status: "in_progress" })
      actions.add({
        ...(driver === "Claude" ? { toolCallId } : call),
        status: "completed",
        rawOutput: JSON.stringify(result)
      })
      expect(actions.result).toEqual([
        {
          action,
          toolCallId,
          link: {
            kind: "issue",
            target: jiraIssue,
            forge: { provider: "jira", repo: "ABC", number: 12 }
          }
        }
      ])
    }
  )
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
  ["mcp__unknown__createJiraIssue", {}, { url: jiraIssue }, "completed"],
  // A cloudId alone names no site the Agent Manager knows.
  ["mcp__atlassian__createJiraIssue", { cloudId: jiraCloud }, { key: "ABC-12" }, "completed"],
  // A site the engineer added is the Coordinator's to know.
  [
    "mcp__atlassian__createJiraIssue",
    { cloudId: "jira.example.test" },
    { key: "ABC-12" },
    "completed"
  ],
  [
    "mcp__atlassian__addCommentToJiraIssue",
    { cloudId: "test.atlassian.net", issueIdOrKey: "10012" },
    { id: "1" },
    "completed"
  ],
  // Another issue's address.
  [
    "mcp__atlassian__addCommentToJiraIssue",
    { issueIdOrKey: "ABC-13" },
    { url: jiraIssue },
    "completed"
  ],
  ["mcp__atlassian__createJiraIssue", {}, { url: jiraIssue, isError: true }, "completed"],
  // An address at another site than the request names.
  [
    "mcp__atlassian__addCommentToJiraIssue",
    { cloudId: "alpha.atlassian.net", issueIdOrKey: "ABC-12" },
    { id: "1", webUrl: "https://beta.atlassian.net/browse/ABC-12" },
    "completed"
  ],
  [
    "mcp__atlassian__createJiraIssue",
    { cloudId: "alpha.atlassian.net" },
    { key: "ABC-12", self: "x", url: "https://beta.atlassian.net/browse/ABC-12" },
    "completed"
  ],
  // Jira's own failure, though the call completed.
  [
    "mcp__atlassian__addCommentToJiraIssue",
    { cloudId: "test.atlassian.net", issueIdOrKey: "ABC-12" },
    {
      errorMessages: ["Issue does not exist or you do not have permission to see it."],
      errors: {}
    },
    "completed"
  ],
  [
    "mcp__atlassian__createJiraIssue",
    { cloudId: "test.atlassian.net" },
    { errorMessages: [], errors: { summary: "You must specify a summary of the issue." } },
    "completed"
  ],
  // A site's REST `self` that contradicts the request's site.
  [
    "mcp__atlassian__createJiraIssue",
    { cloudId: "https://alpha.atlassian.net" },
    { key: "ABC-12", self: "https://beta.atlassian.net/rest/api/3/issue/10001" },
    "completed"
  ],
  // The request's issue address and the result's disagree.
  [
    "mcp__atlassian__addOrEditJiraIssueComment",
    { issueIdOrKey: "https://test.atlassian.net/browse/ABC-12", commentBody: "Hi" },
    { commentId: "10100", url: "https://test.atlassian.net/browse/ABC-99" },
    "completed"
  ],
  // A same-site REST `self` of another issue.
  [
    "mcp__atlassian__addOrEditJiraIssueComment",
    { cloudId: "test.atlassian.net", issueIdOrKey: "ABC-12" },
    { id: "1", self: "https://test.atlassian.net/rest/api/3/issue/ABC-99/comment/1" },
    "completed"
  ],
  // An edit of a comment the call names is no new comment.
  [
    "mcp__atlassian__addOrEditJiraIssueComment",
    { cloudId: "test.atlassian.net", issueIdOrKey: "ABC-12", commentId: "10100" },
    { id: "10100", self: "x" },
    "completed"
  ],
  // Nothing in the result says a comment was made.
  [
    "mcp__atlassian__addCommentToJiraIssue",
    { cloudId: "test.atlassian.net", issueIdOrKey: "ABC-12" },
    { message: "Done" },
    "completed"
  ],
  ["mcp__atlassian__createJiraIssue", {}, { url: jiraIssue }, "failed"],
  [
    "mcp__atlassian__getJiraIssue",
    { cloudId: "test.atlassian.net" },
    { key: "ABC-12" },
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

it("records a Claude Bash push candidate from the command and leaves out the SDK classification", () => {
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
  expect(actions.observations).toEqual([{ toolCallId: ownId("push"), directories: [] }])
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
