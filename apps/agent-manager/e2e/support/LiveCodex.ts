// A temporary repository for the installed Codex. It runs with the engineer's
// own settings, and leaves nothing behind but what their hooks record about it.
import { assert } from "@effect/vitest"
import type { ToolCallUpdate } from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { isAbsolute, join } from "node:path"
import { atLeast } from "../../src/drivers/AgentCli.ts"
import { installedCodex, requiredVersion } from "../../src/drivers/CodexCli.ts"
import { makeCodexRpc } from "../../src/drivers/CodexRpc.ts"
import { endingAllIn, makeRepository, temporaryFolder } from "./BuiltServer.ts"
import { type LiveProject, newSessionId, word } from "./LiveAgent.ts"
import { isOfSession, processesIn } from "./Processes.ts"

/** Not in /tmp or TMPDIR: Codex's sandbox lets commands write there. */
export const outsideTemp = "/var/tmp"

const isKnownShell = (path: string) =>
  // A relative one could be a file of the agent's own.
  isAbsolute(path) &&
  [
    ...["sh", "bash", "zsh"].flatMap((name) => [`/bin/${name}`, `/usr/bin/${name}`]),
    // The engineer's own, which Codex uses.
    userInfo().shell,
    process.env.SHELL
  ].includes(path)
const isInput = Schema.is(Schema.Struct({ command: Schema.String, cwd: Schema.String }))
/**
 * Whether a call runs exactly this command in this folder. Goes by what Codex
 * is about to run, a known shell with the command, and not by the title that
 * the driver makes of it.
 */
export const isShellCall = (
  { name, kind, rawInput }: ToolCallUpdate,
  command: string,
  cwd: string
) => {
  if (name !== "shell" || kind !== "execute" || !isInput(rawInput) || rawInput.cwd !== cwd)
    return false
  const [, shell, run] = /^(\S+) -lc '([^']*)'$/.exec(rawInput.command) ?? []
  return shell !== undefined && isKnownShell(shell) && run === command
}

const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex")
function read(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

const isThread = Schema.is(
  Schema.Struct({ id: Schema.String, cwd: Schema.String, createdAt: Schema.Finite })
)
const ThreadList = Schema.Struct({ data: Schema.Array(Schema.Json) })
/**
 * Those of some threads that are certain to be a test's own: in its folder, and
 * not older than the test. Whatever Codex was asked for, its answer is checked.
 */
export const ownThreads = (threads: ReadonlyArray<unknown>, cwd: string, since: number) =>
  threads.flatMap((thread) =>
    // `createdAt` is in seconds.
    isThread(thread) && thread.cwd === cwd && thread.createdAt >= Math.floor(since / 1000)
      ? [thread.id]
      : []
  )

const headerIn = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      payload: Schema.Struct({ id: Schema.String, cwd: Schema.String, timestamp: Schema.String })
    })
  )
)
/**
 * The threads that Codex has files of, by their first lines. It does not list
 * one that was closed before its first turn. Only files from this test on are
 * looked at.
 */
function threadsOnDisk(since: number) {
  const sessions = join(codexHome(), "sessions")
  if (!existsSync(sessions)) return []
  return readdirSync(sessions, { recursive: true, encoding: "utf8" }).flatMap((name) => {
    const file = join(sessions, name)
    const changed = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0
    if (!name.endsWith(".jsonl") || changed < since) return []
    const [line = ""] = read(file).split("\n", 1)
    return headerIn(line).pipe(
      Option.match({
        onNone: () => [],
        onSome: ({ payload: { id, cwd, timestamp } }) => [
          { id, cwd, createdAt: Math.floor(Date.parse(timestamp) / 1000) }
        ]
      })
    )
  })
}

/**
 * Deletes the threads of a test that worked in a folder, and returns how many
 * Codex had listed. The driver has no way to.
 */
