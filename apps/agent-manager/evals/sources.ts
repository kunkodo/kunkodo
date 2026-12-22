/**
 * The Agent Manager's sources that decide what the agents are told about
 * Kunkodo's record, relative to the package: the recording policy, the tools,
 * and how each driver hands them on. The eval saves a digest of them with its
 * results, so that runs are compared on the same text.
 */
export const mcpSources = [
  "src/AgentMcp.ts",
  "src/KunkodoMcp.ts",
  "src/KunkodoTools.ts",
  "src/WorkflowTools.ts",
  "src/drivers/ClaudeDriver.ts",
  "src/drivers/CodexDriver.ts"
] as const
