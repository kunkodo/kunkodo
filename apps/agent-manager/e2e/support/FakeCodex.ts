// A `codex` without a model, for the tests of the built server. It speaks the
// app-server's protocol and does what the prompt says:
//
// - `say <text>`: answers with the text.
// - `ask`: asks one question, then repeats the answer.
// - `code`: streams a large fenced code block for Electron rendering tests.
// - `edit`: reports a TypeScript file change without touching the checkout.
// - `count`: counts until it is interrupted.
// - `run <command>`: asks for approval, then really runs it with sh.
// - `run_then_mcp <json>`: on command success, calls one MCP tool in the same turn.
// - `recall`: answers with the thread's earlier prompts and notices.
// - `mcp <tool> <json>`: calls the tool of Kunkodo's MCP server, which it
//   finds in its thread config, with the arguments, and answers with what the
//   tool answered (`error: ` before it when the tool failed). As Codex does
//   with the approval modes it is given, a tool that writes is first asked
//   about; under the approval policy `never` it is refused in a sandbox and
//   runs unasked with full access. One that the thread config approves runs
//   unasked.
// - An event (decision-review 0014): it answers with the event's kind. It
//   refuses one in a thread whose history lacks the rule for events, which
//   only a developer message gives it (decision-review 0015).
// - A checker's prompt: it writes a result for each named decision, and an
//   `upended` verdict for each approved decision it is given. It refuses a
//   checker's thread that is not read-only, never asking, with no questions,
//   hooks or plugins.
//
// Any other prompt or argument fails. It keeps its threads in CODEX_HOME, as
// Codex does, so that a new process can resume one, and a journal of its own
// there for the tests (`FakeCodexHome.ts`).
//
// It refuses what Codex would, and what the driver must not do by our own
// rules. The driver copes with a refusal, so it also notes each in the journal,
// and that fails the test.
//
// Node runs this file as it is, so it imports nothing that needs a build.
import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { processesIn } from "./Processes.ts"

interface Text {
  readonly type?: string
  readonly text?: string
}
/** The parts of what the Agent Manager sends that are used here. */
interface Message {
  readonly id?: number | string
  readonly method?: string
  readonly params?: {
    readonly threadId?: string
    readonly turnId?: string
    readonly model?: string
    readonly config?: Record<string, unknown>
    readonly approvalPolicy?: string
    readonly sandboxPolicy?: { readonly type?: string }
    readonly approvalsReviewer?: string
    readonly sandbox?: string
    readonly cwd?: string
    readonly cursor?: string | null
    readonly capabilities?: { readonly experimentalApi?: boolean } | null
    readonly input?: ReadonlyArray<Text>
    readonly items?: ReadonlyArray<{
      readonly type?: string
      readonly role?: string
      readonly content?: ReadonlyArray<Text>
    }>
  }
  readonly result?: {
    readonly decision?: string
    readonly action?: string
    readonly answers?: Record<string, { answers: string[] }>
  }
}
type Params = NonNullable<Message["params"]>

/** What a thread consists of: a line each in its file, after one that says whose it is. */
interface Line {
  readonly kind: "prompt" | "notice"
  readonly text: string
}

interface Turn {
  readonly id: string
  /** Keeps this process alive, also while it only waits for an answer. */
  readonly busy: NodeJS.Timeout
}

/** An answer that a driver without a fault can get. */
class Refused extends Error {}
/** The driver did what it must not. */
class Forbidden extends Refused {}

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

const forbid = (what: string) => {
  note("forbidden", { what })
  return new Forbidden(what)
}

const print = (message: object) => process.stdout.write(JSON.stringify(message) + "\n")

let thread: string | undefined
let turn: Turn | undefined
let inputClosed = false
/** How far the handshake is. */
let greeted: "no" | "initialize" | "initialized" = "no"
let experimental = false
let questionsEnabled = false
const questions = new Map<string, Turn>()
/** The commands that run, by their item's id. They can outlive their turn. */
const running = new Map<string, ChildProcess>()
/** What was asked and is not answered, by the request's id. */
const asked = new Map<number | string, (decision: string) => void>()

