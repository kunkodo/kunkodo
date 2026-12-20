import { cn } from "cn"
import { useState } from "react"
import type { LinkText } from "../../lib/links.ts"
import { MarkdownLink } from "../session/MarkdownLink.tsx"

export const linkClass = "text-left underline underline-offset-2 hover:text-foreground"

/** A link's muted second line, such as the item a label names. */
export function Detail({ detail }: { readonly detail: string | undefined }) {
  return detail === undefined ? null : (
    <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{detail}</span>
  )
}

/** A web address, opened after the engineer confirms it, as in the chat (client 0016). */
export function WebLink({ target, shown }: { readonly target: string; readonly shown: LinkText }) {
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
