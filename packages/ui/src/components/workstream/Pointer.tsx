import type { PointerBody } from "@kunkodo/protocol"
import { linkKindLabel } from "../../lib/links.ts"
import { pointerActionPhrase } from "../../lib/pointers.ts"
import { LinkList } from "./LinkList.tsx"

/**
 * What an agent did outside Kunkodo, as the Agent Manager recorded it from
 * its tool calls (evidence-pointers-jira 0004): who did what, and the item,
 * by its title, state and checks once the Coordinator read them, as any link
 * to a forge item is shown.
 */
export function PointerAction({
  body,
  author
}: {
  readonly body: PointerBody
  /** The agent that took it: the entry's author. */
  readonly author: string
}) {
  const kind = linkKindLabel(body.link.kind).toLowerCase()
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm">
        {author} {pointerActionPhrase(body.action)} the {kind}:
      </p>
      <LinkList links={[body.link]} label={`The ${kind}`} />
    </div>
  )
}
