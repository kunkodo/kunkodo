import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { App } from "../src/index.ts"

describe("App", () => {
  it("renders the host configuration", () => {
    const html = renderToString(
      <App config={{ agentManagerUrl: "ws://localhost:7420/rpc", coordinatorUrl: null }} />
    )
    expect(html).toContain("Kunkodo")
    expect(html).toContain("ws://localhost:7420/rpc")
    expect(html).toContain("not configured")
    expect(html).toContain("browser")
  })
})
