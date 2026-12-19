// Puts the fake Codex (`FakeCodex.ts`) where a server finds it.
import { Schema } from "effect"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { requiredVersion } from "../../src/drivers/CodexCli.ts"

const Journal = Schema.Array(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        event: Schema.Literal("opened"),
        pid: Schema.Int,
        cwd: Schema.String,
        thread: Schema.String,
        resumed: Schema.Boolean,
        /** What else worked in its folder when it opened its thread. */
        others: Schema.Array(Schema.Struct({ pid: Schema.Int, command: Schema.String })),
        /** Kunkodo's MCP server, as its thread config names it. */
        mcp: Schema.Struct({
          url: Schema.String,
          headers: Schema.Record(Schema.String, Schema.String)
        })
      }),
      /** It went on although nobody read what it printed. */
      Schema.Struct({
        event: Schema.Literal("output broken"),
        pid: Schema.Int,
        cwd: Schema.String
      }),
      /** The driver did something that it must not. */
      Schema.Struct({
        event: Schema.Literal("forbidden"),
        pid: Schema.Int,
        cwd: Schema.String,
        what: Schema.String
      })
    ])
  )
)

export interface FakeCodexHome {
  readonly path: string
  readonly environment: Record<string, string>
  /** What the fake Codex processes have noted so far. */
  readonly journal: () => typeof Journal.Type
}

/** Installs the fake Codex in a folder, with a home of its own there. */
export function installFakeCodex(folder: string): FakeCodexHome {
  const home = join(folder, "codex home")
  const path = join(folder, "codex")
  const program = fileURLToPath(new URL("FakeCodex.ts", import.meta.url))
  mkdirSync(home, { recursive: true })
  // `exec`, so that the process the server starts is the fake itself. The
  // version is the one the driver asks for, whatever that becomes.
  writeFileSync(
    path,
    `#!/bin/sh
FAKE_CODEX_VERSION=${requiredVersion} exec "${process.execPath}" "${program}" "$@"
`,
    { mode: 0o755 }
  )
  const file = join(home, "journal.jsonl")
  return {
    path,
    environment: { KUNKODO_CODEX_PATH: path, CODEX_HOME: home },
    journal: () =>
      existsSync(file)
        ? Schema.decodeSync(Journal)(readFileSync(file, "utf8").trim().split("\n"))
        : []
  }
}
