// A temporary project for the installed Claude Code. It runs with the
// engineer's own settings, hooks included, and leaves nothing behind but what
// those hooks record about it.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { temporaryFolder } from "./BuiltServer.ts"
import { type LiveProject, newSessionId, word } from "./LiveAgent.ts"
import { isHook, processesIn } from "./Processes.ts"

const ownFolder = process.env.CLAUDE_CONFIG_DIR
const claudeHome = ownFolder || join(homedir(), ".claude")
const stateFile = join(ownFolder || homedir(), ".claude.json")

/** Removes what Claude Code keeps about the sessions in a folder, at the end. */
export const forgetClaudeSessions = (cwd: string) =>
  Effect.addFinalizer(() =>
    Effect.promise(() =>
      rm(join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")), {
        recursive: true,
        force: true,
        maxRetries: 10
      })
    )
  )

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
  ...strings(at(json(stateFile), "projects", project, "allowedTools"))
]

export const claudeProject = Effect.gen(function* () {
  const cwd = yield* temporaryFolder(tmpdir())
  yield* forgetClaudeSessions(cwd)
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
  assert.lengthOf(projectRules(planted), 1, "the check of the settings sees nothing")
  rmSync(planted, { recursive: true })

  const before = new Set(rulesIn(claudeHome))
  return {
    sessionId: newSessionId(),
    cwd,
    codeword,
    // What the engineer's hooks start can outlive a session.
    processes: () => processesIn(cwd).filter((found) => !isHook(found)),
    checkSettings: (offered) => {
      assert.isEmpty(projectRules(cwd), "a permission rule was written to the project's settings")
      const rules = [...offered].map((name) => name.replace(/^Allow (.*) for this session$/, "$1"))
      // Without naming the engineer's own.
      const written = rulesIn(claudeHome).some((rule) => rules.includes(rule) && !before.has(rule))
      assert.isFalse(
        written,
        "a permission rule of this session was written to the user's settings"
      )
    }
  } satisfies LiveProject & { codeword: string }
})
