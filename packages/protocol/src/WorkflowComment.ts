import { Schema } from "effect"
import type { ManagerId, WorkflowId, WorkflowStepOrigin } from "./Ids.ts"

export const workflowMessageCut = "\n(cut)"

const markerContents = "kunkodo-workflow:[a-z0-9_-]+:[a-f0-9-]+:[a-z0-9_:.-]+:[a-z0-9_-]+:[0-9]+"
const commentMarker = new RegExp(`<!-- ${markerContents} -->`, "i")
const jiraFragment = new RegExp(`^#${markerContents}$`, "i")

/** A step's stable marker. It goes before the text so polling cannot cut it off. */
export const workflowCommentMarker = (
  managerId: ManagerId,
  workflowId: WorkflowId,
  step: WorkflowStepOrigin
) =>
  `<!-- kunkodo-workflow:${managerId}:${workflowId}:${step.runId}:${step.stepId}:${step.iteration} -->`

/**
 * Whether a workflow's run posted the comment: any workflow's, on any machine.
 * A Jira comment's marker is in its body too, as the Coordinator reads it
 * (`jiraWorkflowCommentMarker`).
 */
export const hasWorkflowComment = (body: string) => commentMarker.test(body)

const FirstJiraText = Schema.Struct({
  type: Schema.Literal("text"),
  marks: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      attrs: Schema.optionalKey(Schema.Struct({ href: Schema.optionalKey(Schema.String) }))
    })
  )
})

/** ADF has no HTML comments. A link on the first text carries the marker in its fragment. */
export const jiraWorkflowCommentLink = (issue: string, marker: string) =>
  `${issue}#${marker.slice(5, -4)}`

/** Recover a marker from the first text node, before cutting the comment to size. */
export const jiraWorkflowCommentMarker = (node: unknown) => {
  if (!Schema.is(FirstJiraText)(node)) return undefined
  for (const { type, attrs } of node.marks) {
    const href = attrs?.href
    if (type !== "link" || href === undefined || !URL.canParse(href)) continue
    const { hash } = new URL(href)
    if (jiraFragment.test(hash)) return `<!-- ${hash.slice(1)} -->`
  }
  return undefined
}
