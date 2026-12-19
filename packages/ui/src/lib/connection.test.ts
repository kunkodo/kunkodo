import { describe, expect, it } from "vitest"
import {
  type ConnectionLine,
  connectionLine,
  connectionProblem,
  coordinatorProblem
} from "./connection.ts"

describe("connectionProblem", () => {
  it("says nothing while connected", () => {
    expect(connectionProblem({ status: "live" }, { state: "running", version: "0.1.0" })).toBe(
      undefined
    )
  })

  it("says what to do when the engineer stopped the Agent Manager", () => {
    const problem = connectionProblem({ status: "unproven", step: "token" }, { state: "stopped" })
    expect(problem?.title).toBe("The Agent Manager is stopped.")
    expect(problem?.detail).toContain("Start Agent Manager in the app's menu")
    expect(problem?.action).toBe("start")
  })

  it("passes on why the main process has none, before the connection's own state", () => {
    expect(
      connectionProblem({ status: "retrying" }, { state: "failed", problem: "Port 7420 is taken." })
    ).toEqual({
      title: "The Agent Manager is not running.",
      detail: "Port 7420 is taken.",
      bad: true,
      action: "start"
    })
  })

  it("offers to try again on a dropped connection, and nothing while one is on its way", () => {
    expect(connectionProblem({ status: "retrying" }, undefined)?.action).toBe("retry")
    expect(
      connectionProblem(
        { status: "unproven", step: "listener" },
        { state: "running", version: "1" }
      )?.action
    ).toBe("retry")
    expect(connectionProblem({ status: "connecting" }, undefined)?.action).toBeUndefined()
    expect(connectionProblem({ status: "retrying" }, { state: "starting" })?.action).toBeUndefined()
  })

  it("says in plain words what a connection that is not live means", () => {
    expect(connectionProblem({ status: "connecting" }, undefined)?.title).toBe(
      "Connecting to the Agent Manager…"
    )
    expect(connectionProblem({ status: "retrying" }, undefined)?.title).toBe(
      "The Agent Manager does not answer."
    )
    expect(
      connectionProblem({ status: "unproven", step: "listener" }, undefined)?.detail
    ).not.toMatch(/listener|unproven/)
  })
})

