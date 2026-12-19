import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ConnectionState } from "./ConnectionState.tsx"

describe("ConnectionState", () => {
  it("shows the connection, the list when it is not live, and the main process's status", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "unproven", step: "token" }}
        list="retrying"
        agentManager={{ state: "failed", problem: "The data directory is a link." }}
      />
    )
    expect(html).toContain("Cannot connect")
    expect(html).not.toContain("unproven")
    expect(html).toContain('data-testid="session-list"')
    expect(html).toContain("reconnecting…")
    expect(html).toContain("The data directory is a link.")
  })

  it("leaves out a live list, and the Agent Manager outside the desktop app", () => {
    const html = renderToString(<ConnectionState connection={{ status: "live" }} list="live" />)
    expect(html).not.toContain("agent-manager")
    expect(html).not.toContain("session-list")
    expect(html).toContain('data-testid="connection" class="text-foreground">Connected<')
  })

  it("says only that the Agent Manager is stopped, once the engineer stopped it", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "unproven", step: "token" }}
        list="retrying"
        agentManager={{ state: "stopped" }}
      />
    )
    expect(html).toContain('data-testid="agent-manager" class="text-foreground">stopped<')
    expect(html).not.toContain("unproven")
    expect(html).not.toContain("text-destructive")
  })
})
