// A `codex` without a model, for the tests of the built server. It speaks the
// app-server's protocol and does what the prompt says:
//
// - `say <text>`: answers with the text.
// - `count`: counts until it is interrupted.
// - `run <command>`: asks for approval, then really runs it with sh.
// - `recall`: answers with the thread's earlier prompts and notices.
//
// Any other prompt, request or argument fails. It keeps its threads in
// CODEX_HOME, as Codex does, so that a new process can resume one, and a
// journal of its own there for the tests (`FakeCodexHome.ts`).
//
// Node runs this file as it is, so it imports nothing that needs a build.
import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { processesIn } from "./Processes.ts"

/** The parts of what the Agent Manager sends that are used here. */
interface Message {
  readonly id?: number | string
  readonly method?: string
  readonly params?: {
    readonly threadId?: string
    readonly turnId?: string
    readonly model?: string
    readonly approvalPolicy?: string
    readonly approvalsReviewer?: string
    readonly sandbox?: string
    readonly input?: ReadonlyArray<{ readonly text: string }>
    readonly items?: ReadonlyArray<{ readonly content: ReadonlyArray<{ readonly text: string }> }>
  }
  readonly result?: { readonly decision?: string }
}
type Params = NonNullable<Message["params"]>

/** What a thread consists of: a line each in its file. */
interface Line {
  readonly kind: "prompt" | "notice"
  readonly text: string
}

interface Turn {
  readonly id: string
  /** Keeps this process alive, also while it only waits for an answer. */
  readonly busy: NodeJS.Timeout
}

class Refused extends Error {}

const home = process.env.CODEX_HOME
const version = process.env.FAKE_CODEX_VERSION
if (!home || !version) throw new Error("CODEX_HOME and FAKE_CODEX_VERSION have to be set.")

const sessions = join(home, "sessions")
const fileOf = (thread: string) => join(sessions, `${thread}.jsonl`)
const note = (event: string, more: object = {}) =>
  appendFileSync(
    join(home, "journal.jsonl"),
    JSON.stringify({ event, pid: process.pid, cwd: process.cwd(), ...more }) + "\n"
  )

const print = (message: object) => process.stdout.write(JSON.stringify(message) + "\n")

let thread: string | undefined
let turn: Turn | undefined
let inputClosed = false
/** The commands that run, by their item's id. They can outlive their turn. */
const running = new Map<string, ChildProcess>()
/** What was asked and is not answered, by the request's id. */
const asked = new Map<number | string, (decision: string) => void>()

const notify = (method: string, params: object) =>
  print({ method, params: { threadId: thread, ...params } })
/** Says something about a turn, unless that has ended. */
const say = (about: Turn, method: string, params: object) => {
  if (turn === about) notify(method, { turnId: about.id, ...params })
}

function endTurn(status: "completed" | "interrupted" | "failed") {
  if (!turn) return
  const { id, busy } = turn
  const error = status === "failed" ? { message: "The fake Codex failed." } : null
  notify("turn/completed", { turn: { id, status, error, items: [] } })
  clearInterval(busy)
  turn = undefined
  if (inputClosed) process.exit(0)
}

function answer(current: Turn, text: string) {
  const id = randomUUID()
  say(current, "item/started", { item: { type: "agentMessage", id, text: "" } })
  for (const delta of text.split(/(?<=\s)/))
    say(current, "item/agentMessage/delta", { itemId: id, delta })
  say(current, "item/completed", { item: { type: "agentMessage", id, text } })
}

/** Counts for as long as the turn runs. */
function count(current: Turn) {
  const id = randomUUID()
  let number = 0
  say(current, "item/started", { item: { type: "agentMessage", id, text: "" } })
  const timer = setInterval(() => {
    if (turn !== current) return clearInterval(timer)
    say(current, "item/agentMessage/delta", { itemId: id, delta: `${++number} ` })
  }, 50)
}

async function run(current: Turn, command: string) {
  const id = randomUUID()
  const cwd = process.cwd()
  const shown = `/bin/sh -c '${command}'`
  const item = { type: "commandExecution", id, command: shown, cwd }
  const complete = (status: string, aggregatedOutput: string, exitCode: number | null) =>
    // Also after its turn, as Codex does for a command that it was told to end.
    notify("item/completed", {
      turnId: current.id,
      item: { ...item, status, aggregatedOutput, exitCode }
    })
  say(current, "item/started", {
    item: { ...item, status: "inProgress", aggregatedOutput: null, exitCode: null }
  })

  const request = randomUUID()
  const decision = await new Promise<string>((resolve) => {
    asked.set(request, resolve)
    print({
      id: request,
      method: "item/commandExecution/requestApproval",
      params: { threadId: thread, turnId: current.id, itemId: id, command: shown, cwd }
    })
  })
  if (decision !== "accept" || turn !== current) {
    complete("declined", "", null)
    if (turn !== current) return
    answer(current, "It was declined.")
    return endTurn("completed")
  }

  // In a process group of its own, as Codex has it.
  const child = spawn("/bin/sh", ["-c", command], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"]
  })
  running.set(id, child)
  let output = ""
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (delta: string) => {
      output += delta
      say(current, "item/commandExecution/outputDelta", { itemId: id, delta })
    })
  const exitCode = await new Promise<number>((resolve) => {
    child.on("close", (code) => resolve(code ?? -1))
  })
  running.delete(id)
  complete(exitCode === 0 ? "completed" : "failed", output, exitCode)
  if (turn !== current) return
  answer(current, `It exited with ${exitCode}.`)
  endTurn("completed")
}

