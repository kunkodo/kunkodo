import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ConnectionState } from "./ConnectionState.tsx"

const statuses = (html: string) => html.match(/role="status"/g)?.length ?? 0

describe("ConnectionState", () => {
  it("says once that the connection is down, not the session list as well", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "retrying" }}
        list="retrying"
        agentManager={{ state: "running", version: "0.1.0" }}
      />
    )
    expect(html).toContain(">Reconnecting…<")
    // In the text once (the tooltip says it again, whole).
    expect(html.replace(/title="[^"]*"/, "").match(/reconnecting/gi)).toHaveLength(1)
    expect(html).not.toContain("session list")
    expect(statuses(html)).toBe(1)
  })

  it("leaves why the Agent Manager is not running to the notice", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "unproven", step: "token" }}
        list="retrying"
        agentManager={{ state: "failed", problem: "The data directory is a link." }}
      />
    )
    expect(html).toContain(">Agent Manager not running<")
    expect(html).not.toContain("The data directory is a link.")
    expect(html).not.toContain("Cannot connect")
    expect(html).not.toContain("unproven")
    expect(html).toContain('data-tone="bad"')
  })

  it("shows the version as a detail, outside the live region", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "live" }}
        list="live"
        agentManager={{ state: "running", version: "0.1.0" }}
      />
    )
    expect(html).toMatch(
      /role="status"[^>]*>.*Connected.*<\/span><span data-testid="connection-detail"/
    )
    expect(html).toContain(
      'data-testid="connection-detail" class="min-w-0 flex-1 truncate">v0.1.0<'
    )
    expect(html).toContain('<span class="sr-only"> to the Agent Manager</span>')
  })

  it("leaves out the version outside the desktop app", () => {
    const html = renderToString(<ConnectionState connection={{ status: "live" }} list="live" />)
    expect(html).toContain('data-testid="connection">Connected<')
    expect(html).not.toContain("connection-detail")
  })

  it("does not show a green dot beside a session list that stopped updating", () => {
    const html = renderToString(<ConnectionState connection={{ status: "live" }} list="failed" />)
    expect(html).toContain('data-tone="bad"')
    expect(html).toContain(">Session list not updating<")
    expect(html).toContain('title="Session list not updating: it could not be read"')
  })

  it("says only that the Agent Manager is stopped, once the engineer stopped it", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "unproven", step: "token" }}
        list="retrying"
        agentManager={{ state: "stopped" }}
      />
    )
    expect(html).toContain('data-testid="connection">Agent Manager stopped<')
    expect(html).toContain('data-tone="off"')
    expect(html).not.toContain("bg-destructive")
  })
})
