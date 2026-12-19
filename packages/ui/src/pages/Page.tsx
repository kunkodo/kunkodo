import { cn } from "cn"
import type { ReactNode } from "react"
import { usePageTitle } from "../hooks/usePageTitle.ts"

export interface PageProps {
  /** The heading, and the window's title. */
  readonly title: string
  /** A line under the title. */
  readonly description?: ReactNode
  readonly children?: ReactNode
  readonly className?: string
}

/** A page of the main area: a heading and its content, in a readable column. */
export function Page({ title, description, children, className }: PageProps) {
  usePageTitle(title)
  return (
    <div className={cn("mx-auto flex w-full max-w-2xl flex-col gap-5 px-6 py-5", className)}>
      <header className="flex flex-col gap-1">
        {/* Focused after each navigation (`AppShell`). */}
        <h1 tabIndex={-1} className="text-base font-semibold wrap-anywhere outline-none">
          {title}
        </h1>
        {description === undefined ? null : (
          <p className="text-sm text-muted-foreground">{description}</p>
        )}
      </header>
      {children}
    </div>
  )
}
