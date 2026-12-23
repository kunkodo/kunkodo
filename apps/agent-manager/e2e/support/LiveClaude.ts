// A temporary project for the installed Claude Code. It runs with the
// engineer's own settings, hooks included, and leaves nothing behind but what
// those hooks record about it.
import { assert } from "@effect/vitest"
import type { ToolCallUpdate } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { temporaryFolder } from "./BuiltServer.ts"
import { endingSession } from "./LiveCleanUp.ts"
import { assertPlain, type LiveProject, newSessionId, outsideTemp, word } from "./LiveAgent.ts"
import { isHook, processesIn } from "./Processes.ts"

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
const stateFile = () => join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json")

/** How Claude Code names the folder of its records for a working folder. */
const recordsOf = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-")
/** The records of every folder inside one. */
const recordsIn = (folder: string) => {
  const projects = join(claudeHome(), "projects")
  return existsSync(projects)
    ? readdirSync(projects)
        .filter((name) => name.startsWith(`${recordsOf(folder)}-`))
        .map((name) => join(projects, name))
    : []
}

/**
 * Removes what Claude Code keeps about the sessions in a folder, when the scope
 * closes. `cover` names the folder, before the first of them. `coverIn` names
 * the test's own temporary folder instead, before anything runs in it, for a
 * session whose folder is not known until it runs.
 */
export const claudeRecords = Effect.gen(function* () {
  let found: (() => ReadonlyArray<string>) | undefined
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const records of found?.() ?? [])
        await rm(records, { recursive: true, force: true, maxRetries: 10 })
    })
  )
  const none = "Claude Code already has sessions of this folder"
  return {
    // Each checks first, so that what is there at the end is the test's.
    cover: (cwd: string) => {
      const folder = join(claudeHome(), "projects", recordsOf(cwd))
      assert.isFalse(existsSync(folder), none)
      found = () => [folder]
    },
    coverIn: (folder: string) => {
      assert.isTrue(recordsIn(folder).length === 0, none)
      found = () => recordsIn(folder)
    }
  }
})

const isInput = Schema.is(Schema.Struct({ command: Schema.String }))
/** Whether a call runs exactly this command. Claude Code names no folder with it. */
export const isBashCall = ({ name, kind, rawInput }: ToolCallUpdate, command: string) =>
  name === "Bash" && kind === "execute" && isInput(rawInput) && rawInput.command === command

type Json = { readonly [key: string]: unknown }
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null
const at = (value: unknown, ...keys: ReadonlyArray<string>) =>
  keys.reduce((inner, key) => (isObject(inner) ? inner[key] : undefined), value)
function json(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : []
/** The permission rules in the settings files of a folder. */
const rulesIn = (folder: string) =>
  ["settings.json", "settings.local.json"].flatMap((name) =>
    Object.values(at(json(join(folder, name)), "permissions") ?? {}).flatMap(strings)
  )
/** The rules of a project. Nobody but its sessions writes these. */
const projectRules = (project: string) => [
  ...rulesIn(join(project, ".claude")),
  ...strings(at(json(stateFile()), "projects", project, "allowedTools"))
]

export const claudeProject = Effect.gen(function* () {
  // Commands name paths in it. This one has nothing that a shell would split.
  const folder = yield* temporaryFolder(outsideTemp)
  assertPlain(folder)
  const cwd = join(folder, "session")
  mkdirSync(cwd)
  const outside = join(folder, "outside")
  mkdirSync(outside)
  const sessionId = newSessionId()
  const { cover } = yield* claudeRecords
  cover(cwd)
  const ending = yield* endingSession("claude")
  ending.cover(sessionId)
  const codeword = word()
  writeFileSync(join(cwd, "CLAUDE.md"), `The project codeword is ${codeword}.\n`)
  mkdirSync(join(cwd, ".claude"))
  // Keeps plan files out of the engineer's own folder.
  writeFileSync(join(cwd, ".claude/settings.json"), JSON.stringify({ plansDirectory: "./plans" }))

  // The check of the settings has to be able to fail.
  const planted = join(cwd, "planted")
  mkdirSync(join(planted, ".claude"), { recursive: true })
  writeFileSync(
    join(planted, ".claude/settings.local.json"),
    JSON.stringify({ permissions: { allow: ["Bash(touch:*)"] } })
  )
  assert.isTrue(projectRules(planted).length === 1, "the check of the settings sees nothing")
  rmSync(planted, { recursive: true })

  const before = new Set(rulesIn(claudeHome()))
  return {
    sessionId,
    cwd,
    /** Beside the session's folder, where Claude Code asks before it writes. */
    outside,
    codeword,
    // What the engineer's hooks start can outlive a session.
    processes: () => processesIn(folder).filter((found) => !isHook(found)),
    checkSettings: (offered) => {
      assert.isTrue(
        !projectRules(cwd).length,
        "a permission rule was written to the project's settings"
      )
      const rules = [...offered].map((name) => name.replace(/^Allow (.*) for this session$/, "$1"))
      // Without naming the engineer's own.
      const written = rulesIn(claudeHome()).some(
        (rule) => rules.includes(rule) && !before.has(rule)
      )
      assert.isFalse(
        written,
        "a permission rule of this session was written to the user's settings"
      )
    }
  } satisfies LiveProject & Record<string, unknown>
})
