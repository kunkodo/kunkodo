import { describe, expect, it } from "vitest"
import { ManagerId, WorkflowId, WorkflowRunId } from "./Ids.ts"
import {
  hasWorkflowComment,
  jiraWorkflowCommentLink,
  jiraWorkflowCommentMarker,
  workflowCommentMarker
} from "./WorkflowComment.ts"

const marker = (workflow: string) =>
  workflowCommentMarker(ManagerId.make("Laptop_2"), WorkflowId.make(workflow), {
    runId: WorkflowRunId.make("event:01a29e15-8a35-7399-a92d-bd877c493731:01"),
    stepId: "post",
    iteration: 2
  })

describe("A workflow's comment", () => {
  it("is known by its marker, whichever workflow's it is", () => {
    for (const workflow of [
      "01a29e15-8a35-7399-a92d-bd877c493731",
      "01a29e15-8a35-7399-a92d-bd877c493732"
    ]) {
      const posted = `${marker(workflow)}\n\nDone.`
      expect(hasWorkflowComment(posted)).toBe(true)
      // The same answer each time it is asked.
      expect(hasWorkflowComment(posted)).toBe(true)
      const href = jiraWorkflowCommentLink("https://team.test/browse/OPS-1", marker(workflow))
      const read = jiraWorkflowCommentMarker({
        type: "text",
        marks: [{ type: "link", attrs: { href } }]
      })
      expect(hasWorkflowComment(`${read}\n\nDone.`)).toBe(true)
    }
  })

  it("is not a person's, who can write of workflows and hide text too", () => {
    for (const body of ["Done.", "<!-- kunkodo-workflow -->", "The kunkodo-workflow:a:b marker"])
      expect(hasWorkflowComment(body)).toBe(false)
  })
})
