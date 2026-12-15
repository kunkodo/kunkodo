// Manual only. Run pnpm --filter @kunkodo/agent-manager live:server [agent].
//
// Starts the built server on a temporary data directory and repository, and
// takes a real agent (default claude) through a session over the real client.
// It uses the installed CLI and login, and spends model capacity. It prints
// what happened, never what the agent said beyond the expected answers.
import { AgentManagerClient } from "@kunkodo/client"
import { Effect, Layer, Stream } from "effect"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync
} from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const agent = process.argv[2] ?? "claude"
const root = realpathSync(mkdtempSync(join(tmpdir(), "kunkodo-server-")))
const repository = join(root, "project")
const logFile = join(root, "server.log")
const word = randomUUID().slice(0, 8)

// Codex may write in the session's folder without asking, and stops the
// commands that a turn leaves running. So it is told to ask, and only Claude
// is asked to leave one behind.
const codex = agent === "codex"
const runs = (command) =>
  `Run ${codex ? "the shell" : "Bash"} once with exactly this command: ${command}\n` +
  (codex
    ? "Ask for escalated permissions (require_escalated) for it. Do not try it in the sandbox first.\n"
    : "")
/** Whether a request is for exactly this command, which Codex runs in a login shell. */
const isFor = (request, command) => {
  const asked = request?.subject.toolCall.rawInput?.command
  return codex ? /^\S*sh -lc '([^']*)'$/.exec(asked)?.[1] === command : asked === command
}

let stage = "startup"
const pass = (message) => console.log("PASS", message)
function check(ok, what) {
  if (!ok) throw new Error(what)
}

// ── Processes ───────────────────────────────────────────────────────────────

// Every process the server started, and what those started, by start time, so
// that a reused pid is not taken for one of them.
const known = new Map()
function rows() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => {
      const [pid, parent, group, ...started] = line.trim().split(/\s+/)
      return { pid: +pid, parent: +parent, group: +group, started: started.join(" ") }
    })
}
function alive() {
  const all = rows()
  const ours = () => all.filter((row) => known.get(row.pid) === row.started)
  let size
  do {
    size = known.size
    const pids = new Set(ours().map((row) => row.pid))
    for (const row of all)
      if (!known.has(row.pid) && (pids.has(row.parent) || pids.has(row.group)))
        known.set(row.pid, row.started)
  } while (known.size !== size)
  return ours()
}
/** Processes with a text in their arguments. */
const named = (text) =>
  execFileSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(text)).length
const agents = () => alive().filter((row) => row.pid !== server?.pid)
const watch = setInterval(alive, 250)

// ── The server ──────────────────────────────────────────────────────────────

async function freePort() {
  const free = createServer().listen(0, "127.0.0.1")
  await once(free, "listening")
  const found = free.address().port
  free.close()
  return found
}
const port = await freePort()

let server
async function start() {
  server = launch(port)
  known.set(server.pid, rows().find((row) => row.pid === server.pid).started)
  for (let i = 0; i < 300; i++) {
    if ((await status({}, "/").catch(() => 503)) === 200) return
    check(server.exitCode === null, "the server exited at startup")
    await delay(100)
  }
  throw new Error("the server did not start")
}
function launch(onPort) {
  const log = openSync(logFile, "a")
  const launched = spawn(
    process.execPath,
    [fileURLToPath(new URL("../dist/server/main.js", import.meta.url))],
    {
      env: {
        ...process.env,
        KUNKODO_DATA_DIR: join(root, "data"),
        KUNKODO_AGENT_MANAGER_PORT: String(onPort)
      },
      stdio: ["ignore", log, log]
    }
  )
  closeSync(log)
  return launched
}

/**
 * The status of a request with these headers. 101 is an open WebSocket. The
 * server can close a refused upgrade before its answer is read: ask again.
 */
