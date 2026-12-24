import { expect, fn, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { connectionProblem } from "../../lib/connection.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { CoordinatorNotice } from "./CoordinatorNotice.tsx"

const running = { state: "running", version: "0.3.0" } as const

// What the desktop's main process says when it cannot start the Coordinator
// (`Supervisor.ts`), for each reason the engineer can meet.
const portTaken =
  "Something at 127.0.0.1:7430 did not prove the client token of workstream-coordinator: another program, or a Workstream Coordinator of another data directory. Stop it, or set KUNKODO_COORDINATOR_PORT."
const tokenMissing =
  "Something answers at 127.0.0.1:7430, but the client token at /Users/engineer/Library/Application Support/Kunkodo/workstream-coordinator/client-token is missing, so this app cannot connect to it or stop it. If it is a Workstream Coordinator, stop it: the next start makes a new token."
const wrongVersion =
  "A Workstream Coordinator of version 0.2.0 answers at 127.0.0.1:7430 in place of this app's, version 0.3.0. Stop it, and open the app again."

const meta = preview.meta({
  component: CoordinatorNotice,
  parameters: { layout: "fullscreen" },
  args: {
    problem: undefined,
    onStart: fn(async () => {}),
    onRetry: fn(async () => ({ status: "retrying" }) as const)
  }
})

const region = (canvas: { getByRole: (role: string, options: { name: string }) => HTMLElement }) =>
  canvas.getByRole("status", { name: "Workstream Coordinator" })

/** Connected: an empty status region, nothing to see. */
export const Connected = meta.story({
  async play({ canvas }) {
    await expect(region(canvas)).toBeEmptyDOMElement()
  }
})

/** The page connecting, as when the app opens: nothing wrong yet, nothing to do. */
export const Connecting = meta.story({
  args: { problem: connectionProblem({ status: "connecting" }, running, "coordinator") },
  async play({ canvas }) {
    await expect(region(canvas)).toHaveTextContent("Connecting to the Workstream Coordinator…")
  }
})

Connecting.test("offers nothing to do while it connects", noSnapshot, async ({ canvas }) => {
  await expect(canvas.queryByRole("button")).toBeNull()
})

/** The main process starting it: on its way. */
export const Starting = meta.story({
  args: {
    problem: connectionProblem({ status: "connecting" }, { state: "starting" }, "coordinator")
  }
})

/** The connection dropped: sessions still work, the app reconnects, and Retry tries now. */
export const Retrying = meta.story({
  args: { problem: connectionProblem({ status: "retrying" }, running, "coordinator") },
  async play({ canvas }) {
    await expect(region(canvas)).toHaveTextContent("The Workstream Coordinator does not answer.")
  }
})

Retrying.test(
  "retries now, and says when it is still not connected",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry now" }))
    await expect(args.onRetry).toHaveBeenCalledOnce()
    await waitFor(() =>
      expect(canvas.getByText(/Tried again: still no connection/)).toBeInTheDocument()
    )
    await expect(canvas.getByText(/Sessions still work/)).toBeVisible()
  }
)

/** It could not be started: something else on its port. Start tries again. */
export const FailedToStart = meta.story({
  args: {
    problem: connectionProblem(
      { status: "retrying" },
      { state: "failed", problem: portTaken },
      "coordinator"
    )
  },
  async play({ canvas }) {
    await expect(region(canvas)).toHaveTextContent("The Workstream Coordinator is not running.")
  }
})

FailedToStart.test(
  "starts it again from the notice",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Start Coordinator" }))
    await expect(args.onStart).toHaveBeenCalledOnce()
  }
)

FailedToStart.test(
  "offers no Start where the host cannot start it",
  { ...noSnapshot, args: { onStart: undefined } },
  async ({ canvas }) => {
    await expect(canvas.queryByRole("button", { name: "Start Coordinator" })).toBeNull()
  }
)

/** Its token missing while something answers on its port: what to do about it. */
export const TokenMissing = meta.story({
  args: {
    problem: connectionProblem(
      { status: "retrying" },
      { state: "failed", problem: tokenMissing },
      "coordinator"
    )
  }
})

/** An older Coordinator in its place, which this app could not replace. */
export const WrongVersion = meta.story({
  args: {
    problem: connectionProblem(
      { status: "retrying" },
      { state: "failed", problem: wrongVersion },
      "coordinator"
    )
  }
})

/** Being replaced by this app's own version. */
export const Replacing = meta.story({
  args: {
    problem: connectionProblem(
      { status: "connecting" },
      { state: "restarting", from: "0.2.0" },
      "coordinator"
    )
  }
})

/** The page could not get its key from the host: it keeps trying. */
export const KeyUnavailable = meta.story({
  args: {
    problem: connectionProblem({ status: "unproven", step: "token" }, running, "coordinator")
  }
})

/** Something at its address that could not prove it is the Coordinator. */
export const NotProven = meta.story({
  args: {
    problem: connectionProblem({ status: "unproven", step: "listener" }, undefined, "coordinator")
  }
})

const team = "https://coordinator.team.example"
// What the main process says of this machine's own Coordinator, which a team's replaces.
const parked = { state: "checking" } as const

/** Connecting to a team's Coordinator, by its address. */
export const TeamConnecting = meta.story({
  args: { problem: connectionProblem({ status: "connecting" }, parked, "coordinator", team) }
})

/** A team's Coordinator that does not answer: named by its address, with Retry and never Start. */
export const TeamRetrying = meta.story({
  args: { problem: connectionProblem({ status: "retrying" }, parked, "coordinator", team) }
})

TeamRetrying.test("offers no Start", noSnapshot, async ({ canvas }) => {
  await expect(canvas.getByRole("button", { name: "Retry now" })).toBeEnabled()
  await expect(canvas.queryByRole("button", { name: "Start Coordinator" })).toBeNull()
})

/** The team revoked this machine: why, and the ways on, with nothing to try again. */
export const Revoked = meta.story({
  args: { problem: connectionProblem({ status: "revoked" }, parked, "coordinator", team) },
  async play({ canvas }) {
    await expect(region(canvas)).toHaveTextContent("This machine was revoked.")
  }
})

Revoked.test("offers neither Retry nor Start", noSnapshot, async ({ canvas }) => {
  await expect(canvas.queryByRole("button")).toBeNull()
})
