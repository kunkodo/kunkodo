import { expect, it } from "vitest"
import { simpleCommands, withoutPrefixes } from "./ShellCommand.ts"

it("keeps quoted text and skips here-document bodies and redirections", () => {
  expect(
    simpleCommands(
      "cat >body <<-'EOF'\n\tgh pr create\n\tEOF\ngh issue create -t 'a; b' 2>&1 | tail -1"
    )
  ).toEqual({
    complete: true,
    commands: [
      { args: ["cat"], separator: "\n" },
      { args: ["gh", "issue", "create", "-t", "a; b"], separator: "|" },
      { args: ["tail", "-1"], separator: "" }
    ]
  })
})

it("exposes simple commands in a group and marks aggregate status ambiguous", () => {
  expect(simpleCommands("(cd repo && git push)")).toEqual({
    complete: false,
    commands: [
      { args: ["cd", "repo"], separator: "&&", nested: true },
      { args: ["git", "push"], separator: ")", nested: true }
    ]
  })
})

it("removes utility prefixes and skips command lookup", () => {
  expect(withoutPrefixes(["CI=1", "timeout", "30", "gh", "pr", "create"]).args).toEqual([
    "gh",
    "pr",
    "create"
  ])
  expect(withoutPrefixes(["command", "-v", "gh"]).args).toEqual([])
})