async function status(headers, path) {
  for (let tries = 0; ; tries++) {
    try {
      return await statusOnce(headers, path)
    } catch (error) {
      if (error.code !== "ECONNRESET" || tries === 10) throw error
    }
  }
}
const statusOnce = (headers, path = "/rpc") =>
  new Promise((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port, path, headers })
      .on("response", (response) => resolve(response.resume().statusCode))
      .on("upgrade", (response, socket) => resolve(socket.destroy() && response.statusCode))
      .on("error", reject)
      .end()
  })
const upgrade = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13"
}

/** Runs an effect with a client on a connection of its own, then disconnects. */
const connected = (use) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(AgentManagerClient.layer(`ws://127.0.0.1:${port}/rpc`))
      return yield* use(yield* AgentManagerClient.pipe(Effect.provide(context)))
    }).pipe(Effect.scoped, Effect.timeout("3 minutes"))
  )

const prompt = (client, sessionId, text) =>
  client.PromptSession({ sessionId, prompt: [{ type: "text", text }] })

/** Follows a session from a cursor until `until` accepts an update. */
const follow = (client, sessionId, afterCursor, until) =>
  client.SessionUpdates({ sessionId, afterCursor }).pipe(Stream.takeUntil(until), Stream.runCollect)

const isEnd = ({ update }) => update.sessionUpdate === "state_update" && update.state === "idle"
const says = ({ update }) => update.sessionUpdate === "agent_message_chunk"
const answerOf = (updates) =>
  updates
    .filter(says)
    .map(({ update }) => update.content.text ?? "")
    .join("")
const count = "Write out the numbers 1 to 300 in words, one per line. Use no tools."

// ── The journey ─────────────────────────────────────────────────────────────

const git = (...args) =>
  execFileSync("git", ["-C", repository, ...args], { encoding: "utf8", stdio: "pipe" })