describe("connectionLine", () => {
  const running = { state: "running", version: "0.1.0" } as const
  const failed = { state: "failed", problem: "Port 7420 is taken." } as const
  const cases: ReadonlyArray<
    readonly [
      name: string,
      args: Parameters<typeof connectionLine>,
      expected: Pick<ConnectionLine, "tone" | "text"> & { readonly detail?: string }
    ]
  > = [
    [
      "connected",
      [{ status: "live" }, "live", running],
      { tone: "good", text: "Connected", detail: "v0.1.0" }
    ],
    [
      "connected in a browser",
      [{ status: "live" }, "live", undefined],
      { tone: "good", text: "Connected" }
    ],
    [
      "connected, the list loading",
      [{ status: "live" }, "connecting", running],
      { tone: "good", text: "Connected", detail: "loading sessions…" }
    ],
    [
      "connected, the list reconnecting",
      [{ status: "live" }, "retrying", running],
      { tone: "retrying", text: "Connected", detail: "session list reconnecting…" }
    ],
    [
      "the list failed",
      [{ status: "live" }, "failed", running],
      { tone: "bad", text: "Session list not updating" }
    ],
    [
      "the list missing",
      [{ status: "live" }, "missing", running],
      { tone: "bad", text: "Session list not updating" }
    ],
    [
      "the list stopped",
      [{ status: "live" }, "stopped", undefined],
      { tone: "bad", text: "Session list not updating" }
    ],
    [
      "stopped",
      [{ status: "unproven", step: "token" }, "retrying", { state: "stopped" }],
      { tone: "off", text: "Agent Manager stopped" }
    ],
    [
      "failed",
      [{ status: "retrying" }, "retrying", failed],
      { tone: "bad", text: "Agent Manager failed" }
    ],
    [
      "failed, and nothing proves the token",
      [{ status: "unproven", step: "listener" }, "retrying", failed],
      { tone: "bad", text: "Agent Manager failed" }
    ],
    [
      "checking",
      [{ status: "connecting" }, "connecting", { state: "checking" }],
      { tone: "busy", text: "Starting…" }
    ],
    [
      "starting",
      [{ status: "retrying" }, "retrying", { state: "starting" }],
      { tone: "busy", text: "Starting…" }
    ],
    [
      "restarting",
      [{ status: "connecting" }, "connecting", { state: "restarting", from: "0.0.9" }],
      { tone: "busy", text: "Updating…" }
    ],
    [
      "stopping",
      [{ status: "retrying" }, "retrying", { state: "stopping" }],
      { tone: "busy", text: "Stopping…" }
    ],
    [
      "connecting",
      [{ status: "connecting" }, "connecting", running],
      { tone: "busy", text: "Connecting…" }
    ],
    [
      "connecting in a browser",
      [{ status: "connecting" }, "connecting", undefined],
      { tone: "busy", text: "Connecting…" }
    ],
    [
      "reconnecting",
      [{ status: "retrying" }, "retrying", running],
      { tone: "retrying", text: "Reconnecting…" }
    ],
    [
      "reconnecting in a browser",
      [{ status: "retrying" }, "retrying", undefined],
      { tone: "retrying", text: "Reconnecting…" }
    ],
    [
      "cannot connect",
      [{ status: "unproven", step: "token" }, "retrying", running],
      { tone: "bad", text: "Cannot connect" }
    ],
    [
      "cannot connect in a browser",
      [{ status: "unproven", step: "challenge" }, "retrying", undefined],
      { tone: "bad", text: "Cannot connect" }
    ]
  ]

  it.each(cases)("%s", (_name, args, { tone, text, detail }) => {
    const line = connectionLine(...args)
    expect({ tone: line.tone, text: line.text, detail: line.detail }).toEqual({
      tone,
      text,
      detail
    })
    // One short phrase: never the main process's own explanation.
    expect(line.text).not.toContain("Port 7420")
    expect(line.title).not.toContain("Port 7420")
  })

  // While connected there is no notice, whatever the list (a dead list has
  // none yet). Otherwise the line is calm exactly when the notice is.
  it("agrees with the notice", () => {
    const pairs = cases.map(([name, [connection, list, agentManager]]) => {
      const problem = connectionProblem(connection, agentManager)
      const { tone } = connectionLine(connection, list, agentManager)
      const expected = connection.status === "live" ? "none" : tone === "busy" ? "calm" : "bad"
      return {
        name,
        notice: problem === undefined ? "none" : problem.bad ? "bad" : "calm",
        expected,
        tone
      }
    })
    for (const { name, notice, expected, tone } of pairs) {
      expect({ name, notice }).toEqual({ name, notice: expected })
      expect({ name, good: tone === "good" }).toEqual({
        name,
        good: notice === "none" && tone === "good"
      })
    }
  })

  it("names the Agent Manager for a screen reader where the phrase does not", () => {
    expect(connectionLine({ status: "retrying" }, "retrying", undefined).context).toBe(
      " to the Agent Manager"
    )
    expect(connectionLine({ status: "live" }, "failed", undefined).context).toBeUndefined()
  })

  it("keeps the whole phrase, and why, in its title", () => {
    expect(
      connectionLine({ status: "live" }, "live", { state: "running", version: "0.1.0" }).title
    ).toBe("Connected to the Agent Manager: version 0.1.0")
    expect(connectionLine({ status: "live" }, "missing", undefined).title).toBe(
      "Session list not updating: it is unavailable"
    )
    expect(connectionLine({ status: "connecting" }, "connecting", undefined).title).toBe(
      "Connecting to the Agent Manager…"
    )
  })

  it("names the Agent Manager after a short verb, for a screen reader and in its title", () => {
    const starting = connectionLine({ status: "connecting" }, "connecting", { state: "starting" })
    expect(starting.context).toBe(" the Agent Manager")
    expect(starting.title).toBe("Starting the Agent Manager…")
    expect(connectionLine({ status: "retrying" }, "retrying", { state: "stopping" }).title).toBe(
      "Stopping the Agent Manager…"
    )
    expect(
      connectionLine({ status: "connecting" }, "connecting", { state: "restarting", from: "0.0.9" })
        .title
    ).toBe("Updating the Agent Manager: version 0.0.9 is being replaced by this app's own")
  })
})

describe("coordinatorProblem", () => {
  const running = { state: "running", version: "0.1.0" } as const

  it("says nothing while connected, or while first connecting", () => {
    expect(coordinatorProblem({ status: "live" }, { state: "failed", problem: "Gone." })).toBe(
      undefined
    )
    expect(coordinatorProblem({ status: "connecting" }, running)).toBe(undefined)
  })

  it("passes on why the main process has none, else says that it reconnects", () => {
    expect(
      coordinatorProblem(
        { status: "retrying" },
        { state: "failed", problem: "Port 7430 is taken." }
      )
    ).toBe("Port 7430 is taken.")
    expect(coordinatorProblem({ status: "retrying" }, running)).toBe(
      "The app is trying to reconnect."
    )
    expect(coordinatorProblem({ status: "retrying" }, { state: "starting" })).toBe(undefined)
  })
})
