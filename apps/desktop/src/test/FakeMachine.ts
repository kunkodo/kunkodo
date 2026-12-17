// A machine as the main process sees it: a token file, what listens at the
// Agent Manager's port, and what starting one does. The fake probe, process
// and token file all act on it. Only the tests import this.
import { ClientTokenError, DataDirectoryNotOurs } from "@kunkodo/data-directory"
import { Effect, Layer, Redacted } from "effect"
import { AgentManagerProbe, type Answer } from "../main/AgentManagerProbe.ts"
import { AgentManagerProcess, CannotStartAgentManager } from "../main/AgentManagerProcess.ts"
import { TokenFile } from "../main/TokenFile.ts"

export interface Machine {
  /** What the token file holds, or what is wrong with it. */
  file: { readonly token: string } | { readonly problem: ClientTokenError["problem"] } | "not ours"
  /** The Agent Manager that listens, if one does. */
  running: { version: string; token: string; ready: boolean } | undefined
  /** Another program that listens at the port: one that answers the challenge with a wrong proof, or (`http`) with something else. */
  other: boolean | "http"
  /** Something that takes connections and answers none, as a stopped process. */
  silent: boolean
  /**
   * What a start does: an Agent Manager that answers after `after` looks at
   * the port or the token file, or one that exits, never answers, or cannot be
   * started.
   */
  start:
    | { readonly comes: "up"; readonly version: string; readonly after?: number }
    | { readonly comes: "exits" }
    /** Exits the first `times` starts, as on the lock of one that is still stopping. */
    | { readonly comes: "locked"; readonly times: number; readonly version: string }
    | { readonly comes: "never" }
    | { readonly comes: "fails" }
  /** Whether an Agent Manager stops when asked. */
  obeys: boolean
  /** What happened, in order. */
  readonly events: Array<string>
}

export const machine = (overrides: Partial<Machine> = {}): Machine => ({
  file: { token: "token-1" },
  running: undefined,
  other: false,
  silent: false,
  start: { comes: "up", version: "1.0.0" },
  obeys: true,
  events: [],
  ...overrides
})

const path = "/data/agent-manager/client-token"

/** The probe, the process and the token file, on one fake machine. */
export const onMachine = (state: Machine) => {
  let pending: { version: string; looks: number } | undefined
  let starts = 0
  const comeUp = () => {
    if (pending === undefined) return
    if (pending.looks-- > 0) return
    // As the Agent Manager does: a new token, unless the file holds a good one.
    const token =
      typeof state.file === "object" && "token" in state.file ? state.file.token : "token-new"
    state.file = { token }
    state.running = { version: pending.version, token, ready: true }
    pending = undefined
  }
  const check = (token: Redacted.Redacted<string>): Answer => {
    comeUp()
    if (state.silent) return { _tag: "Unreachable" }
    if (state.other === "http") return { _tag: "Refused", step: "challenge" }
    if (state.other) return { _tag: "Refused", step: "listener" }
    if (state.running === undefined) return { _tag: "Unreachable" }
    if (!state.running.ready) return { _tag: "Refused", step: "starting" }
    if (state.running.token !== Redacted.value(token)) return { _tag: "Refused", step: "listener" }
    return { _tag: "Proven", version: state.running.version }
  }
  const probe = Layer.succeed(
    AgentManagerProbe,
    AgentManagerProbe.of({
      check: (token) =>
        Effect.sync(() => {
          const answer = check(token)
          state.events.push(`check: ${answer._tag}`)
          return answer
        }),
      answers: Effect.sync(
        () => state.silent || state.other !== false || state.running !== undefined
      ),
      shutdown: (token) =>
        Effect.sync(() => {
          state.events.push("shutdown")
          if (state.obeys && state.running?.token === Redacted.value(token))
            state.running = undefined
        })
    })
  )
  const process = Layer.succeed(
    AgentManagerProcess,
    AgentManagerProcess.of({
      start: Effect.suspend(() => {
        state.events.push("start")
        const how = state.start
        if (how.comes === "fails") return Effect.fail(new CannotStartAgentManager({ path: "/log" }))
        if (how.comes === "up") pending = { version: how.version, looks: how.after ?? 0 }
        if (how.comes === "locked") {
          starts++
          if (starts > how.times) pending = { version: how.version, looks: 0 }
          return Effect.succeed({ pid: 1, exited: () => starts <= how.times })
        }
        return Effect.succeed({ pid: 1, exited: () => how.comes === "exits" })
      })
    })
  )
  const tokens = Layer.succeed(
    TokenFile,
    TokenFile.of({
      read: Effect.suspend(
        (): Effect.Effect<Redacted.Redacted<string>, ClientTokenError | DataDirectoryNotOurs> => {
          comeUp()
          const { file } = state
          if (file === "not ours") return Effect.fail(new DataDirectoryNotOurs({ path: "/data" }))
          if ("problem" in file)
            return Effect.fail(new ClientTokenError({ path, problem: file.problem }))
          return Effect.succeed(Redacted.make(file.token))
        }
      )
    })
  )
  return Layer.mergeAll(probe, process, tokens)
}
