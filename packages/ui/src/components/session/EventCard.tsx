import type { AgentEvent, EntryId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { MessageSquareWarning, Replace } from "lucide-react"
import { Markdown } from "./Markdown.tsx"

const linkClass = "underline underline-offset-2 hover:text-foreground"

function DecisionLink({
  workstreamId,
  decisionId,
  name
}: {
  readonly workstreamId: string
  readonly decisionId: EntryId
  readonly name: string | undefined
}) {
  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId }}
      hash={`entry-${decisionId}`}
      className={linkClass}
    >
      {name ?? "the decision"}
    </Link>
  )
}

/**
 * An event the agent was handed (decision-review 0006, 0014), shown as what
 * happened rather than as the engineer's message: who disputed or superseded
 * which decision, a link to it in its workstream's log, and the reason or the
 * new choice. An event of a kind this version does not know says so.
 */
export function EventCard({
  event,
  label,
  decisionName
}: {
  readonly event: AgentEvent
  /** Where the prompt stands, such as waiting for its turn. */
  readonly label?: string | undefined
  /** A decision's name, where the page knows it. */
  readonly decisionName?: ((id: EntryId) => string | undefined) | undefined
}) {
  const heading = (text: string) => (
    <p className="text-xs font-medium text-muted-foreground">
      Event{label === undefined ? "" : ` · ${label}`} · {text}
    </p>
  )
  if (event.type !== "decision_disputed" && event.type !== "decision_superseded")
    return (
      <div className="rounded-lg border border-dashed px-3 py-2">
        {heading("Not shown")}
        <p className="text-xs text-muted-foreground">
          An event of a kind this version of Kunkodo does not show.
        </p>
      </div>
    )
  const disputed = event.type === "decision_disputed"
  const Icon = disputed ? MessageSquareWarning : Replace
  return (
    <article
      aria-label={disputed ? "Decision disputed" : "Decision superseded"}
      className="flex flex-col gap-1.5 rounded-lg border border-l-4 border-l-amber-500/60 px-3 py-2"
    >
      {heading(disputed ? "Decision disputed" : "Decision superseded")}
      <p className="flex flex-wrap items-baseline gap-x-1 text-sm">
        <Icon aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <span className="font-medium">{event.author.name}</span>
        <span>{disputed ? "disputed" : "superseded"}</span>
        <DecisionLink
          workstreamId={event.workstreamId}
          decisionId={event.decisionId}
          name={decisionName?.(event.decisionId)}
        />
      </p>
      {disputed ? (
        event.reason.trim() === "" ? (
          <p className="text-xs text-muted-foreground">No reason given.</p>
        ) : (
          <div className="flex flex-col gap-0.5">
            <p className="text-xs font-medium text-muted-foreground">Reason</p>
            <Markdown text={event.reason} />
          </div>
        )
      ) : (
        <div className="flex flex-col gap-0.5">
          <p className="text-xs font-medium text-muted-foreground">
            New choice:{" "}
            <DecisionLink
              workstreamId={event.workstreamId}
              decisionId={event.newDecisionId}
              name="the new decision"
            />
          </p>
          <Markdown text={event.choice} />
        </div>
      )}
    </article>
  )
}
