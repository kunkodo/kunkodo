import {
  type EntryRow,
  type ForgeItemRow,
  forgeItemUrlForLink,
  type IntegrationsState
} from "@kunkodo/client"
import {
  anyJiraSite,
  type IntegrationKey,
  integrationKeyOfHost,
  isForgeLinkKind,
  isWebAddress,
  type Link
} from "@kunkodo/protocol"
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
import {
  type ForgeItemLookup,
  needsToken,
  useForgeItems,
  useIntegrations
} from "../../hooks/useForge.ts"
import { useCoordinator, useWorkstreams } from "../../hooks/useWorkstreams.ts"
import { providerName } from "../../lib/forge.ts"
import { entryName, type LinkText, linkKindLabel, linkText } from "../../lib/links.ts"
import { ForgeItemBadges } from "./ForgeItem.tsx"
import { Detail, linkClass, WebLink } from "./WebLink.tsx"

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

function Shown({ text, detail, code }: LinkText) {
  return (
    <>
      <span className={cn("min-w-0 wrap-anywhere", code && "font-mono text-xs")}>{text}</span>
      <Detail detail={detail} />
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
  const { data } = useLiveQuery(() => coordinator.entries)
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

/**
 * The integration that reads a stored link's item, by the provider recorded
 * with it: a Jira issue at an added site is Jira's whatever this page knows
 * of the sites (evidence-pointers-jira 0015).
 */
const integrationOfLink = (link: Link): IntegrationKey | undefined => {
  const url = forgeItemUrlForLink(link)
  if (url === undefined || link.forge === undefined) return undefined
  const key = integrationKeyOfHost(
    new URL(url).host,
    link.forge.provider === "jira" ? anyJiraSite : undefined
  )
  return key === undefined
    ? undefined
    : ({ ...key, provider: link.forge.provider } as IntegrationKey)
}

/**
 * A forge item: its title and state once the Coordinator read them, with its
 * checks, or a Jira issue's status; with nothing read yet, as any web link,
 * and, when its host has no token, that it needs one in Settings
 * (events-integrations 0011).
 */
function ForgeLink({
  link,
  metadata,
  integrations
}: {
  readonly link: Link
  readonly metadata: ForgeItemRow | undefined
  readonly integrations: IntegrationsState
}) {
  const shown = linkText(link)
  const title = metadata?.title?.trim() || undefined
  const name = shown.detail ?? shown.text
  const key = integrationOfLink(link)
  const tokenless = metadata === undefined && needsToken(integrations, key) === true
  return (
    <>
      <WebLink
        target={link.target}
        shown={
          link.label !== undefined || title === undefined
            ? shown
            : { text: title, detail: name, code: false }
        }
      />
      {link.label !== undefined && title !== undefined ? (
        <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">{title}</span>
      ) : null}
      <ForgeItemBadges metadata={metadata} />
      {tokenless && key !== undefined ? (
        <span className="text-xs text-muted-foreground">
          {key.provider === "github" ? providerName(key.provider) : key.host} needs a token in{" "}
          <RouterLink to="/settings" className={linkClass}>
            Settings
          </RouterLink>
          .
        </span>
      ) : null}
    </>
  )
}

function LinkItem({
  link,
  forgeItem,
  integrations
}: {
  readonly link: Link
  readonly forgeItem: ForgeItemLookup
  readonly integrations: IntegrationsState
}) {
  if (isForgeLinkKind(link.kind) && link.forge !== undefined)
    return (
      <ForgeLink
        link={link}
        metadata={forgeItem(forgeItemUrlForLink(link) ?? link.target)}
        integrations={integrations}
      />
    )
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
 * as in the chat, with its title, state and checks once the Coordinator
 * read them (events-integrations 0004); a workstream or an entry goes to its
 * page; a path in a repository is shown as it is. The page fetches nothing
 * itself (decisions 0001, 0026).
 */
export function LinkList({
  links,
  label
}: {
  readonly links: ReadonlyArray<Link>
  readonly label: string
}) {
  const forgeItem = useForgeItems()
  // The integrations are read only for an item with nothing read of it yet.
  const unread = links.some(
    (link) =>
      isForgeLinkKind(link.kind) &&
      link.forge !== undefined &&
      !forgeItem(forgeItemUrlForLink(link) ?? link.target)
  )
  const integrations = useIntegrations(unread)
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
              <LinkItem link={link} forgeItem={forgeItem} integrations={integrations} />
            </span>
          </li>
        )
      })}
    </ul>
  )
}