try {
  mkdirSync(join(repository, "src"), { recursive: true })
  git("init", "--quiet", "--template=", "--initial-branch=main")
  const author = ["-c", "user.name=Live", "-c", "user.email=live@example.com"]
  const commit = ["commit", "--quiet", "--allow-empty", "--no-verify", "--message", "Start"]
  git(...author, "-c", "commit.gpgsign=false", ...commit)

  await start()
  pass(`server started on 127.0.0.1:${port}, page served`)

  stage = "who may connect"
  check((await status(upgrade)) === 101, "no origin")
  check((await status({ ...upgrade, origin: `http://127.0.0.1:${port}` })) === 101, "own origin")
  for (const headers of [
    { origin: `http://localhost:${port}` },
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: "file://" },
    { host: `evil.example:${port}` }
  ])
    check((await status({ ...upgrade, ...headers })) === 403, JSON.stringify(headers))
  pass("foreign origin, null, file:// and foreign host refused with 403")

  stage = "create"
  const session = await connected(
    Effect.fnUntraced(function* (client) {
      const health = yield* client.Health()
      const { found, version, loggedIn } = yield* client.GetAgentStatus({ agent })
      pass(`health ${health.status}; ${agent} found ${found} ${version}, logged in ${loggedIn}`)
      const project = yield* client.RegisterProject({ name: "live", path: join(repository, "src") })
      check(project.path === repository, "canonical path")
      return yield* client.CreateSession({ projectId: project.id, agent })
    })
  )
  const { id: sessionId, projectId, checkout } = session
  check(existsSync(checkout.path) && checkout.branch === `kunkodo/${sessionId}`, "worktree")
  pass("project registered, session created in its worktree")

  stage = "prompt, stream, permission"
  const proof = join(checkout.path, "live-proof")
  const asked = await connected(
    Effect.fnUntraced(function* (client) {
      yield* prompt(
        client,
        sessionId,
        `Remember the code ${word}. Then: ${runs("touch live-proof")}Use no other tools. Then reply with just ok.`
      )
      return yield* follow(
        client,
        sessionId,
        0,
        (item) => item.update.sessionUpdate === "permission_request" || isEnd(item)
      )
    })
  )
  const request = asked.at(-1).update.request
  check(isFor(request, "touch live-proof"), "expected one request")
  check(!existsSync(proof), "the command ran before it was allowed")
  pass(`permission requested at cursor ${asked.at(-1).cursor}; then disconnected`)

  stage = "resume from a cursor"
  const rest = await connected(
    Effect.fnUntraced(function* (client) {
      const [pending] = yield* client.ListPendingPermissionRequests({ sessionId })
      check(pending.id === request.id, "still pending")
      const option = pending.options.find(({ kind }) => kind === "allow_once")
      yield* client.AnswerPermissionRequest({
        requestId: pending.id,
        outcome: { outcome: "selected", optionId: option.optionId }
      })
      const updates = yield* follow(client, sessionId, asked.at(-1).cursor, isEnd)
      const { updates: log } = yield* client.ReadSessionUpdates({ sessionId, limit: 1000 })
      const cursors = [...asked, ...updates].map(({ cursor }) => cursor)
      check(
        cursors.every((cursor, i) => cursor === i + 1 && log[i].cursor === cursor),
        "no gap and no duplicate"
      )
      return updates
    })
  )
  check(rest.at(-1).update.stopReason === "end_turn", "turn ended")
  check(existsSync(proof) && !existsSync(join(repository, "live-proof")), "ran in the worktree")
  pass(
    `answered and resumed on a new connection: cursors 1 to ${rest.at(-1).cursor}, no gap, ended end_turn`
  )

  stage = "cancel"
  await connected(
    Effect.fnUntraced(function* (client) {
      yield* prompt(client, sessionId, count)
      const running = yield* follow(client, sessionId, rest.at(-1).cursor, says)
      yield* client.CancelSession({ sessionId })
      const end = yield* follow(client, sessionId, running.at(-1).cursor, isEnd)
      check(end.at(-1).update.stopReason === "cancelled", "cancelled")
    })
  )
  pass("running turn cancelled")

  stage = "a command that detaches itself"
  const nonce = randomUUID()
  const detached = `nohup node -e "setTimeout(() => {}, 600000)" ${nonce} >/dev/null 2>&1 & echo started`
  if (!codex) {
    await connected(
      Effect.fnUntraced(function* (client) {
        const { headCursor } = yield* client.GetSession({ sessionId })
        yield* prompt(
          client,
          sessionId,
          `${runs(detached)}Then reply with just ok. No other tools.`
        )
        const until = (item) => item.update.sessionUpdate === "permission_request" || isEnd(item)
        const last = (yield* follow(client, sessionId, headCursor, until)).at(-1)
        const wanted = last.update.request
        // Approve this command and nothing else: it runs on the engineer's machine.
        check(isFor(wanted, detached), "expected one request")
        yield* client.AnswerPermissionRequest({
          requestId: wanted.id,
          outcome: {
            outcome: "selected",
            optionId: wanted.options.find(({ kind }) => kind === "allow_once").optionId
          }
        })
        yield* follow(client, sessionId, last.cursor, isEnd)
      })
    )
    check(named(nonce) === 1, "it is not running")
    pass("the agent left a detached command running")
  }

  stage = "a second server on the same data"
  const cut = await connected(
    Effect.fnUntraced(function* (client) {
      const { headCursor } = yield* client.GetSession({ sessionId })
      yield* prompt(client, sessionId, count)
      return (yield* follow(client, sessionId, headCursor, says)).at(-1).cursor
    })
  )
  const before = agents().length
  check(before > 0, "an agent process is running")
  const second = launch(await freePort())
  const [exitCode] = await once(second, "exit")
  check(exitCode !== 0, "it started")
  check(readFileSync(logFile, "utf8").includes("KUNKODO_DATA_DIR"), "it does not say what to do")
  check(
    agents().length >= before && (codex || named(nonce) === 1),
    "it ended the agents of the first"
  )
  pass(`refused with exit code ${exitCode}, and the running agent was left alone`)

  stage = "kill -9 during a turn"
  server.kill("SIGKILL")
  await once(server, "exit")
  // Nothing is left to end them. Some stop when they next notice.
  await delay(2000)
  const left = agents().length
  check(codex || named(nonce) === 1, "the detached command ended by itself, so this proves nothing")
  const starting = Date.now()
  await start()
  const took = ((Date.now() - starting) / 1000).toFixed(1)
  // Nobody has sent a prompt yet, so no new agent has been started.
  check(named(nonce) === 0 && agents().length === 0, `${agents().length} agent processes are left`)
  pass(
    `2 s after kill -9, ${left} agent processes were left; started again in ${took} s, and all had been ended before any new agent`
  )
  await connected(
    Effect.fnUntraced(function* (client) {
      const recovered = yield* follow(client, sessionId, cut, isEnd)
      const { stopReason, error } = recovered.at(-1).update
      check(stopReason === "error", "ended with an error")
      console.log(`PASS started again: the turn ended "${stopReason}": ${error.message}`)
      yield* prompt(
        client,
        sessionId,
        "Use no tools. Which code did I ask you to remember? And were you told that the Agent Manager restarted? Reply with just the code, then yes or no."
      )
      const answer = answerOf(yield* follow(client, sessionId, recovered.at(-1).cursor, isEnd))
      check(answer.includes(word) && /yes/i.test(answer), "the agent was resumed and told")
    })
  )
  pass("the agent was resumed, still knew the code, and had been told of the restart")

  stage = "SIGTERM during a turn"
  await connected(
    Effect.fnUntraced(function* (client) {
      const { headCursor } = yield* client.GetSession({ sessionId })
      yield* prompt(client, sessionId, count)
      yield* follow(client, sessionId, headCursor, says)
    })
  )
  const running = agents().length
  check(running > 0, "an agent process is running")
  const stopping = Date.now()
  server.kill("SIGTERM")
  const [code] = await once(server, "exit")
  check(agents().length === 0, "the server left agent processes")
  pass(
    `SIGTERM: ${running} agent processes ended, exit code ${code}, in ${((Date.now() - stopping) / 1000).toFixed(1)} s`
  )

  stage = "SIGHUP during a turn"
  await start()
  await connected(
    Effect.fnUntraced(function* (client) {
      const { headCursor } = yield* client.GetSession({ sessionId })
      yield* prompt(client, sessionId, count)
      yield* follow(
        client,
        sessionId,
        headCursor,
        (item) => item.cursor > headCursor + 2 && says(item)
      )
    })
  )
  check(agents().length > 0, "an agent process is running")
  server.kill("SIGHUP")
  const [hungUp] = await once(server, "exit")
  check(agents().length === 0, "the server left agent processes")
  pass(`SIGHUP: agent processes ended, exit code ${hungUp}`)

  stage = "close and remove"
  await start()
  await connected(
    Effect.fnUntraced(function* (client) {
      const closed = yield* client.CloseSession({ sessionId })
      check(closed.closedAt !== undefined, "closed")
      const refused = yield* client.RemoveSessionWorktree({ sessionId }).pipe(Effect.flip)
      check(refused._tag === "WorktreeHasUncommittedChanges", "protects uncommitted work")
      rmSync(proof)
      yield* client.RemoveSessionWorktree({ sessionId })
      yield* client.RemoveProject({ projectId })
    })
  )
  check(!existsSync(checkout.path) && git("branch", "--list", "kunkodo/*") === "", "removed")
  pass("session closed; worktree kept while it had a new file, then removed with its branch")

  stage = "no leftover processes"
  server.kill("SIGINT")
  await once(server, "exit")
  check(alive().length === 0, "processes left")
  pass(stage)
  rmSync(root, { recursive: true, force: true })
} catch (error) {
  console.error(`FAIL ${stage}: ${error instanceof Error ? error.message : "unknown"}`)
  console.error(`The server's log and data are in ${root}`)
  process.exitCode = 1
} finally {
  clearInterval(watch)
  // Only what this script started, checked by start time.
  for (const { pid } of alive()) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      /* It has just ended. */
    }
  }
}
