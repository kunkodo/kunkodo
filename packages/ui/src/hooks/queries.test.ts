import { onlineManager } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { claudeOptions } from "../test/fixtures.ts"
import { fakeClient } from "../test/fakeClient.ts"
import { agentOptionsQuery, agentStatusQuery, makeQueryClient } from "./queries.ts"

afterEach(() => {
  onlineManager.setOnline(true)
  vi.useRealTimers()
})

/** A client that counts its calls for Claude's modes and models. */
const counting = (options = claudeOptions) => {
  const { client } = fakeClient({ options: { claude: options } })
  let calls = 0
  return {
    client: {
      ...client,
      getAgentOptions: (input: { agent: string }, signal?: AbortSignal) => {
        calls++
        return client.getAgentOptions(input, signal)
      }
    },
    calls: () => calls
  }
}

describe("makeQueryClient", () => {
  it("asks the Agent Manager while the machine is offline: it is on this machine", async () => {
    onlineManager.setOnline(false)
    const { client } = fakeClient()
    const queryClient = makeQueryClient()
    const status = queryClient.fetchQuery(agentStatusQuery(client, "claude"))
    expect(queryClient.getQueryState(["agent", "claude", "status"])?.fetchStatus).toBe("fetching")
    await expect(status).resolves.toMatchObject({ loggedIn: true })
  })
})

describe("agentOptionsQuery", () => {
  it("keeps the agent's own listing 5 minutes", async () => {
    vi.useFakeTimers()
    const { client, calls } = counting()
    const queryClient = makeQueryClient()
    await queryClient.fetchQuery(agentOptionsQuery(client, "claude"))
    vi.advanceTimersByTime(4 * 60_000)
    await queryClient.fetchQuery(agentOptionsQuery(client, "claude"))
    expect(calls()).toBe(1)
    vi.advanceTimersByTime(60_000 + 1)
    await queryClient.fetchQuery(agentOptionsQuery(client, "claude"))
    expect(calls()).toBe(2)
  })

  it("asks again soon after a fallback, as the Agent Manager keeps one only 30 seconds", async () => {
    vi.useFakeTimers()
    const { client, calls } = counting({ ...claudeOptions, modelsFrom: "fallback" })
    const queryClient = makeQueryClient()
    await queryClient.fetchQuery(agentOptionsQuery(client, "claude"))
    vi.advanceTimersByTime(30_000 + 1)
    await queryClient.fetchQuery(agentOptionsQuery(client, "claude"))
    expect(calls()).toBe(2)
  })
})