const history = (id: string): Line[] =>
  existsSync(fileOf(id))
    ? readFileSync(fileOf(id), "utf8")
        .trim()
        .split("\n")
        .map((line): Line => JSON.parse(line))
    : []
const keep = (id: string, line: Line) => appendFileSync(fileOf(id), JSON.stringify(line) + "\n")

function follow(current: Turn, prompt: string, earlier: ReadonlyArray<Line>) {
  const [, verb, rest = ""] = /^(\w+)(?: (.+))?$/s.exec(prompt) ?? []
  if (verb === "count" && !rest) return count(current)
  if (verb === "run" && rest) return void run(current, rest)
  if (verb === "say" && rest) answer(current, rest)
  else if (verb === "recall" && !rest)
    answer(current, earlier.map(({ kind, text }) => `${kind}: ${text}`).join("\n"))
  else {
    answer(current, `The fake Codex does not know how to do this: ${prompt}`)
    return endTurn("failed")
  }
  endTurn("completed")
}

/** Opens the one thread of this process. */
function open(id: string, resumed: boolean, params: Params) {
  thread = id
  // What an earlier process left, if it was not ended before this one came.
  const others = processesIn(process.cwd()).filter(({ pid }) => pid !== process.pid)
  note("opened", { thread: id, resumed, others })
  return {
    thread: { id },
    model: params.model ?? "fake-model",
    approvalPolicy: params.approvalPolicy,
    approvalsReviewer: params.approvalsReviewer,
    sandbox: { type: params.sandbox === "read-only" ? "readOnly" : "workspaceWrite" }
  }
}

/** Answers a request. What it returns as `afterwards` is run once the answer is out. */
function handle(method: string, params: Params): { result: object; afterwards?: () => void } {
  const ours = () => {
    if (!thread || params.threadId !== thread) throw new Refused(`thread not found`)
    return thread
  }
  switch (method) {
    case "initialize":
      mkdirSync(sessions, { recursive: true })
      return { result: { codexHome: home } }
    case "account/read":
      return {
        result: {
          account: { type: "chatgpt", email: "fake@example.com", planType: "plus" },
          requiresOpenaiAuth: true
        }
      }
    case "config/read":
      return { result: { config: {} } }
    case "configRequirements/read":
      return { result: { requirements: null } }
    case "thread/start":
      return { result: open(randomUUID(), false, params) }
    case "thread/resume": {
      const id = params.threadId ?? ""
      if (!existsSync(fileOf(id))) throw new Refused(`no rollout found for thread id ${id}`)
      return { result: open(id, true, params) }
    }
    case "thread/inject_items":
      for (const { content } of params.items ?? [])
        keep(ours(), { kind: "notice", text: content.map(({ text }) => text).join("\n") })
      return { result: {} }
    case "turn/start": {
      const id = ours()
      if (turn) throw new Refused("a turn is already running")
      const prompt = (params.input ?? []).map(({ text }) => text).join("\n")
      const earlier = history(id)
      keep(id, { kind: "prompt", text: prompt })
      const started: Turn = { id: randomUUID(), busy: setInterval(() => {}, 60_000) }
      turn = started
      return {
        result: { turn: { id: started.id } },
        afterwards: () => follow(started, prompt, earlier)
      }
    }
    case "turn/interrupt":
      if (params.turnId !== turn?.id) throw new Refused("no active turn to interrupt")
      return { result: {}, afterwards: () => endTurn("interrupted") }
    case "thread/backgroundTerminals/clean":
      ours()
      for (const { pid } of running.values()) {
        try {
          if (pid !== undefined) process.kill(-pid, "SIGKILL")
        } catch {
          // It has just ended.
        }
      }
      return { result: {} }
    default:
      throw new Refused(`the fake Codex does not know the request ${method}`)
  }
}

function receive(line: string) {
  const { id, method, params = {}, result }: Message = JSON.parse(line)
  if (id === undefined) return
  if (method === undefined) {
    asked.get(id)?.(result?.decision ?? "decline")
    asked.delete(id)
    return
  }
  try {
    const { result: reply, afterwards } = handle(method, params)
    print({ id, result: reply })
    afterwards?.()
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    print({ id, error: { code: -32600, message: error.message } })
  }
}

const [command, ...others] = process.argv.slice(2)
if (others.length || (command !== "--version" && command !== "app-server"))
  throw new Error(
    `The fake Codex does not know these arguments: ${process.argv.slice(2).join(" ")}`
  )
if (command === "--version") console.log(`codex-cli ${version}`)
else {
  // Nobody reads it any more. A real agent can go on regardless, which is the
  // harder case for the Agent Manager.
  let broken = false
  process.stdout.on("error", () => {
    if (!broken) note("output broken")
    broken = true
  })
  createInterface({ input: process.stdin })
    .on("line", receive)
    .on("close", () => {
      inputClosed = true
      if (!turn) process.exit(0)
    })
}