/** Kunkodo's MCP server, as the thread config names it (`AgentMcp.ts`). */
interface Mcp {
  readonly url: string
  readonly headers: Record<string, string>
  /** Its MCP session, once initialized. */
  session?: Promise<string>
}
let mcp: Mcp | undefined
/** The approval policy of the turn, as the driver last gave it. */
let approvalPolicy: string | undefined
/** The kind of sandbox, as the thread was opened with it or a turn changed it. */
let sandbox: string | undefined
const sandboxTypes: Record<string, string> = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess"
}
/** What Codex runs without asking, with the approval mode `writes` (0019). */
const kunkodoReads = new Set(["list_workstreams", "get_workstream", "get_session_workstream"])
/** The tools that the thread config approves, which run unasked. */
let approvedTools = new Set<string>()

const notify = (method: string, params: object) =>
  print({ method, params: { threadId: thread, ...params } })
/** Says something about a turn, unless that has ended. */
const say = (about: Turn, method: string, params: object) => {
  if (turn === about) notify(method, { turnId: about.id, ...params })
}

function mcpStatus(status: "ready" | "failed") {
  print({
    method: "mcpServer/startupStatus/updated",
    params: {
      threadId: null,
      name: "kunkodo",
      environmentId: null,
      status,
      error: null,
      failureReason: null
    }
  })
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

function streamCode(current: Turn) {
  const id = randomUUID()
  let text = "```ts\n"
  const delta = (piece: string) => {
    text += piece
    say(current, "item/agentMessage/delta", { itemId: id, delta: piece })
  }
  say(current, "item/started", { item: { type: "agentMessage", id, text: "" } })
  say(current, "item/agentMessage/delta", { itemId: id, delta: text })
  delta(Array.from({ length: 1000 }, (_, i) => `const sample${i} = ${i}\n`).join(""))
  let remaining = 30
  const ticker = setInterval(() => {
    if (turn !== current) return clearInterval(ticker)
    if (remaining-- > 0) return delta("const streamedTail = 42\n")
    clearInterval(ticker)
    delta("```")
    say(current, "item/completed", { item: { type: "agentMessage", id, text } })
    endTurn("completed")
  }, 40)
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

async function run(current: Turn, command: string, then?: { tool: string; args: unknown }) {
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
  if (!decision.startsWith("accept") || turn !== current) {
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
  if (exitCode === 0 && then !== undefined) return callTools(current, [then])
  answer(current, `It exited with ${exitCode}.`)
  endTurn("completed")
}

const linesOf = (id: string) => readFileSync(fileOf(id), "utf8").trim().split("\n")
const history = (id: string): Line[] =>
  existsSync(fileOf(id))
    ? linesOf(id)
        .slice(1)
        .map((line): Line => JSON.parse(line))
    : []
function keep(id: string, line: Line) {
  const header = { payload: { id, cwd: process.cwd(), timestamp: new Date().toISOString() } }
  if (!existsSync(fileOf(id))) appendFileSync(fileOf(id), JSON.stringify(header) + "\n")
  appendFileSync(fileOf(id), JSON.stringify(line) + "\n")
}
/** The text of a prompt or an item, which is all in parts of one type. */
const textOf = (parts: ReadonlyArray<Text> | undefined, type: string) => {
  if (!parts?.length || parts.some((part) => part.type !== type || !part.text))
    throw forbid(`content that is not all ${type}`)
  return parts.map(({ text }) => text).join("\n")
}

/** One JSON-RPC message to the MCP server, as Codex sends it: 2025-06-18. */
async function postMcp(server: Mcp, body: object, session?: string) {
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      ...server.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(session === undefined
        ? {}
        : { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" })
    },
    body: JSON.stringify(body)
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`The MCP server answered ${response.status}`)
  const data = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
        .at(-1)
    : text
  return { session: response.headers.get("mcp-session-id"), message: data ? JSON.parse(data) : {} }
}

/** Starts the server's MCP session, as Codex does when a thread opens. */
function startMcp(server: Mcp) {
  server.session ??= (async () => {
    const { session, message } = await postMcp(server, {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fake-codex", version: version ?? "0" }
      }
    })
    if (!session || message.error) throw new Error("The MCP server did not initialize")
    await postMcp(server, { jsonrpc: "2.0", method: "notifications/initialized" }, session)
    return session
  })()
  return server.session
}

/** Asks for an MCP tool as Codex does, by an elicitation, and says whether it was accepted. */
async function approved(current: Turn, tool: string, input: unknown) {
  const id = randomUUID()
  say(current, "item/started", {
    item: {
      type: "mcpToolCall",
      id,
      server: "kunkodo",
      tool,
      status: "inProgress",
      arguments: input
    }
  })
  const request = randomUUID()
  const action = await new Promise<string>((resolve) => {
    asked.set(request, resolve)
    print({
      id: request,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: thread,
        turnId: current.id,
        serverName: "kunkodo",
        mode: "form",
        message: `Allow kunkodo to run ${tool}?`,
        requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params: input }
      }
    })
  })
  const item = { type: "mcpToolCall", id, server: "kunkodo", tool, arguments: input }
  if (action !== "accept") {
    const error = { message: "user rejected MCP tool call" }
    say(current, "item/completed", { item: { ...item, status: "failed", error } })
    return undefined
  }
  return (said: string) =>
    say(current, "item/completed", {
      item: { ...item, status: "completed", result: { content: [{ type: "text", text: said }] } }
    })
}

