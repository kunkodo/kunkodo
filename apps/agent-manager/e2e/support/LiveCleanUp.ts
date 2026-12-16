// What a live test ends when it is over, on a machine where the engineer's own
// programs run.
import type { SessionId } from "@kunkodo/protocol"
import { Effect } from "effect"
import type { AgentDriver } from "../../src/AgentDriver.ts"
import { ClaudeDriver } from "../../src/drivers/ClaudeDriver.ts"
import { CodexDriver } from "../../src/drivers/CodexDriver.ts"

/** What ends the processes of a session with each agent. */
const endLeftovers = {
  claude: (session) =>
    Effect.flatMap(ClaudeDriver, (driver) => driver.endLeftovers(session)).pipe(
      Effect.provide(ClaudeDriver.layer)
    ),
  codex: (session) =>
    Effect.flatMap(CodexDriver, (driver) => driver.endLeftovers(session)).pipe(
      Effect.provide(CodexDriver.layer)
    )
} satisfies Record<string, AgentDriver["endLeftovers"]>

/**
 * Has what a session left running ended when the scope closes, also after a
 * failure. `cover` names the session. Other processes can work in its folder,
 * such as a helper that serves the engineer's other sessions, so this ends what
 * the driver itself can prove to be the session's, and nothing else. Assertions
 * must not go by that: they use `processesIn`.
 */
export const endingSession = Effect.fnUntraced(function* (agent: keyof typeof endLeftovers) {
  let covered: SessionId | undefined
  yield* Effect.addFinalizer(() =>
    covered === undefined
      ? Effect.void
      : // It logs a failure itself, by pid only.
        Effect.ignore(endLeftovers[agent](covered))
  )
  return {
    cover: (session: SessionId) => {
      covered = session
    }
  }
})
