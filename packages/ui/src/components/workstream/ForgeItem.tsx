import type { ForgeItemMetadata, ForgeItemRef, NamedMember } from "@kunkodo/protocol"
import { cn } from "cn"
import { ShieldAlert, ShieldCheck, UserRound } from "lucide-react"
import {
  checksLabel,
  itemAddressName,
  itemStateLabel,
  statusNameLabel,
  trustText,
  trustWarns
} from "../../lib/forge.ts"
import { AuthorName } from "../team/AuthorName.tsx"
import { Badge } from "./DecisionParts.tsx"
import { WebLink } from "./WebLink.tsx"

const stateStyle = (state: string) =>
  state === "open"
    ? "border-emerald-600/40 text-emerald-800 dark:text-emerald-400"
    : state === "merged"
      ? "border-violet-600/40 text-violet-800 dark:text-violet-300"
      : "border-border text-muted-foreground"

const checksStyle = (checks: string) =>
  checks === "success"
    ? "border-emerald-600/40 text-emerald-800 dark:text-emerald-400"
    : checks === "pending"
      ? "border-border text-muted-foreground"
      : "border-destructive/50 text-destructive"

/**
 * What the Coordinator last read of a forge item, as badges: a Jira issue's
 * status by its own name (evidence-pointers-jira 0013), its state (open,
 * closed or merged) and its checks, each only when the forge said.
 */
export function ForgeItemBadges({
  metadata
}: {
  readonly metadata: Pick<ForgeItemMetadata, "state" | "status" | "checks"> | undefined
}) {
  if (
    metadata === undefined ||
    (metadata.state === undefined && metadata.status === undefined && metadata.checks === undefined)
  )
    return null
  return (
    <span className="inline-flex flex-wrap items-center gap-1 self-center">
      {metadata.status === undefined ? null : (
        <Badge className="border-border text-foreground">{statusNameLabel(metadata.status)}</Badge>
      )}
      {metadata.state === undefined ? null : (
        <Badge className={stateStyle(metadata.state)}>{itemStateLabel(metadata.state)}</Badge>
      )}
      {metadata.checks === undefined ? null : (
        <Badge className={checksStyle(metadata.checks)}>{checksLabel(metadata.checks)}</Badge>
      )}
    </span>
  )
}

/**
 * A forge item by its title, once the Coordinator read it, else by its
 * repository and number or short sha; opened after the engineer confirms,
 * as every web address is. With the title, the item's name follows it.
 */
export function ForgeItemLink({
  item,
  title
}: {
  readonly item: ForgeItemRef
  readonly title?: string | undefined
}) {
  const name = itemAddressName(item)
  const known = title !== undefined && title.trim() !== ""
  return (
    <WebLink
      target={item.url}
      shown={known ? { text: title, detail: name, code: false } : { text: name, code: true }}
    />
  )
}

const trustStyle = {
  engineer: "border-sky-600/40 text-sky-800 dark:text-sky-300",
  vouched: "border-emerald-600/40 text-emerald-800 dark:text-emerald-400",
  unvouched: "border-amber-600/60 bg-amber-500/10 text-amber-900 dark:text-amber-300",
  unknown: "border-amber-600/60 bg-amber-500/10 text-amber-900 dark:text-amber-300"
}

/**
 * Who acted at the forge and how far it vouches for them (0005): their
 * login, or that the forge names no one, and a badge for the level, or the
 * member's name where the account is known to be one's (team-coordinator 0007):
 * it can be a teammate's. An unvouched author, or a level this version does not know, is marked.
 */
export function ForgeAuthorLine({
  author
}: {
  readonly author: {
    readonly provider?: string
    readonly login: string | null
    readonly trust: string
    readonly member?: NamedMember
  }
}) {
  const { label, tone } = trustText(author.trust)
  const warns = trustWarns(tone)
  const Icon = warns ? ShieldAlert : tone === "engineer" ? UserRound : ShieldCheck
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
      <span className="text-muted-foreground">By</span>
      {author.login === null ? (
        <span className="italic">
          {author.provider === "jira"
            ? "someone Jira doesn't name"
            : "someone the forge doesn't name"}
        </span>
      ) : (
        <span className="font-medium">{author.login}</span>
      )}
      <Badge className={cn("inline-flex items-center gap-1", trustStyle[tone])}>
        <Icon aria-hidden className="size-3" />
        {author.member === undefined ? (
          label
        ) : (
          <span>
            <AuthorName
              author={{ type: "person", name: author.member.name, memberId: author.member.id }}
            />
          </span>
        )}
      </Badge>
    </p>
  )
}