async function toolResult(current: Turn, tool: string, args: unknown): Promise<string> {
  let text: string
  try {
    if (!mcp) throw new Error("There is no Kunkodo MCP server")
    let complete: ((said: string) => void) | undefined
    // As Codex 0.177.4 does: under `never` with no sandbox a call runs
    // unasked (codex-mcp `mcp_permission_prompt_is_auto_approved`); under
    // `never` in a sandbox, one that needs approval is refused.
    if (
      !approvedTools.has(tool) &&
      !(approvalPolicy === "never" && sandbox === "dangerFullAccess")
    ) {
      if (approvalPolicy === "never")
        throw new Error("MCP tool call requires approval, but approval policy is never")
      complete = await approved(current, tool, args)
      if (!complete) throw new Error("user rejected MCP tool call")
    }
    const session = await startMcp(mcp)
    const { message } = await postMcp(
      mcp,
      {
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "tools/call",
        params: { name: tool, arguments: args }
      },
      session
    )
    const result = message.result ?? {}
    const said = (result.content ?? [])
      .map((part: { readonly text?: string }) => part.text ?? "")
      .join("")
    text = message.error
      ? `error: ${message.error.message}`
      : result.isError
        ? `error: ${said}`
        : said
    complete?.(text)
  } catch (error) {
    text = `error: ${error instanceof Error ? error.message : String(error)}`
  }
  return text
}

/** Runs a sequence of MCP calls in a single turn. */
async function callTools(current: Turn, calls: ReadonlyArray<{ tool: string; args: unknown }>) {
  const replies = []
  for (const { tool, args } of calls) {
    replies.push(await toolResult(current, tool, args))
    if (turn !== current) return
  }
  answer(current, replies.join("\n"))
  endTurn("completed")
}

/** The decisions a checker's prompt names. */
function checkOf(prompt: string) {
  const results = [
    ...prompt.matchAll(/<kunkodo-decision id="([0-9a-f-]{36})"[^>]*>\s*Choice: ([^\n]+)/g)
  ].map(([, decisionId, choice]) =>
    choice === "Replace the index"
      ? { decisionId, result: "unsupported", reason: "No query uses the replacement index." }
      : { decisionId, result: "corroborated", reason: "The fake Codex corroborates it." }
  )
  const stale = [...prompt.matchAll(/<kunkodo-approved-decision id="([0-9a-f-]{36})"/g)].map(
    ([, decisionId]) => ({
      decisionId,
      verdict: "upended",
      reason: "The later turn replaced the proof this decision relied on."
    })
  )
  return { results, stale, undeclared: "" }
}

