import type { EntryRow } from "@kunkodo/client"
import { isWebAddress, type Link } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { Link as RouterLink } from "@tanstack/react-router"
import { cn } from "cn"
import {
  CircleDot,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  Layers,
  LinkIcon,
  type LucideIcon,
  ScrollText
} from "lucide-react"
import { useState } from "react"
import { useCoordinator, useWorkstreams } from "../../hooks/useWorkstreams.ts"
import { entryName, type LinkText, linkKindLabel, linkText } from "../../lib/links.ts"
import { MarkdownLink } from "../session/MarkdownLink.tsx"

// A Map, so that a later version's kind named as an object's own property
// is, such as `constructor`, finds no icon and gets the plain link's.
const icons = new Map<string, LucideIcon>([
  ["url", Globe],
  ["path", FileText],
  ["workstream", Layers],
  ["entry", ScrollText],
  ["pull-request", GitPullRequest],
  ["issue", CircleDot],
  ["commit", GitCommitHorizontal]
])

const linkClass = "text-left underline underline-offset-2 hover:text-foreground"

function Detail({ detail }: { readonly detail: string | undefined }) {
  return detail === undefined ? null : (
    <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{detail}</span>
  )
}

function Shown({ text, detail, code }: LinkText) {
  return (
    <>
      <span className={cn("min-w-0 wrap-anywhere", code && "font-mono text-xs")}>{text}</span>
      <Detail detail={detail} />
    </>
  )
}

/** A web address, opened after the engineer confirms it, as in the chat (client 0016). */
function WebLink({ target, shown }: { readonly target: string; readonly shown: LinkText }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={cn(linkClass, "min-w-0 wrap-anywhere", shown.code && "font-mono text-xs")}
        onClick={() => setOpen(true)}
      >
        {shown.text}
      </button>
      <Detail detail={shown.detail} />
      <MarkdownLink
        url={target}
        isOpen={open}
        onClose={() => setOpen(false)}
        onConfirm={() => setOpen(false)}
      />
    </>
  )
}

/** A workstream, by its title once the page has it, to its page. */
function WorkstreamLink({ link }: { readonly link: Link }) {
  const { workstreams } = useWorkstreams()
  const found = workstreams.find((workstream) => workstream.id === link.target)
  const shown = linkText(link, found?.title)
  if (found === undefined) return <Shown {...shown} />
  return (
    <>
      <RouterLink
        to="/workstreams/$workstreamId"
        params={{ workstreamId: found.id }}
        className={linkClass}
      >
        {shown.text}
      </RouterLink>
      <Detail detail={shown.detail} />
    </>
  )
}

/** An entry, by what it says once the page has it, to its place in its workstream's log. */
function EntryLink({ link }: { readonly link: Link }) {
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator?.entries)
  const found = ((data as ReadonlyArray<EntryRow> | undefined) ?? []).find(
    (entry) => entry.id === link.target
  )
  const shown = linkText(link, found === undefined ? undefined : entryName(found))
  if (found === undefined) return <Shown {...shown} />
  return (
    <>
      <RouterLink
        to="/workstreams/$workstreamId"
        params={{ workstreamId: found.workstreamId }}
        hash={`entry-${found.id}`}
        className={linkClass}
      >
        {shown.text}
      </RouterLink>
      <Detail detail={shown.detail} />
    </>
  )
}

function LinkItem({ link }: { readonly link: Link }) {
  switch (link.kind) {
    case "workstream":
      return <WorkstreamLink link={link} />
    case "entry":
      return <EntryLink link={link} />
    default: {
      const shown = linkText(link)
      return isWebAddress(link.target) ? (
        <WebLink target={link.target} shown={shown} />
      ) : (
        <Shown {...shown} />
      )
    }
  }
}

/**
 * Links to what something concerns, each with its kind's icon: a web
 * address, or a pull request, issue or commit at a forge (named
 * `owner/repo#12` or by a short sha), opens after the engineer confirms it,
 * as in the chat; a workstream or an entry goes to its page; a path in a
 * repository is shown as it is. Plain data: nothing is fetched (decisions
 * 0001, 0026).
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
      {links.map((link, index) => {
        const Icon = icons.get(link.kind) ?? LinkIcon
        return (
          <li key={index} className="flex min-w-0 items-baseline gap-x-2">
            <Icon aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="sr-only">{linkKindLabel(link.kind)}: </span>
              <LinkItem link={link} />
            </span>
          </li>
        )
      })}
    </ul>
  )
}
