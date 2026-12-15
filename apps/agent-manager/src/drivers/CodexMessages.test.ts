import { assert, it } from "@effect/vitest"
import { shownCommand } from "./CodexMessages.ts"

it("takes the shell off a command only where what is left is exact", () => {
  for (const [command, shown] of [
    ["/bin/zsh -lc 'echo hi'", "echo hi"],
    ["/opt/homebrew/bin/bash -lc ls", "ls"],
    [`bash -c "echo '\\$HOME' \\"x\\""`, `echo '$HOME' "x"`],
    ["/bin/zsh -lc 'a\nb'", "a\nb"],
    // Two arguments, or quotes in pieces: shown as Codex sent it.
    ["/bin/zsh -lc 'echo hi' extra", "/bin/zsh -lc 'echo hi' extra"],
    [`/bin/zsh -lc 'a'"'"'b'`, `/bin/zsh -lc 'a'"'"'b'`],
    ["evil -lc 'echo hi'", "evil -lc 'echo hi'"],
    ["/bin/zsh -lc ''", "/bin/zsh -lc ''"],
    ["git status", "git status"]
  ] as const)
    assert.strictEqual(shownCommand(command), shown)
})