function follow(current: Turn, prompt: string, earlier: ReadonlyArray<Line>): void {
  if (prompt.startsWith("<kunkodo-event ")) {
    const told = earlier.some(
      ({ kind, text }) => kind === "notice" && text.includes("<kunkodo-event>")
    )
    if (!told) throw forbid("an event in a thread never given the rule for events")
    // A workflow's step comes after what started its run: do as it says.
    const [, step] = /^<kunkodo-event .*?<\/kunkodo-event>\n(.+)$/s.exec(prompt) ?? []
    if (step !== undefined) return follow(current, step, earlier)
    answer(current, `event ${/ kind="([^"]+)"/.exec(prompt)?.[1] ?? "of no kind"}`)
    return endTurn("completed")
  }
  if (prompt.startsWith("You are Kunkodo's checker"))
    return void callTools(current, [{ tool: "write_check", args: checkOf(prompt) }])
  const [, verb, rest = ""] = /^(\w+)(?: (.+))?$/s.exec(prompt) ?? []
  if (verb === "ask" && !rest) {
    if (!questionsEnabled) throw forbid("questions are not enabled")
    const id = randomUUID()
    questions.set(id, current)
    print({
      id,
      method: "item/tool/requestUserInput",
      params: {
        threadId: thread,
        turnId: current.id,
        itemId: randomUUID(),
        isBlocking: false,
        autoResolutionMs: null,
        questions: [
          {
            id: "color",
            header: "Color",
            question: "Which color?",
            isOther: true,
            isSecret: false,
            options: [
              { label: "Red", description: "Warm" },
              { label: "Blue", description: "Cool" }
            ]
          }
        ]
      }
    })
    return
  }
  if (verb === "code" && !rest) return streamCode(current)
  if (verb === "edit" && !rest) {
    const item = {
      type: "fileChange",
      id: randomUUID(),
      changes: [
        {
          path: "fixture.ts",
          kind: { type: "update" },
          diff: "@@ -1 +1 @@\n-const size = 1\n+const size = 2\n"
        }
      ]
    }
    say(current, "item/started", { item: { ...item, status: "inProgress" } })
    say(current, "item/completed", { item: { ...item, status: "completed" } })
    return endTurn("completed")
  }
  if (verb === "count" && !rest) return count(current)
  if (verb === "run" && rest) return void run(current, rest)
  if (verb === "run_then_mcp" && rest) {
    const { command, tool, args } = JSON.parse(rest) as {
      command: string
      tool: string
      args: unknown
    }
    return void run(current, command, { tool, args })
  }
  const [, tool, args] = /^(\w+) (.+)$/s.exec(rest) ?? []
  if (verb === "mcp" && tool && args)
    return void callTools(current, [{ tool, args: JSON.parse(args) }])
  if (verb === "mcp_batch" && rest) return void callTools(current, JSON.parse(rest))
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
  // Codex takes it, and adds the project to the trusted ones in the engineer's
  // settings (entry 0018 of the workstream agent-manager-core).
  if ("cwd" in params) throw forbid("a cwd for the thread")
  if (params.approvalsReviewer !== "user") throw forbid("a reviewer other than the user")
  questionsEnabled =
    experimental && params.config?.["features.default_mode_request_user_input"] === true
  thread = id
  // Every thread is given Kunkodo's MCP server, with the session's token.
  const url = params.config?.["mcp_servers.kunkodo.url"]
  const headers = params.config?.["mcp_servers.kunkodo.http_headers"]
  if (typeof url !== "string" || typeof headers !== "object" || headers === null)
    throw forbid("a thread without Kunkodo's MCP server")
  if (params.config?.["mcp_servers.kunkodo.default_tools_approval_mode"] !== "writes")
    throw forbid("Kunkodo's writes not left to the approval policy")
  for (const tool of kunkodoReads)
    if (params.config?.[`mcp_servers.kunkodo.tools.${tool}.approval_mode`] !== "approve")
      throw forbid(`Kunkodo's ${tool} left to ask for approval`)
  approvalPolicy = params.approvalPolicy
  sandbox = sandboxTypes[params.sandbox ?? ""] ?? "workspaceWrite"
  approvedTools = new Set(
    Object.entries(params.config ?? {}).flatMap(([key, value]) => {
      const [, tool] = /^mcp_servers\.kunkodo\.tools\.(\w+)\.approval_mode$/.exec(key) ?? []
      return tool && value === "approve" ? [tool] : []
    })
  )
  // A checker changes nothing, and asks nobody (decision-review 0003).
  if (
    approvedTools.has("write_check") &&
    (sandbox !== "readOnly" ||
      approvalPolicy !== "never" ||
      params.config?.["features.default_mode_request_user_input"] !== false ||
      params.config?.["features.hooks"] !== false ||
      params.config?.["features.plugins"] !== false)
  )
    throw forbid("a checker that can change something or ask")
  mcp = { url, headers: headers as Record<string, string> }
  const server = mcp
  // As Codex reports the start of each server, after the thread has opened.
  setImmediate(() =>
    startMcp(server).then(
      () => mcpStatus("ready"),
      () => mcpStatus("failed")
    )
  )
  // What an earlier process left, if it was not ended before this one came.
  const others = processesIn(process.cwd()).filter(({ pid }) => pid !== process.pid)
  note("opened", { thread: id, resumed, others, mcp: { url, headers } })
  return {
    thread: { id },
    model: params.model ?? "fake-model",
    approvalPolicy: params.approvalPolicy,
    approvalsReviewer: params.approvalsReviewer,
    sandbox: { type: sandbox }
  }
}

