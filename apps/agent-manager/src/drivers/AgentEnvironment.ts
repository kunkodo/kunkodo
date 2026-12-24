// What an agent CLI puts into the environment of the commands, hooks and MCP
// servers it starts. When the Agent Manager was itself started from one of
// those, they would tell its agents that they run inside that other session,
// and hand them its ids, its messaging socket and its task list.
//
// The Claude Code names are what 2.1.346 sets for a Bash command and for a
// hook in an otherwise empty environment, plus the plugin and task list ones.
// Settings the engineer chose (CLAUDE_CONFIG_DIR, CODEX_HOME, API keys,
// provider switches) are not in the list and reach the agent.
const nestedSession = [
  "AI_AGENT",
  "CLAUDECODE",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_CODE_TASK_LIST_ID",
  "CLAUDE_EFFORT",
  "CLAUDE_ENV_FILE",
  "CLAUDE_PID",
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PROJECT_DIR",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_MCP_PARENT_BINDING_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID"
]

// What only started the Agent Manager, and is about it, not about the agents
// or git, which run without it too (`Git.ts`).
// The desktop app runs it with Electron's binary as Node: passed on, any
// Electron app that an agent starts would run as Node too. The Kunkodo
// settings name this Agent Manager's data, port and agents, and its
// Coordinator: passed on, a Kunkodo that an agent starts, such as one it is
// working on, would use them, and its development defaults would not keep it
// off this one's data. Where the forges are for tests (events-integrations
// 0016), which workflows write by, goes too, and so do the Coordinator's own
// settings, should they have reached it.
export const launchSettings = [
  "ELECTRON_RUN_AS_NODE",
  "KUNKODO_DATA_DIR",
  "KUNKODO_AGENT_MANAGER_PORT",
  "KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS",
  "KUNKODO_AGENT_IDLE_TIMEOUT",
  "KUNKODO_CLAUDE_PATH",
  "KUNKODO_CODEX_PATH",
  "KUNKODO_COORDINATOR_PORT",
  "KUNKODO_COORDINATOR_URL",
  "KUNKODO_COORDINATOR_WORKFLOW_MACHINE",
  "KUNKODO_COORDINATOR_ALLOWED_ORIGINS",
  "KUNKODO_COORDINATOR_DATABASE_URL",
  "KUNKODO_ENGINEER_NAME",
  "KUNKODO_FORGE_POLL_INTERVAL",
  "KUNKODO_FORGE_LOOPBACK_ORIGINS"
]

/**
 * The environment for an agent CLI: the Agent Manager's own, so the agent has
 * the engineer's login and settings, without the marks of another agent
 * session and without what only started the Agent Manager. It is read whole,
 * so not through `Config`.
 */
export function agentEnvironment(inherited: NodeJS.ProcessEnv = process.env) {
  const env = { ...inherited }
  for (const name of [...nestedSession, ...launchSettings]) delete env[name]
  for (const name of Object.keys(env)) if (name.startsWith("KUNKODO_FORGE_")) delete env[name]
  return env
}
