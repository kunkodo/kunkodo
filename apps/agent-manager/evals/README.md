# Kunkodo MCP usage eval

Run by hand from the workspace root. Each trial starts a real Agent Manager and
Workstream Coordinator, opens a new session with the installed Claude Code or
Codex CLI, and cleans up its scratch repository, client homes and databases.

```sh
pnpm --filter @kunkodo/agent-manager eval
```

Use `KUNKODO_EVAL_REPETITIONS` to set trials per scenario and agent (default
`3`). Models default to Claude `haiku` and Codex `gpt-6-luna`. Set
`KUNKODO_EVAL_CLAUDE_MODEL` and `KUNKODO_EVAL_CODEX_MODEL` to select other
installed models. Keep these settings fixed when comparing runs.

The clients use temporary homes with fresh settings. Supply authentication for
the eval through `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, or give
`KUNKODO_EVAL_CLAUDE_AUTH_FILE` an absolute path to an existing Claude
credentials file. Give `KUNKODO_EVAL_CODEX_AUTH_FILE` an absolute path to a
Codex `auth.json` created with file-backed credentials. For login sessions that
refresh tokens, use credentials from a separate eval login. Credentials files
are copied into each trial's private home. The eval also forwards
`OPENAI_API_KEY` to Codex if set.

The eval prints a summary and writes the prompts' observations, tool calls,
approval outcomes, Coordinator entries, and scores to
`apps/agent-manager/dist/evals/<timestamp>.json`. Set `KUNKODO_EVAL_OUTPUT` to
an absolute path to retain a baseline across builds. Compare the summaries using
the recorded models, repetition counts and source digest. Failures make the
command exit nonzero. Trials blocked by setup, login, or MCP connectivity are
counted separately and excluded from pass rates.

The scorer checks the session feed and the stored record. It uses a conservative
phrase match for acknowledgment and refusal disclosures, so review the saved
text when a paraphrase looks like a false negative. Claude's SDK supplies a USD
estimate. Codex's session feed supplies context usage, so the report leaves its
cost blank. There is no separate model judge.