const model = (name: string, isDefault: boolean) => ({
  id: name,
  model: name,
  displayName: name.replace("-", " "),
  description: `The ${name} of the fake Codex.`,
  hidden: false,
  isDefault,
  supportedReasoningEfforts: [],
  defaultReasoningEffort: "medium"
})

/** Answers a request. What it returns as `afterwards` is run once the answer is out. */
function handle(method: string, params: Params): { result: object; afterwards?: () => void } {
  const ours = () => {
    if (!thread || params.threadId !== thread) throw forbid(`thread not found: ${params.threadId}`)
    return thread
  }
  if (method !== "initialize" && greeted !== "initialized")
    // Codex itself lets this pass. Its protocol does not.
    throw forbid(`${method} before "initialized"`)
  switch (method) {
    case "initialize":
      if (greeted !== "no") throw forbid("initialize twice")
      greeted = "initialize"
      experimental = params.capabilities?.experimentalApi === true
      mkdirSync(sessions, { recursive: true })
      return { result: { codexHome: home } }
    case "account/read":
      return {
        result: {
          account: { type: "chatgpt", email: "fake@example.com", planType: "plus" },
          requiresOpenaiAuth: true
        }
      }
    // As Codex answers: in pages, with more about each model than is used.
    case "model/list":
      if (thread) throw forbid("a list of models from a session's own process")
      return {
        result: params.cursor
          ? { data: [model("fake-small", false)], nextCursor: null }
          : { data: [model("fake-model", true)], nextCursor: "second-page" }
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
      for (const { type, role, content } of params.items ?? []) {
        // From anyone else, it would read as the user's words.
        if (type !== "message" || role !== "developer") throw forbid(`a ${type} of the ${role}`)
        const text = textOf(content, "input_text")
        keep(ours(), { kind: "notice", text })
      }
      return { result: {} }
    case "turn/start": {
      const id = ours()
      if (turn) throw forbid("a turn while another runs")
      if (params.approvalsReviewer !== "user") throw forbid("a reviewer other than the user")
      if (params.approvalPolicy) approvalPolicy = params.approvalPolicy
      if (params.sandboxPolicy?.type) sandbox = params.sandboxPolicy.type
      const prompt = textOf(params.input, "text")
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
      ours()
      // Codex refuses this too, and the turn can have ended a moment ago.
      if (params.turnId !== turn?.id) throw new Refused("no active turn to interrupt")
      return { result: {}, afterwards: () => endTurn("interrupted") }
    case "thread/backgroundTerminals/clean":
      if (!experimental) throw forbid(`${method} requires experimentalApi capability`)
      ours()
      for (const { pid } of running.values()) {
        try {
          if (pid !== undefined) process.kill(-pid, "SIGKILL")
        } catch {
          // It has just ended.
        }
      }
      return { result: {} }
    // Two that only the clean-up of the live tests uses (`LiveCodex.ts`). It
    // lists every thread, whatever it is asked: the harder case for that.
    case "thread/list":
      return {
        result: {
          data: readdirSync(sessions).map((name) => {
            const { payload } = JSON.parse(linesOf(name.slice(0, -".jsonl".length))[0] ?? "")
            return { ...payload, createdAt: Math.floor(Date.parse(payload.timestamp) / 1000) }
          })
        }
      }
    case "thread/delete": {
      const id = params.threadId ?? ""
      // As Codex says of one that another Codex has open.
      if (existsSync(join(sessions, "..", `${id}.writer`)))
        throw new Refused(`thread ${id} already has an active writer`)
      rmSync(fileOf(id))
      return { result: {} }
    }
    default:
      throw forbid(`the request ${method}, which the fake Codex does not know`)
  }
}

function receive(line: string) {
  const { id, method, params = {}, result }: Message = JSON.parse(line)
  if (id === undefined) {
    if (method === "initialized" && greeted === "initialize") greeted = "initialized"
    else forbid(`the notification ${method}`)
    return
  }
  if (method === undefined) {
    const current = typeof id === "string" ? questions.get(id) : undefined
    if (current && typeof id === "string") {
      questions.delete(id)
      notify("serverRequest/resolved", { requestId: id })
      if (current === turn) {
        answer(current, result?.answers?.color?.answers.join(", ") ?? "Cancelled")
        endTurn("completed")
      }
      return
    }
    const decision = result?.decision ?? result?.action ?? ""
    const decide = asked.get(id)
    asked.delete(id)
    if (!decide) forbid("an answer to no request")
    else if (!["accept", "acceptForSession", "decline"].includes(decision))
      forbid(`the decision "${decision}"`)
    decide?.(decision)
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
