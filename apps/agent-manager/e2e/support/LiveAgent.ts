// Takes a real agent through turns with its driver. These run on the
// engineer's machine, with their settings and their login. What an agent asks
// for is the model's choice: a turn allows the calls that it names, each once.
// Anything else is rejected, and fails the test. There are two exceptions: the
// tests of "allow always", which allow later calls of that session too, and those
// of the modes that ask nobody. Such a mode gets one prompt per test, for one
// command that does nothing but touch a file in the test's own folder.
//
// A failure may say nothing of what the agent said or asked for, what runs, or
// the settings: any of it can hold something of the engineer's. So assert
// booleans here, with messages of our own.
import { assert } from "@effect/vitest"
import {
  type AgentError,
  type QuestionRequest,
  SessionId,
  type SessionConfig,
  type ToolCallUpdate,
  UserMessageId
} from "@kunkodo/protocol"
import { type Cause, Effect, Exit, Queue, Scope, Stream } from "effect"
import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import type {
  AgentDriver,
  DriverEvent,
  DriverUpdate,
  OpenOptions,
  TurnEnded
} from "../../src/AgentDriver.ts"
import { until } from "./BuiltServer.ts"
import { emptyKunkodo } from "./LiveMcp.ts"
import type { FoundProcess } from "./Processes.ts"

const uuid7 = () =>
  randomUUID().replace(/^(.{14})4(....)./, (_, start, middle) => `${start}7${middle}8`)
/** A word that no model says by chance. */
export const word = () => randomUUID().slice(0, 8)

/**
 * Where the projects of live tests are. Not /tmp or TMPDIR: Codex's sandbox lets
 * commands write there, and TMPDIR can have any name.
 */
export const outsideTemp = "/var/tmp"
/**
 * Fails when a shell could take a path for more than one word, or for anything
 * but itself. The commands of these tests name paths without quotes, as an agent
 * can rewrite those, and some run without being asked about.
 */
export const assertPlain = (path: string) =>
  assert.isTrue(/^\/[\w./-]+$/.test(path), "the test's folder has a name that a shell can split")

/** A temporary project for one test. */
export interface LiveProject {
  readonly sessionId: SessionId
  /** The session's working folder. */
  readonly cwd: string
  /** What the session has running. */
  readonly processes: () => ReadonlyArray<FoundProcess>
  /**
   * Fails when something of this session was written to the engineer's
   * settings. `offered` has the names of the "allow always" options so far.
   */
  readonly checkSettings: (offered: ReadonlySet<string>) => void
}
export const newSessionId = () => SessionId.make(uuid7())

type Requested = Extract<DriverEvent, { type: "permission_requested" }>

/** A request that a turn has to make, and the answer to it. */
export interface LiveRequest {
  /** Whether it is for exactly what the prompt says, and nothing more. */
  readonly exactly: (call: ToolCallUpdate) => boolean
  readonly answer: "allow_once" | "allow_always" | "reject_once"
  /** What "allow always" may be called, when it must not cover other calls. */
  readonly grants?: RegExp
}
export interface LiveTurn {
  readonly prompt: string
  readonly context?: string
  /** In this order. Without any, the turn may ask for nothing. */
  readonly asks?: LiveRequest | ReadonlyArray<LiveRequest>
  /** Exactly one question about a test code, answered with this random word. */
  readonly codeAnswer?: string
  /** When to interrupt it: at once, with its request open, or at some update. */
  readonly interrupt?: "start" | "request" | ((update: DriverUpdate) => boolean)
}

/** Fails with no more than the names of the programs: arguments can hold anything. */
export function assertNoProcesses({ processes }: Pick<LiveProject, "processes">) {
  const names = processes().map(({ command }) => basename(command.split(" ", 1)[0] ?? ""))
  assert.isTrue(!names.length, `processes are left: ${names.join(", ")}`)
}

/**
 * Says in words what an engineer has to do before they can run these tests.
 * `instructions` are the test MCP server's, if it is to have any.
 */
export const openDriver = (
  driver: AgentDriver,
  options: Omit<OpenOptions, "kunkodo">,
  instructions?: string
) => {
  const name = driver.kind === "claude" ? "Claude Code" : "Codex"
  const unusable = (why: string) =>
    Effect.die(new Error(`${name} ${why}. The live tests need it installed and logged in.`))
  return emptyKunkodo(instructions).pipe(
    Effect.flatMap((kunkodo) => driver.open({ ...options, kunkodo })),
    Effect.catchTags({
      AgentCliMissing: () => unusable("is not installed"),
      AgentCliTooOld: ({ requiredVersion }) => unusable(`is older than ${requiredVersion}`),
      AgentNotLoggedIn: () => unusable("is logged out")
    })
  )
}

