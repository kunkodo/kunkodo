import type { AgentStatus } from "@kunkodo/protocol"
import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { readyStatus } from "../test/fixtures.ts"
import { recheckAgents, recheckUnready } from "./useAgentStatus.ts"

const missing: AgentStatus = { found: false, requiredVersion: "0.177.4", loggedIn: false }

/** A query client that has read each agent's status once, and counts what it asks after. */
const checked = async (answers: Record<"claude" | "codex", () => Promise<AgentStatus>>) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const asked: Array<string> = []
  for (const agent of ["claude", "codex"] as const)
    await queryClient
      .getQueryCache()
      .build(queryClient, {
        queryKey: ["agent", agent, "status"],
        queryFn: () => {
          asked.push(agent)
          return answers[agent]()
        }
      })
      .fetch()
      .catch(() => undefined)
  asked.length = 0
  return { queryClient, asked }
}

describe("recheckUnready", () => {
  it("asks again for an agent that could not start, and leaves a ready one", async () => {
    const { queryClient, asked } = await checked({
      claude: async () => readyStatus.claude,
      codex: async () => missing
    })
    recheckUnready(queryClient)
    expect(asked).toEqual(["codex"])
  })

  it("asks again for an agent that could not be checked", async () => {
    const { queryClient, asked } = await checked({
      claude: () => Promise.reject(new Error("No answer.")),
      codex: async () => readyStatus.codex
    })
    recheckUnready(queryClient)
    expect(asked).toEqual(["claude"])
  })
})

describe("rechecking while a check runs", () => {
  it("joins the check under way instead of starting another", async () => {
    let answers = 0
    const { queryClient, asked } = await checked({
      claude: async () => readyStatus.claude,
      // The first answer comes; the next ones take a while.
      codex: () => (answers++ === 0 ? Promise.resolve(missing) : new Promise(() => {}))
    })
    // Three focus events in a row, and Check again.
    recheckUnready(queryClient)
    recheckUnready(queryClient)
    recheckUnready(queryClient)
    void recheckAgents(queryClient)
    expect(asked.filter((agent) => agent === "codex")).toEqual(["codex"])
  })
})
