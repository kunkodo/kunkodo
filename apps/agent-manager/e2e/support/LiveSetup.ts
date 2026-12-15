// Runs before each file of live tests. The drivers, the server and the CLIs
// inherit this process's environment: the engineer's own, but for this.
import { resolve } from "node:path"
import { repositoryVariables } from "./Environment.ts"

for (const name of repositoryVariables()) delete process.env[name]

// A CLI takes a relative one from the folder it runs in, so each would have
// another home, and the tests would clean up in the wrong one.
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
  const home = process.env[name]
  if (home) process.env[name] = resolve(home)
}