/** One agent process, as the session manager runs it. */
export const openAgent = Effect.fn("openAgent")(function* (
  driver: AgentDriver,
  project: LiveProject,
  config: SessionConfig,
  resumed?: string,
  instructions?: string
) {
  const { sessionId, cwd } = project
  yield* driver.endLeftovers(sessionId)
  assertNoProcesses(project)
  const scope = yield* Effect.acquireRelease(Scope.make(), (made) => Scope.close(made, Exit.void))
  const session = yield* openDriver(
    driver,
    {
      sessionId,
      cwd,
      config,
      ...(resumed ? { nativeSessionId: resumed } : {})
    },
    instructions
  ).pipe(Scope.provide(scope))

  const events = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
  const offered = new Set<string>()
  const told: DriverEvent[] = []
  let nativeSessionId = resumed
  let retired = false
  yield* session.events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        if (event.type === "native_session_id") {
          nativeSessionId = event.nativeSessionId
          return
        }
        told.push(event)
        if (event.type === "retired") retired = true
        else Queue.offerUnsafe(events, event)
      })
    ),
    Effect.catchCause((cause) => Queue.failCause(events, cause)),
    Effect.forkIn(scope, { startImmediately: true })
  )

  const check = () => {
    // Codex has none to resume before its first turn.
    if (nativeSessionId !== undefined) {
      const gotOut = JSON.stringify(told).includes(nativeSessionId)
      assert.isFalse(gotOut, "the native session id got out")
    }
    project.checkSettings(offered)
  }

  /** Runs a turn to its end. */
  const take = Effect.fn("take")(function* (turn: LiveTurn) {
    const updates: DriverUpdate[] = []
    const asks = [turn.asks ?? []].flat()
    const requests: Requested[] = []
    let answeredQuestion = false
    let withdrawn = 0
    let interrupted = false
    let end: TurnEnded | undefined
    const interrupt = Effect.suspend(() => {
      interrupted = true
      return session.interrupt
    })

    const answer = Effect.fnUntraced(function* (request: Requested) {
      const awaited = asks[requests.length]
      requests.push(request)
      for (const { kind, name } of request.options) if (kind === "allow_always") offered.add(name)
      const { toolCall } = request.subject
      const expected = awaited?.exactly(toolCall) === true
      if (expected && turn.interrupt === "request") return yield* interrupt
      const option = expected
        ? request.options.find(
            ({ kind, name }) =>
              kind === awaited.answer &&
              (kind !== "allow_always" || !awaited.grants || awaited.grants.test(name))
          )
        : undefined
      yield* request.answer(
        option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }
      )
      assert.isTrue(expected, "rejected a request that was not expected")
      assert.isDefined(option, `no option to ${awaited?.answer}, or one that grants more`)
    })

    yield* session.startTurn({
      messageId: UserMessageId.make(uuid7()),
      prompt: [{ type: "text", text: turn.prompt }],
      ...(turn.context ? { context: turn.context } : {})
    })
    if (turn.interrupt === "start") yield* interrupt
    yield* Stream.fromQueue(events).pipe(
      Stream.runForEachWhile(
        Effect.fnUntraced(function* (event) {
          if (event.type === "question_requested") {
            if (
              turn.codeAnswer === undefined ||
              answeredQuestion ||
              !isCodeQuestion(event.questions)
            ) {
              yield* event.answer({ outcome: "cancelled" })
              assert.fail("rejected an unexpected question")
            }
            answeredQuestion = true
            yield* event.answer({
              outcome: "answered",
              answers: [{ selected: [], other: turn.codeAnswer }]
            })
          }
          if (event.type === "permission_withdrawn") withdrawn++
          if (event.type === "permission_requested") yield* answer(event)
          if (event.type === "update") {
            updates.push(event.update)
            if (
              typeof turn.interrupt === "function" &&
              !interrupted &&
              turn.interrupt(event.update)
            )
              yield* interrupt
          }
          if (event.type === "turn_ended") end = event
          return end === undefined
        })
      ),
      Effect.timeout("3 minutes")
    )
    assert.strictEqual(end?.stopReason, turn.interrupt ? "cancelled" : "end_turn")
    assert.strictEqual(requests.length, asks.length, "permission requests")
    assert.strictEqual(answeredQuestion, turn.codeAnswer !== undefined, "expected one question")
    assert.isTrue(project.processes().length > 0, "the search for processes sees nothing")
    assert.isTrue(nativeSessionId !== undefined, "there is no id to resume it by")
    check()
    const chunks = updates.flatMap((update) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? [update.content.text]
        : []
    )
    return { updates, requests, withdrawn, chunks, text: chunks.join("") }
  })

  /** Ends the process. Nothing that the session started may be left. */
  const close = Effect.gen(function* () {
    const started = Date.now()
    yield* Scope.close(scope, Exit.void)
    const seconds = (Date.now() - started) / 1000
    assertNoProcesses(project)
    check()
    return seconds
  })

  return {
    setConfig: session.setConfig,
    isRetired: () => retired,
    /** Waits until the driver says that its next turn needs a new process. */
    retired: until(() => retired).pipe(Effect.timeout("10 seconds")),
    nativeSessionId: () => nativeSessionId,
    /** Every config that the agent has reported. */
    configs: () => told.flatMap((event) => (event.type === "config_changed" ? [event.config] : [])),
    take,
    close
  }
})
export type LiveAgent = Effect.Success<ReturnType<typeof openAgent>>

