import type { AgentEvent, EntryId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import type { ReactNode } from "react"
import { cn } from "cn"
import {
  CircleCheck,
  GitCommitHorizontal,
  GitMerge,
  History,
  type LucideIcon,
  MessageSquare,
  MessageSquareWarning,
  Replace
} from "lucide-react"
import type { ForgeItemLookup } from "../../hooks/useForge.ts"
import {
  type ForgeEvent,
  forgeChange,
  forgeEventTitle,
  isForgeEvent,
  trustText,
  trustWarns
} from "../../lib/forge.ts"
import { AuthorName } from "../team/AuthorName.tsx"
import { ForgeAuthorLine, ForgeItemBadges, ForgeItemLink } from "../workstream/ForgeItem.tsx"
import { WebLink } from "../workstream/WebLink.tsx"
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

const forgeIcons: Record<string, LucideIcon> = {
  forge_state_changed: GitMerge,
  forge_comment_added: MessageSquare,
  forge_commits_pushed: GitCommitHorizontal,
  forge_checks_changed: CircleCheck
}

/**
 * A change at a forge to an item the session follows (events-integrations
 * 0008): the item, by its title once the Coordinator read it, else by its
 * address, opened after the engineer confirms; what changed; and who did it,
 * with how far the forge vouches for them (0005). An unvouched author, or a
 * level this version does not know, marks the whole card.
 */
function ForgeEventCard({
  event,
  heading,
  forgeItem
}: {
  readonly event: ForgeEvent
  readonly heading: (text: string) => ReactNode
  readonly forgeItem: ForgeItemLookup | undefined
}) {
  const title = forgeEventTitle(event)
  const metadata = forgeItem?.(event.item.url)
  const warns = trustWarns(trustText(event.author.trust).tone)
  const forge = event.author.provider === "jira" ? "Jira" : "the forge"
  const Icon = forgeIcons[event.type] ?? MessageSquare
  return (
    <article
      aria-label={title}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-l-4 px-3 py-2",
        warns ? "border-l-amber-600 bg-amber-500/5" : "border-l-sky-500/60"
      )}
    >
      {heading(title)}
      <p className="flex flex-wrap items-baseline gap-x-1.5 text-sm">
        <Icon aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <ForgeItemLink item={event.item} title={metadata?.title} />
        <span>{forgeChange(event)}</span>
        <ForgeItemBadges metadata={metadata} />
      </p>
      <ForgeAuthorLine author={event.author} />
      {event.type === "forge_comment_added" ? (
        <div className="flex flex-col gap-0.5">
          <p className="text-xs font-medium text-muted-foreground">
            {warns ? `Their comment, from someone ${forge} does not vouch for` : "Their comment"}
            {event.commentUrl === undefined ? null : (
              <>
                {" · "}
                <WebLink
                  target={event.commentUrl}
                  shown={{ text: "Open the comment", code: false }}
                />
              </>
            )}
          </p>
          {event.body.trim() === "" ? (
            <p className="text-xs text-muted-foreground">The comment is empty.</p>
          ) : (
            <Markdown text={event.body} />
          )}
        </div>
      ) : null}
    </article>
  )
}

/**
 * A checker found that a later turn upended an approved decision, which is
 * now stale (evidence-pointers-jira 0003): which checker, which turn of which
 * session, the decision, and the checker's reason. Not the engineer's word:
 * the engineer reviews the decision in the inbox.
 */
function StaleEventCard({
  event,
  heading,
  decisionName,
  sessionId
}: {
  readonly event: Extract<AgentEvent, { type: "decision_stale" }>
  readonly heading: (text: string) => ReactNode
  readonly decisionName: ((id: EntryId) => string | undefined) | undefined
  readonly sessionId: string | undefined
}) {
  const own = event.turn.id === sessionId
  return (
    <article
      aria-label="Decision stale"
      className="flex flex-col gap-1.5 rounded-lg border border-l-4 border-l-amber-500/60 px-3 py-2"
    >
      {heading("Decision stale")}
      <p className="flex flex-wrap items-baseline gap-x-1 text-sm">
        <History aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <span>
          {event.author.name}, checking turn {event.turn.turn} of{" "}
          {own ? (
            "this session"
          ) : (
            <Link
              to="/sessions/$sessionId"
              params={{ sessionId: event.turn.id }}
              className={linkClass}
            >
              another session
            </Link>
          )}
          , found that it upended{" "}
          <DecisionLink
            workstreamId={event.workstreamId}
            decisionId={event.decisionId}
            name={decisionName?.(event.decisionId)}
          />
          , which was approved.
        </span>
      </p>
      <div className="flex flex-col gap-0.5">
        <p className="text-xs font-medium text-muted-foreground">The checker's reason</p>
        <Markdown text={event.reason} />
      </div>
    </article>
  )
}

/**
 * An event the agent was handed (decision-review 0006, 0014), shown as what
 * happened rather than as the engineer's message: who disputed or superseded
 * which decision, a link to it in its workstream's log, and the reason or the
 * new choice; a checker's finding that a turn upended an approved decision;
 * or what changed at a forge or a Jira site, and who changed it, with their
 * trust. An event of a kind this version does not know says so.
 */
export function EventCard({
  event,
  label,
  decisionName,
  forgeItem,
  sessionId
}: {
  readonly event: AgentEvent
  /** Where the prompt stands, such as waiting for its turn. */
  readonly label?: string | undefined
  /** A decision's name, where the page knows it. */
  readonly decisionName?: ((id: EntryId) => string | undefined) | undefined
  /** What the Coordinator last read of a forge item, where the page has it. */
  readonly forgeItem?: ForgeItemLookup | undefined
  /** The session whose chat shows it, to say a turn of its own as this session's. */
  readonly sessionId?: string | undefined
}) {
  const heading = (text: string) => (
    <p className="text-xs font-medium text-muted-foreground">
      Event{label === undefined ? "" : ` · ${label}`} · {text}
    </p>
  )
  if (isForgeEvent(event))
    return <ForgeEventCard event={event} heading={heading} forgeItem={forgeItem} />
  if (event.type === "decision_stale")
    return (
      <StaleEventCard
        event={event}
        heading={heading}
        decisionName={decisionName}
        sessionId={sessionId}
      />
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
        <span className="font-medium">
          <AuthorName author={event.author} />
        </span>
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
