import { QueryClient } from "@tanstack/react-query"
import { createMemoryHistory } from "@tanstack/react-router"
import { describe, expect, it } from "vitest"
import { createAppRouter, prefetchAgentChoices } from "./router.tsx"
import { fakeClient } from "./test/fakeClient.ts"

/** A client that counts the agent calls it gets, by kind and agent. */
const counting = () => {
  const calls: Array<string> = []
  const { client } = fakeClient()
  const counted = {
    ...client,
    getAgentStatus: (input: { agent: string }, signal?: AbortSignal) => {
      calls.push(`status:${input.agent}`)
      return client.getAgentStatus(input, signal)
    },
    getAgentOptions: (input: { agent: string }, signal?: AbortSignal) => {
      calls.push(`options:${input.agent}`)
      return client.getAgentOptions(input, signal)
    },
    getAgentDefaults: (input: { agent: string }, signal?: AbortSignal) => {
      calls.push(`defaults:${input.agent}`)
      return client.getAgentDefaults(input, signal)
    }
  }
  return { client: counted, calls }
}

describe("prefetchAgentChoices", () => {
  it("asks for both agents' status, options and defaults once, and caches them", async () => {
    const { client, calls } = counting()
    const queryClient = new QueryClient()
    prefetchAgentChoices({ client, queryClient })
    prefetchAgentChoices({ client, queryClient })
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls.toSorted()).toEqual([
      "defaults:claude",
      "defaults:codex",
      "options:claude",
      "options:codex",
      "status:claude",
      "status:codex"
    ])
    expect(queryClient.getQueryData(["agent", "codex", "options"])).toBeDefined()
  })
})

describe("createAppRouter", () => {
  it("preloads no route on hover, so no agent call starts before a page needs it", () => {
    const { client } = counting()
    const router = createAppRouter(
      { client, queryClient: new QueryClient() },
      createMemoryHistory({ initialEntries: ["/"] })
    )
    expect(router.options.defaultPreload).toBe(false)
  })

  it("prefetches on entering the new-session and settings routes only", async () => {
    for (const [path, expected] of [
      ["/projects", 0],
      ["/settings", 6],
      ["/projects/01a28000-0000-7000-8000-000000000001/new", 6]
    ] as const) {
      const { client, calls } = counting()
      const router = createAppRouter(
        { client, queryClient: new QueryClient() },
        createMemoryHistory({ initialEntries: [path] })
      )
      await router.load()
      expect({ path, calls: calls.length }).toEqual({ path, calls: expected })
    }
  })
})
