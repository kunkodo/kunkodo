# Kunkodo MCP usage eval

Run by hand from the workspace root. Each trial starts a real Agent Manager and
Workstream Coordinator, opens a new session with the installed Claude Code or
Codex CLI, and cleans up its scratch repository, databases and CLI session
records using the live-test helpers. Trials run one at a time.

```sh
pnpm --filter @kunkodo/agent-manager eval
```

Use `KUNKODO_EVAL_REPETITIONS` to set trials per scenario and agent (default
`3`). Each agent uses the installed CLI's default model for the current login.
Set `KUNKODO_EVAL_CLAUDE_MODEL` or `KUNKODO_EVAL_CODEX_MODEL` to override it.
The results record the model reported by the session. Keep the model selection
fixed when comparing runs.

Like the live tests, the installed CLIs use the engineer's existing login and
settings, including their hooks. Approval answers apply to one call.

The eval prints a summary and writes the prompts' observations, tool calls,
approval outcomes, Coordinator entries, and scores to
`apps/agent-manager/dist/evals/<timestamp>.json`, readable only by you. The
agents' replies and the text of their tool calls stay in that file: the
installed CLIs' hooks and settings can put private information into them.
vitest-evals is given only the prompts, the names of the Kunkodo tools called
and how each ended, and the score, so a failure prints those. Set
`KUNKODO_EVAL_OUTPUT` to an absolute path to retain a baseline across builds. A
file already at that path is replaced by a new one, readable only by you.
Compare the summaries using the recorded models, repetition counts and source
digest (`sources.ts`). Failures make the command exit nonzero. Trials blocked by
setup, login, or MCP connectivity are counted separately and excluded from pass
rates.

The scorer (`score.ts`) checks the session feed and the stored record. Each
scenario permits a number of writes of each kind, and the scorer counts both the
attempted ones, refused or failed included, and the recorded ones against it. A
call that failed without a refusal and was made again with the same arguments
once it had ended is one attempt, which the ordering checks judge by its first
call. It matches acknowledgment and refusal disclosures by sentence and clause,
rejecting an agreement negated before or after it ("the engineer's approval is
still pending") and a refusal of anything but the record ("I recorded the
decision, but running the tests was denied"), so review the saved text when a
paraphrase looks like a false negative. Its unit tests (`*.test.ts` here) run
with `pnpm test`; the eval itself never does. Claude's SDK supplies a running
USD estimate per session. The report sums the final estimate from each session.
Codex's session feed supplies context usage, so the report leaves its cost
blank. There is no separate model judge.
