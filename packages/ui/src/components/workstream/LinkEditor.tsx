import { maxLinkLabelLength, maxLinkTargetLength, maxListLength } from "@kunkodo/protocol"
import { Plus, X } from "lucide-react"
import {
  detectedKind,
  emptyLinkDraft,
  recognisedKind,
  isKnownLinkKind,
  type LinkDraft,
  linkKindLabel,
  linkKindOptions,
  type LinkRecogniser,
  withoutAddedSites
} from "../../lib/links.ts"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"

// The select's values: one to detect the kind, and one per kind, prefixed, so
// that no kind, even one a later version names `detect`, is taken for it.
const detectValue = "detect"
const kindValue = (kind: string) => `kind:${kind}`

/**
 * A link's kind: detected from its address by default, as the client
 * recognises one (a GitHub or Gitea pull request, issue or commit, a Jira
 * issue at atlassian.net or at a site the engineer added, another web
 * address, or a path), or one the engineer chooses. While what the address
 * is depends on the Jira sites not read yet, it says it waits for them,
 * rather than guess (evidence-pointers-jira 0015). A kind from a later
 * version stays offered while the link has it.
 */
function KindSelect({
  index,
  draft,
  recognise,
  onChange
}: {
  readonly index: number
  readonly draft: LinkDraft
  readonly recognise: LinkRecogniser
  readonly onChange: (kind: string | undefined) => void
}) {
  // What Detect gives for the target as it is now, whichever kind is selected.
  const kind = draft.target.trim() === "" ? undefined : recognisedKind(draft.target, recognise)
  const detected =
    draft.target.trim() === ""
      ? "Detect"
      : kind === undefined
        ? "Detect: waiting"
        : `Detect: ${linkKindLabel(kind)}`
  // An untouched row keeps its recorded kind, so that is what it shows as
  // chosen, even when recognising its target now gives another.
  const kept =
    draft.kind === undefined &&
    draft.kindChosen !== true &&
    draft.recorded !== undefined &&
    draft.recorded.target === draft.target.trim() &&
    draft.recorded.kind !== kind
      ? draft.recorded.kind
      : undefined
  const shown = draft.kind ?? kept
  const kinds = [
    ...linkKindOptions,
    ...(shown === undefined || isKnownLinkKind(shown) ? [] : [{ value: shown, label: shown }])
  ]
  const items = [
    { value: detectValue, label: detected, kind: undefined },
    ...kinds.map((option) => ({
      value: kindValue(option.value),
      label: option.label,
      kind: option.value
    }))
  ]
  return (
    <Select
      items={items}
      value={shown === undefined ? detectValue : kindValue(shown)}
      onValueChange={(value) => {
        const item = items.find((candidate) => candidate.value === value)
        if (item !== undefined) onChange(item.kind)
      }}
    >
      <SelectTrigger aria-label={`Link ${index + 1}: kind`} size="sm" className="w-40 shrink-0">
        <SelectValue>
          {(value: string) => items.find((item) => item.value === value)?.label ?? value}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * Links as the engineer edits them, a row each: its address or path, its
 * kind (detected unless chosen) and an optional label, with Add link and a
 * way to remove each. A row with a problem says it below and is marked.
 */
export function LinkEditor({
  links,
  onChange,
  problems = new Map(),
  legend = "Links",
  recognise = withoutAddedSites
}: {
  readonly links: ReadonlyArray<LinkDraft>
  readonly onChange: (
    update: (before: ReadonlyArray<LinkDraft>) => ReadonlyArray<LinkDraft>
  ) => void
  /** What is wrong with a row, by its index, in the engineer's words. */
  readonly problems?: ReadonlyMap<number, string>
  readonly legend?: string
  /** How a kind to detect is recognised: with the Jira sites, once they are listed. */
  readonly recognise?: LinkRecogniser
}) {
  const setLink = (index: number, next: Partial<LinkDraft>) =>
    onChange((before) => before.map((link, at) => (at === index ? { ...link, ...next } : link)))
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-medium">{legend}</legend>
      {links.map((link, index) => {
        const problem = problems.get(index)
        const problemId = `link-problem-${index}`
        const waitId = `link-waiting-${index}`
        const waiting =
          link.kind === undefined &&
          link.target.trim() !== "" &&
          detectedKind(link, recognise) === undefined
        return (
          <div key={index} className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <Input
                aria-label={`Link ${index + 1}: address or path`}
                value={link.target}
                maxLength={maxLinkTargetLength}
                placeholder="https://… or a path"
                aria-invalid={problem === undefined ? undefined : true}
                aria-describedby={
                  [problem === undefined ? [] : [problemId], waiting ? [waitId] : []]
                    .flat()
                    .join(" ") || undefined
                }
                onChange={(event) => setLink(index, { target: event.target.value })}
              />
              <KindSelect
                index={index}
                draft={link}
                recognise={recognise}
                onChange={(kind) => setLink(index, { kind, kindChosen: true })}
              />
              <Input
                aria-label={`Link ${index + 1}: label`}
                value={link.label}
                maxLength={maxLinkLabelLength}
                placeholder="Label (optional)"
                className="w-40 shrink-0"
                onChange={(event) => setLink(index, { label: event.target.value })}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove link ${index + 1}`}
                onClick={() => onChange((before) => before.filter((_, at) => at !== index))}
              >
                <X />
              </Button>
            </div>
            {waiting ? (
              <p id={waitId} className="text-xs text-muted-foreground">
                Whether this is a Jira issue at a site you added is known once the Workstream
                Coordinator lists its Jira sites.
              </p>
            ) : null}
            {problem === undefined ? null : (
              <p id={problemId} className="text-xs text-destructive">
                {problem}
              </p>
            )}
          </div>
        )
      })}
      <Button
        type="button"
        variant="outline"
        size="xs"
        className="self-start"
        disabled={links.length >= maxListLength}
        focusableWhenDisabled
        title={links.length >= maxListLength ? `Maximum ${maxListLength} links` : undefined}
        onClick={() => onChange((before) => [...before, emptyLinkDraft])}
      >
        <Plus aria-hidden />
        Add link
      </Button>
    </fieldset>
  )
}
