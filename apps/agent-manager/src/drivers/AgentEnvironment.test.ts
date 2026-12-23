import { describe, expect, it } from "vitest"
import { agentEnvironment } from "./AgentEnvironment.ts"

describe("agentEnvironment", () => {
  it("passes on the engineer's settings, without another session's marks or the launch settings", () => {
    const env = agentEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/me",
      CLAUDE_CONFIG_DIR: "/home/me/.claude",
      CODEX_HOME: "/home/me/.codex",
      CLAUDECODE: "1",
      CODEX_THREAD_ID: "t",
      ELECTRON_RUN_AS_NODE: "1",
      KUNKODO_DATA_DIR: "/data",
      KUNKODO_AGENT_MANAGER_PORT: "7420",
      KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS: "http://localhost:5173",
      KUNKODO_AGENT_IDLE_TIMEOUT: "1 minute",
      KUNKODO_CLAUDE_PATH: "/bin/claude",
      KUNKODO_CODEX_PATH: "/bin/codex",
      KUNKODO_COORDINATOR_PORT: "7430",
      KUNKODO_COORDINATOR_URL: "https://team.example",
      KUNKODO_COORDINATOR_ALLOWED_ORIGINS: "http://localhost:5173",
      KUNKODO_COORDINATOR_DATABASE_URL: "postgres://kunkodo:s3cret@db.example/kunkodo",
      KUNKODO_ENGINEER_NAME: "Ada",
      KUNKODO_FORGE_POLL_INTERVAL: "10 seconds",
      KUNKODO_FORGE_LOOPBACK_ORIGINS: '{"github.com":"http://127.0.0.1:8888"}'
    })
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/me",
      CLAUDE_CONFIG_DIR: "/home/me/.claude",
      CODEX_HOME: "/home/me/.codex"
    })
  })
})
