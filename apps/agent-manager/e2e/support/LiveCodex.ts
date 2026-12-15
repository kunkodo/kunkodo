// A temporary repository for the installed Codex. It runs with the engineer's
// own settings, and leaves nothing behind but what their hooks record about it.
import { assert } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { installedCodex } from "../../src/drivers/CodexCli.ts"
import { makeCodexRpc } from "../../src/drivers/CodexRpc.ts"
import { makeRepository, temporaryFolder } from "./BuiltServer.ts"
import { type LiveProject, newSessionId, word } from "./LiveAgent.ts"
import { processesIn } from "./Processes.ts"

/** Not in /tmp or TMPDIR: Codex's sandbox lets commands write there. */
export const outsideTemp = "/var/tmp"

const ThreadList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })

const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")
function read(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

const headerOf = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ payload: Schema.Struct({ id: Schema.String, cwd: Schema.String }) })
  )
)
/**
 * The threads of a folder that Codex does not list: it keeps a file of one that
 * was closed before its first turn. The first line of each file says whose it
 * is. Only files from this test on are looked at.
 */
function unlistedThreads(cwd: string, since: number): string[] {
  const sessions = join(codexHome, "sessions")
  if (!existsSync(sessions)) return []
  return readdirSync(sessions, { recursive: true, encoding: "utf8" }).flatMap((name) => {
    const file = join(sessions, name)
    if (
      !name.endsWith(".jsonl") ||
      (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) < since
    )
      return []
    const [line = ""] = read(file).split("\n", 1)
    return headerOf(line).pipe(
      Option.filter(({ payload }) => payload.cwd === cwd),
      Option.match({ onNone: () => [], onSome: ({ payload }) => [payload.id] })
    )
  })
}

/** Deletes every thread that worked in a folder, and returns how many. The driver has no way to. */
const deleteThreads = Effect.fnUntraced(function* (cwd: string, since: number) {
  const found = yield* installedCodex.find
  if (!found) return 0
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
  for (const { id } of data) yield* rpc.request("thread/delete", { threadId: id }, Schema.Json, 60)
  for (const threadId of unlistedThreads(cwd, since))
    yield* rpc.request("thread/delete", { threadId }, Schema.Json, 60)
  return data.length
}, Effect.scoped)

/**
 * Deletes what Codex keeps about the sessions in a folder. A test runs it last,
 * and fails when it finds nothing to delete. It runs by itself after a test
 * that has failed.
 */
export const codexSessionsIn = Effect.fnUntraced(function* (cwd: string) {
  const since = Date.now()
  let done = false
  yield* Effect.addFinalizer(() =>
    done
      ? Effect.void
      : deleteThreads(cwd, since).pipe(
          Effect.catch((error) =>
            Effect.logError(`Could not delete the Codex threads in ${cwd}: ${error._tag}`)
          )
        )
  )
  const forget = Effect.gen(function* () {
    assert.isAbove(yield* deleteThreads(cwd, since), 0, "found no Codex thread, so one may be left")
    done = true
  })
  return { forget }
})

function ruleFiles(home: string) {
  try {
    return readdirSync(join(home, "rules")).map((name) => join("rules", name))
  } catch {
    return []
  }
}
/** The settings files that name a folder. Only their names: the rest is the engineer's. */
const filesNaming = (folder: string, home = codexHome) =>
  ["config.toml", "hooks.json", "AGENTS.md", ...ruleFiles(home)].filter((name) =>
    read(join(home, name)).includes(folder)
  )

export const codexProject = Effect.gen(function* () {
  const folder = yield* temporaryFolder(outsideTemp)
  const codeword = word()
  // A repository with a worktree, as Kunkodo makes one for a session.
  const { path, git } = makeRepository(join(folder, "repository"))
  writeFileSync(join(path, "AGENTS.md"), `The project codeword is ${codeword}.\n`)
  git("add", "AGENTS.md")
  git("commit", "--quiet", "--message=first")
  const cwd = join(folder, "worktree")
  git("worktree", "add", "--quiet", "-b", "kunkodo/live", cwd)
  const { forget } = yield* codexSessionsIn(cwd)
  const outside = join(folder, "outside")
  mkdirSync(outside)

  // The check of the settings has to be able to fail.
  const planted = join(folder, "planted")
  mkdirSync(planted)
  writeFileSync(join(planted, "config.toml"), `[projects."${cwd}"]\ntrust_level = "trusted"\n`)
  assert.lengthOf(filesNaming(folder, planted), 1, "the check of the settings sees nothing")

  return {
    sessionId: newSessionId(),
    cwd,
    /** A folder that the sandbox keeps the session from writing in. */
    outside,
    codeword,
    git,
    forget,
    processes: () => processesIn(folder),
    checkSettings: () => {
      assert.deepStrictEqual(filesNaming(folder), [], "the project was written to the settings")
    }
  } satisfies LiveProject & Record<string, unknown>
})
export type CodexProject = Effect.Success<typeof codexProject>
