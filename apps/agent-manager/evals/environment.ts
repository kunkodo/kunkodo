import { copyFileSync, mkdirSync, realpathSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"

export function evalEnvironment(folder: string): NodeJS.ProcessEnv {
  const home = join(folder, "home")
  const codex = join(home, ".codex")
  const claude = join(home, ".claude")
  const temp = join(folder, "tmp")
  for (const path of [home, codex, claude, temp]) mkdirSync(path, { mode: 0o700 })

  // Only credentials explicitly selected for this run. Never import settings,
  // hooks, rules or transcripts from an installed client's usual home.
  for (const [variable, destination] of [
    ["KUNKODO_EVAL_CODEX_AUTH_FILE", join(codex, "auth.json")],
    ["KUNKODO_EVAL_CLAUDE_AUTH_FILE", join(claude, ".credentials.json")]
  ] as const) {
    const source = process.env[variable]
    if (source) {
      if (!isAbsolute(source)) throw new Error(`${variable} requires an absolute path`)
      copyFileSync(realpathSync(source), destination)
    }
  }

  return {
    PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
    LANG: process.env.LANG,
    HOME: home,
    TMPDIR: temp,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: codex,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    KUNKODO_CLAUDE_PATH: process.env.KUNKODO_CLAUDE_PATH,
    KUNKODO_CODEX_PATH: process.env.KUNKODO_CODEX_PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    DISABLE_AUTOUPDATER: "1"
  }
}
