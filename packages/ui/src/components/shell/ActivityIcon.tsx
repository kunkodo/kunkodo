import { cn } from "cn"
import { Circle, CircleAlert, CircleSlash, LoaderCircle } from "lucide-react"
import { type Activity, activityLabel } from "../../lib/sessions.ts"

export interface ActivityIconProps {
  readonly activity: Activity
  readonly className?: string
}

/**
 * A session's activity as a small icon, with its name for screen readers:
 * working spins (unless motion is reduced), needs input stands out, idle and
 * closed stay quiet.
 */
export function ActivityIcon({ activity, className }: ActivityIconProps) {
  const label = activityLabel[activity]
  const icon = cn("size-3.5 shrink-0", className)
  switch (activity) {
    case "working":
      return (
        <LoaderCircle
          role="img"
          aria-label={label}
          className={cn(icon, "text-sky-600 motion-safe:animate-spin dark:text-sky-400")}
        />
      )
    case "needs-input":
      return (
        <CircleAlert
          role="img"
          aria-label={label}
          className={cn(icon, "text-amber-600 dark:text-amber-500")}
        />
      )
    case "idle":
      return <Circle role="img" aria-label={label} className={cn(icon, "text-muted-foreground")} />
    case "closed":
      return (
        <CircleSlash role="img" aria-label={label} className={cn(icon, "text-muted-foreground")} />
      )
  }
}
