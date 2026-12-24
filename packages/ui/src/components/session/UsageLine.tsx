import type { TranscriptStatus } from "@kunkodo/client"

/** What the session has used of its context and what it cost, once its log says. */
export function UsageLine({ usage }: { readonly usage: TranscriptStatus["usage"] }) {
  if (usage === undefined) return null
  return (
    <div
      role="group"
      aria-label="Usage"
      className="flex shrink-0 flex-wrap justify-end gap-x-3 px-4 py-1.5 text-xs text-muted-foreground"
    >
      {(usage.used !== undefined || usage.size !== undefined) && (
        <span>
          Context: {usage.used?.toLocaleString() ?? "—"}
          {usage.size === undefined ? "" : ` / ${usage.size.toLocaleString()}`} tokens
        </span>
      )}
      {usage.cost && (
        <span>
          Cost: {usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 6 })}{" "}
          {usage.cost.currency}
        </span>
      )}
    </div>
  )
}
