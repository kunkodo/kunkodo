import type { Connection } from "@kunkodo/client"
import { expect, fn, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { connectionProblem } from "../../lib/connection.ts"
import { ConnectionNotice } from "./ConnectionNotice.tsx"

const stopped = connectionProblem({ status: "unproven", step: "token" }, { state: "stopped" })
const failed = connectionProblem(
  { status: "retrying" },
  {
    state: "failed",
    problem: "Something else listens at 127.0.0.1:7420. Stop it, or set another port."
  }
)
const dropped = connectionProblem({ status: "retrying" }, { state: "running", version: "0.1.0" })

const meta = preview.meta({
  component: ConnectionNotice,
  args: { problem: connectionProblem({ status: "connecting" }, { state: "starting" }) }
})

export const Starting = meta.story({
  args: { onStart: fn(async () => {}), onRetry: fn(async () => ({ status: "live" }) as const) },
  async play({ canvas }) {
    // On its way: nothing to do yet.
    await expect(canvas.queryByRole("button")).toBeNull()
  }
})

let started: PromiseWithResolvers<void> | undefined
const start = fn(() => {
  started = Promise.withResolvers()
  return started.promise
})

export const Stopped = meta.story({
  args: { problem: stopped, onStart: start },
  async play({ canvas, userEvent }) {
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Start Agent Manager in the app's menu"
    )
    const button = canvas.getByRole("button", { name: "Start Agent Manager" })
    await userEvent.click(button)
    await expect(start).toHaveBeenCalledOnce()
    // Pending, and the keyboard stays on it.
    await expect(button).toHaveTextContent("Starting…")
    await expect(button).toHaveAttribute("aria-disabled", "true")
    await expect(button).toHaveFocus()
    await userEvent.click(button)
    await expect(start).toHaveBeenCalledOnce()
    started?.resolve()
    await waitFor(() => expect(button).toHaveTextContent("Start Agent Manager"))
    await expect(button).toHaveFocus()
  }
})

export const StartFailed = meta.story({
  args: {
    problem: failed,
    onStart: fn(async () => {
      throw new Error("No answer from the main process.")
    })
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Start Agent Manager" }))
    await expect(
      await canvas.findByText(/The Agent Manager could not be started/)
    ).toBeInTheDocument()
  }
})

export const NoStartOutsideTheDesktopApp = meta.story({
  // Storybook, or a host such as the phone app, that cannot start one.
  args: { problem: stopped },
  async play({ canvas }) {
    await expect(canvas.getByRole("status")).toHaveTextContent("The Agent Manager is stopped.")
    await expect(canvas.queryByRole("button")).toBeNull()
  }
})

let attempt: PromiseWithResolvers<Connection> | undefined
const retry = fn(() => {
  attempt = Promise.withResolvers()
  return attempt.promise
})

export const NotAnswering = meta.story({
  args: { problem: dropped, onRetry: retry, onStart: fn(async () => {}) },
  async play({ canvas, userEvent }) {
    // The Agent Manager runs: the connection is what to try again.
    await expect(canvas.queryByRole("button", { name: "Start Agent Manager" })).toBeNull()
    const button = canvas.getByRole("button", { name: "Retry now" })
    await userEvent.click(button)
    await expect(button).toHaveTextContent("Retrying…")
    await expect(button).toHaveFocus()
    attempt?.resolve({ status: "retrying" })
    // How it went, in the notice.
    await expect(
      await canvas.findByText("Tried again: still no connection. Kunkodo keeps trying.")
    ).toBeInTheDocument()
    await expect(button).toHaveTextContent("Retry now")
    await expect(button).toHaveFocus()
  }
})

export const Failed = meta.story({ args: { problem: failed } })

export const Connected = meta.story({
  args: { problem: undefined, onRetry: retry },
  async play({ canvas }) {
    await expect(canvas.queryByRole("status")).toBeNull()
  }
})
