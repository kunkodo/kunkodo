/**
 * A line at the top of the main area while the Workstream Coordinator cannot
 * be reached (decision 0020): sessions go on without it, and the workstream
 * features say so where they are. The status region stays in place, empty,
 * so that a problem that comes is announced.
 */
export function CoordinatorNotice({ problem }: { readonly problem: string | undefined }) {
  return (
    <div role="status" aria-label="Workstream Coordinator">
      {problem !== undefined && (
        <p className="border-b bg-muted px-4 py-2 text-sm">
          Workstream Coordinator unavailable. Sessions still work. {problem}
        </p>
      )}
    </div>
  )
}
