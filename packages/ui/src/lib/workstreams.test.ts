import { WorkstreamActionFailed } from "@kunkodo/client"
import { FeedUnavailable } from "@kunkodo/client"
import { StoreError, WorkstreamNotFound } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { workstream, workstreamId } from "../test/fakeCoordinator.ts"
import { actionFailure, groupWorkstreams, stageLabel, startFailure } from "./workstreams.ts"

describe("groupWorkstreams", () => {
  it("groups by stage, active first, each changed last first, and keeps empty stages", () => {
    const groups = groupWorkstreams([
      workstream(1, { stage: "backlog", updatedAt: 1 }),
      workstream(2, { stage: "active", updatedAt: 1 }),
      workstream(3, { stage: "backlog", updatedAt: 2 })
    ])
    expect(groups.map(({ stage, workstreams }) => [stage, workstreams.map((w) => w.id)])).toEqual([
      ["active", [workstreamId(2)]],
      ["backlog", [workstreamId(3), workstreamId(1)]],
      ["done", []]
    ])
  })

  it("lists a stage from a later Coordinator last, by its own name", () => {
    const groups = groupWorkstreams([workstream(1, { stage: "paused" })])
    expect(groups.at(-1)?.stage).toBe("paused")
    expect(stageLabel("paused")).toBe("Paused")
  })
})

describe("actionFailure", () => {
  it("tells a refusal from a lost reply, and both from nothing sent", () => {
    const workstreamIdOne = workstreamId(1)
    expect(
      actionFailure(
        new WorkstreamActionFailed({
          idempotencyKey: "k",
          outcome: "rejected",
          cause: new WorkstreamNotFound({ workstreamId: workstreamIdOne })
        })
      )
    ).toEqual({
      kind: "rejected",
      message: "The Workstream Coordinator refused it: the workstream no longer exists."
    })
    expect(
      actionFailure(
        new WorkstreamActionFailed({
          idempotencyKey: "k",
          outcome: "rejected",
          cause: new StoreError({ message: "disk full" })
        })
      ).message
    ).toBe("The Workstream Coordinator could not read or write its data.")
    expect(
      actionFailure(
        new WorkstreamActionFailed({ idempotencyKey: "k", outcome: "reply-unconfirmed", cause: 1 })
      ).kind
    ).toBe("lost")
    expect(actionFailure(new FeedUnavailable()).kind).toBe("unsent")
  })
})

describe("startFailure", () => {
  it("says why only for a failure that definitely wrote nothing", () => {
    expect(startFailure({ type: "failed", reason: "listener" })).toBe(
      "The Agent Manager could not reach the Workstream Coordinator."
    )
    expect(startFailure({ type: "failed", reason: "unconfirmed" })).toBe(undefined)
    expect(startFailure(undefined)).toBe(undefined)
  })
})
