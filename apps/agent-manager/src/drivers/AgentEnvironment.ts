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

/**
 * The environment for an agent CLI: the Agent Manager's own, so the agent has
 * the engineer's login and settings, without the marks of another agent
 * session. It is read whole, so not through `Config`.
 */
export function agentEnvironment(inherited: NodeJS.ProcessEnv = process.env) {
  const env = { ...inherited }
  for (const name of nestedSession) delete env[name]
  return env
}
