import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ConnectionState } from "./ConnectionState.tsx"

describe("ConnectionState", () => {
  it("shows the connection, the list and the main process's status", () => {
    const html = renderToString(
      <ConnectionState
        connection={{ status: "unproven", step: "token" }}
        list="retrying"
        sessions={2}
        agentManager={{ state: "failed", problem: "The data directory is a link." }}
      />
    )
    expect(html).toContain("unproven (token)")
    expect(html).toContain("retrying")
    expect(html).toContain(">2<")
    expect(html).toContain("The data directory is a link.")
  })

  it("leaves out the Agent Manager row outside the desktop app", () => {
    const html = renderToString(
      <ConnectionState connection={{ status: "live" }} list="live" sessions={0} />
    )
    expect(html).not.toContain("agent-manager")
    expect(html).toContain("live")
  })
})