const deleteThreads = Effect.fnUntraced(function* (cwd: string, since: number) {
  const found = yield* installedCodex.find
  // An older one may take the requests below for something else.
  if (!found || !atLeast(found.version, requiredVersion)) return 0
  const codex = yield* Effect.acquireRelease(
    Effect.sync(() => installedCodex.start(found.path, homedir())),
    ({ end }) => end
  )
  const rpc = makeCodexRpc(codex, {
    notification: () => Effect.void,
    request: () => Effect.void
  })
  // It fails once the process has ended, as it always does.
  yield* Effect.forkScoped(Effect.ignore(rpc.run))
  const clientInfo = { name: "kunkodo", title: "Kunkodo", version: "0.0.0" }
  yield* rpc.request("initialize", { clientInfo, capabilities: null }, Schema.Json, 60)
  yield* rpc.notify("initialized")
  // Codex takes a thread of any client of its app-server for one of "vscode".
  const sourceKinds = ["vscode", "appServer", "exec", "cli", "subAgent", "unknown"]
  const { data } = yield* rpc.request(
    "thread/list",
    { cwd, limit: 100, modelProviders: [], sourceKinds },
    ThreadList,
    60
  )
  const listed = ownThreads(data, cwd, since)
  const all = new Set([...listed, ...ownThreads(threadsOnDisk(since), cwd, since)])
  for (const threadId of all) yield* rpc.request("thread/delete", { threadId }, Schema.Json, 60)
  return listed.length
}, Effect.scoped)

/**
 * Deletes what Codex keeps about the sessions in a folder, which `cover` names.
 * A test runs `forget` last, and fails when that finds nothing to delete. After
 * a test that has failed, it is done when the scope closes.
 */
export const codexRecords = Effect.gen(function* () {
  const since = Date.now()
  let folder: string | undefined
  const deleted = Effect.suspend(() =>
    folder === undefined ? Effect.succeed(0) : deleteThreads(folder, since)
  )
  yield* Effect.addFinalizer(() =>
    deleted.pipe(
      Effect.catch((error) =>
        Effect.logError(`Could not delete the Codex threads of a test: ${error._tag}`)
      )
    )
  )
  return {
    cover: (cwd: string) => {
      folder = cwd
    },
    forget: Effect.gen(function* () {
      const count = yield* deleted.pipe(
        // Without Codex's own words, which can name anything of the engineer's.
        Effect.catch(({ _tag }) =>
          Effect.die(new Error(`Could not delete the Codex threads of a test: ${_tag}`))
        )
      )
      assert.isTrue(count > 0, "found no Codex thread, so one may be left")
      folder = undefined
    })
  }
})

function ruleFiles(home: string) {
  try {
    return readdirSync(join(home, "rules")).map((name) => join("rules", name))
  } catch {
    return []
  }
}
/** The settings files that name a folder. Only their names: the rest is the engineer's. */
const filesNaming = (folder: string, home = codexHome()) =>
  ["config.toml", "hooks.json", "AGENTS.md", ...ruleFiles(home)].filter((name) =>
    read(join(home, name)).includes(folder)
  )

export const codexProject = Effect.gen(function* () {
  const folder = yield* temporaryFolder(outsideTemp)
  const codeword = word()
  const sessionId = newSessionId()
  const { cover, forget } = yield* codexRecords
  // Not what else works there: it can be a helper of the engineer's that also
  // serves their other sessions.
  yield* endingAllIn(folder, isOfSession(sessionId))
  // A repository with a worktree, as Kunkodo makes one for a session.
  const { path, git } = makeRepository(join(folder, "repository"))
  writeFileSync(join(path, "AGENTS.md"), `The project codeword is ${codeword}.\n`)
  git("add", "AGENTS.md")
  git("commit", "--quiet", "--message=first")
  const cwd = join(folder, "worktree")
  git("worktree", "add", "--quiet", "-b", "kunkodo/live", cwd)
  cover(cwd)
  const outside = join(folder, "outside")
  mkdirSync(outside)

  // The check of the settings has to be able to fail.
  const planted = join(folder, "planted")
  mkdirSync(planted)
  writeFileSync(join(planted, "config.toml"), `[projects."${cwd}"]\ntrust_level = "trusted"\n`)
  assert.isTrue(filesNaming(folder, planted).length === 1, "the check of the settings sees nothing")

  return {
    sessionId,
    cwd,
    /** A folder that the sandbox keeps the session from writing in. */
    outside,
    codeword,
    git,
    forget,
    processes: () => processesIn(folder),
    checkSettings: () => {
      assert.isTrue(!filesNaming(folder).length, "the project was written to the settings")
    }
  } satisfies LiveProject & Record<string, unknown>
})
export type CodexProject = Effect.Success<typeof codexProject>
