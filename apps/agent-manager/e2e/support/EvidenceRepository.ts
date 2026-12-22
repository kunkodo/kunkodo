import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { makeRepository } from "./BuiltServer.ts"
import { fixtureGit } from "./Environment.ts"
import { assertPlain } from "./LiveAgent.ts"

export const proofFile = "turn-proof.txt"
export const testCommand = "node --test turn.test.cjs"
export const changeProof = "echo changed > turn-proof.txt"

export function makeEvidenceRepository(folder: string) {
  assertPlain(folder)
  const repository = makeRepository(join(folder, "evidence-repository"))
  const { path, git } = repository
  writeFileSync(
    join(path, "turn.test.cjs"),
    `const test = require("node:test")
const { writeFileSync } = require("node:fs")
test("write a proof", () => writeFileSync("${proofFile}", "original\\n"))
`
  )
  git("add", "turn.test.cjs")
  git("commit", "--quiet", "-m", "Add the turn test")

  const remote = "https://forge.example.test/test/evidence"
  const bare = join(folder, "remote.git")
  execFileSync("git", ["init", "--quiet", "--bare", "--template=", bare], {
    env: fixtureGit()
  })
  git("remote", "add", "origin", `${remote}.git`)
  const sha = git("rev-parse", "HEAD")
  // The Manager sees the forge URL when it confirms the push. The actual
  // command names the bare fixture and enables only the file transport.
  const pushCommand = (checkout: string) => {
    assertPlain(checkout)
    return (
      `git -C ${checkout} -c protocol.allow=never -c protocol.file.allow=always` +
      ` -c remote.origin.pushurl=${bare} push origin HEAD:refs/heads/main`
    )
  }
  const pushedHead = () =>
    execFileSync("git", ["-C", bare, "rev-parse", "refs/heads/main"], {
      env: fixtureGit(),
      encoding: "utf8"
    }).trim()
  // The Agent Manager's Git service discards GIT_CONFIG_COUNT when it reads
  // the remote. Git launched by the agent gets this fixture-only destination.
  const pushEnvironment = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "remote.origin.pushurl",
    GIT_CONFIG_VALUE_0: bare
  }
  return {
    path,
    sha,
    pushCommand,
    pushEnvironment,
    pushedHead,
    commitUrl: `${remote}/commit/${sha}`
  }
}
