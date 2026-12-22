import type { PointerRow } from "@kunkodo/client"
import { Link } from "@tanstack/react-router"
import { ExternalLink } from "lucide-react"
import { pointerActionTitle } from "../../lib/pointers.ts"
import { PointerAction } from "../workstream/Pointer.tsx"

/**
 * An outside action the session's agent took, where the chat shows the tool
 * call it was read from (evidence-pointers-jira 0004): what it did, the item
 * by its title, state and checks once the Coordinator read them, and a way to
 * its entry in the workstream's log.
 */
export function PointerCard({ pointer }: { readonly pointer: PointerRow }) {
  const title = pointerActionTitle(pointer.body.action)
  return (
    <article
      aria-label={title}
      className="flex flex-col gap-1.5 rounded-lg border border-l-4 border-l-violet-500/60 px-3 py-2"
    >
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs font-medium text-muted-foreground">
        <ExternalLink aria-hidden className="size-3.5 shrink-0" />
        <span>Recorded outside action · {title} ·</span>
        <Link
          to="/workstreams/$workstreamId"
          params={{ workstreamId: pointer.workstreamId }}
          hash={`entry-${pointer.id}`}
          className="font-normal underline underline-offset-2 hover:text-foreground"
        >
          In the workstream's log
        </Link>
      </p>
      <PointerAction body={pointer.body} author={pointer.author.name} />
    </article>
  )
}
