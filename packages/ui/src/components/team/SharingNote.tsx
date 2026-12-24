import { cn } from "cn"
import { Users } from "lucide-react"

/**
 * Says, before a session is first put in a workstream, that teammates will
 * read its transcript (team-coordinator 0005). Until the team's record says
 * whether anyone else uses the Coordinator, it says that this is not known: a
 * session that starts does not wait for that, one being added does.
 */
export function SharingNote({
  sharing,
  starting = false,
  className
}: {
  readonly sharing: true | "unknown"
  readonly starting?: boolean
  readonly className?: string
}) {
  return (
    <p className={cn("flex items-start gap-1.5 text-xs", className)}>
      <Users aria-hidden className="mt-px size-3.5 shrink-0 text-muted-foreground" />
      <span>
        {sharing === true
          ? "Your teammates will be able to read this session's whole transcript, from its first prompt, with what its tools printed."
          : starting
            ? "If teammates use this Workstream Coordinator, they will be able to read this session's whole transcript."
            : "Kunkodo does not know yet whether teammates would read this session's transcript. It can be added once the Workstream Coordinator's record of the team is read."}
      </span>
    </p>
  )
}