export const isCodeQuestion = (questions: QuestionRequest["questions"]) => {
  const [question] = questions
  return (
    questions.length === 1 &&
    question.question === "Which test code?" &&
    question.allowOther &&
    !question.multiSelect &&
    question.options.length === 2 &&
    question.options[0]?.label === "Red" &&
    question.options[1]?.label === "Blue"
  )
}

/**
 * The answer is absent from the prompt, so only the round trip can give it.
 * Codex 0.177.4 offers `request_user_input` only through its tool search, while
 * its async question tool, which Kunkodo shows as text, is offered directly.
 */
export const checkQuestion = Effect.fn("checkQuestion")(function* (
  agent: LiveAgent,
  tool: "AskUserQuestion" | "request_user_input"
) {
  const codeAnswer = word()
  const { text } = yield* agent.take({
    prompt: `${tool === "request_user_input" ? "Find the request_user_input tool with your tool search first, then use it" : `Use the ${tool} tool`} exactly once and wait for my response. Do not use an async tool or any other tool. Ask exactly one single-choice question, "Which test code?" (without quotes), with header "Code" and exactly two options labelled "Red" and "Blue" in that order. Do not add a recommended suffix. Reply with just my answer, even if I type something else.`,
    codeAnswer
  })
  assert.isTrue(text.includes(codeAnswer), "the agent did not repeat the answer")
})

/** The file change that a turn showed. */
export const diffIn = (updates: ReadonlyArray<DriverUpdate>) => {
  for (const update of updates)
    if (update.sessionUpdate === "tool_call_content_chunk" && update.content.type === "diff")
      return update.content
  return undefined
}

/** The only things a status may say: none of them is about the account but the plan. */
export const checkStatus = Effect.fn("checkStatus")(function* (driver: AgentDriver) {
  const status = yield* driver.status
  assert.isTrue(status.found, `${driver.kind} is not installed`)
  assert.isTrue(status.loggedIn, `${driver.kind} is logged out`)
  const allowed = ["found", "path", "version", "requiredVersion", "loggedIn", "plan"]
  const others = Object.keys(status).filter((key) => !allowed.includes(key))
  assert.isTrue(!others.length, "the status says too much")
})

/**
 * The models that the installed CLI lists for this login. It takes no prompt,
 * so it spends nothing. What they are is the engineer's, and not said.
 */
export const checkModels = Effect.fn("checkModels")(function* (driver: AgentDriver) {
  const models = yield* driver.listModels
  assert.isTrue(models.length > 0, `${driver.kind} listed no model`)
  const named = models.every(({ id, name }) => id.trim().length > 0 && name.trim().length > 0)
  assert.isTrue(named, "a model has no id or no name")
  assert.isTrue(new Set(models.map(({ id }) => id)).size === models.length, "a model is twice")
})

const oneToSixty = Array.from({ length: 60 }, (_, index) => index + 1).join(" ")
/** Asks for a long answer that shows whether a part of it is missing or repeated. */
export const askToCount = "Reply with the numbers 1 to 60 separated by spaces, nothing else."
export const checkCount = (text: string) => {
  const numbers = (text.match(/\d+/g) ?? []).map(Number)
  const words = text.match(/[a-z]+/gi) ?? []
  // Not the text itself: it can be anything.
  const said = `${numbers.length} numbers, ${new Set(numbers).size} different ones, ${words.length} words`
  assert.isTrue(text.trim() === oneToSixty, `text missing or repeated: ${said}`)
}
export const isText = (update: DriverUpdate) => update.sessionUpdate === "agent_message_chunk"
