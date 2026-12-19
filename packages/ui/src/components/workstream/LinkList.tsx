import type { Link } from "@kunkodo/protocol"
import { useState } from "react"
import { MarkdownLink } from "../session/MarkdownLink.tsx"

const isWebLink = (target: string) => /^https?:\/\//i.test(target)

function WebLink({ target, label }: Link) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="text-left underline underline-offset-2 hover:text-foreground"
        onClick={() => setOpen(true)}
      >
        {label ?? target}
      </button>
      {/* Through the same confirmation as an agent's link (client 0016). */}
      <MarkdownLink
        url={target}
        isOpen={open}
        onClose={() => setOpen(false)}
        onConfirm={() => setOpen(false)}
      />
    </>
  )
}

/**
 * Links to what something concerns: a web address opens after the engineer
 * confirms it, as in the chat; a path in a repository is shown as it is.
 * Plain data: nothing is fetched (decision 0001).
 */
export function LinkList({
  links,
  label
}: {
  readonly links: ReadonlyArray<Link>
  readonly label: string
}) {
  if (links.length === 0) return null
  return (
    <ul aria-label={label} className="flex flex-col gap-0.5 text-sm">
      {links.map((link, index) => (
        <li key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          {isWebLink(link.target) ? (
            <WebLink {...link} />
          ) : (
            <span className={link.label === undefined ? "font-mono text-xs" : undefined}>
              {link.label ?? link.target}
            </span>
          )}
          {link.label === undefined ? null : (
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {link.target}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}
