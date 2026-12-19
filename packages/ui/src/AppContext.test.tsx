import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { AppContextProvider, useApp } from "./AppContext.tsx"
import { fakeClient, fakeHost } from "./test/fakeClient.ts"

function ClientName() {
  const { config } = useApp()
  return <>{config.agentManagerUrl}</>
}

describe("useApp", () => {
  it("gives the client and config inside the provider", () => {
    const value = { client: fakeClient().client, config: fakeHost().config }
    expect(
      renderToString(
        <AppContextProvider value={value}>
          <ClientName />
        </AppContextProvider>
      )
    ).toBe("http://127.0.0.1:7420")
  })

  it("says so when used outside the app", () => {
    expect(() => renderToString(<ClientName />)).toThrow("useApp is used outside App.")
  })
})
