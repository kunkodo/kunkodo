// What a test hands on of the environment that it was started in. A git hook or
// an agent's command can start the tests, and git tells those which repository
// they are about: passed on, it would have a test change that one.
import { execFileSync } from "node:child_process"
import { isolatedGit } from "../../src/test/TestGit.ts"

const without = (environment: NodeJS.ProcessEnv, left: (name: string) => boolean) =>
  Object.fromEntries(Object.entries(environment).filter(([name]) => !left(name)))

/** For the git of a fixture: nothing of git's but what the tests set themselves. */
export const fixtureGit = (environment: NodeJS.ProcessEnv = process.env) => ({
  ...without(environment, (name) => name.startsWith("GIT_")),
  ...isolatedGit
})

/** The variables that tie git to one repository, by its own account. */
export const repositoryVariables = () => [
  ...execFileSync("git", ["rev-parse", "--local-env-vars"], {
    encoding: "utf8",
    env: fixtureGit()
  })
    .trim()
    .split("\n"),
  "GIT_NAMESPACE"
]

/**
 * For the services of a test with fake providers. A request that leaves this
 * machine goes to a proxy that is not there and fails, so that a service that
 * was not told of a fake can never reach the provider itself. Agents take it
 * too, so it is not for the live tests.
 */
export const offline = { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:9" }
