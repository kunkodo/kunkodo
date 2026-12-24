import type { TeamActionResult, TeamActionState } from "@kunkodo/client"
import type { Invitation } from "@kunkodo/protocol"
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import {
  isOpen,
  isTeamActionUnderWay,
  onlyAdmins,
  teamActionName,
  type TeamNames
} from "../../lib/team.ts"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Label } from "../ui/label.tsx"
import { CopyButton } from "./CopyButton.tsx"
import { TeamActionLine } from "./TeamActionLine.tsx"

export type InviteResult = TeamActionResult<"Invite">

export interface InviteFormProps {
  /** Whether the engineer can invite people; anyone can enrol a machine of their own. */
  readonly admin: boolean
  /** The Coordinator's address, for the other machine; absent for this machine's own. */
  readonly address?: string | undefined
  readonly now: number
  readonly names: TeamNames
  /** The invitations asked for from this page, with how each went. */
  readonly actions: ReadonlyArray<Extract<TeamActionState, { method: "Invite" }>>
  /** Makes an invitation: for a person by name, or for another machine of the engineer's. */
  readonly onInvite: (input: {
    readonly name?: string
    readonly idempotencyKey: string
  }) => Promise<InviteResult>
  readonly onRetry: (key: string) => Promise<InviteResult | undefined>
  readonly onDismiss: (key: string) => void
  readonly unavailable?: string | undefined
  readonly onCopy?: ((text: string) => Promise<void>) | undefined
}

/** An invitation made here, with its code where the answer brought it. */
interface Made {
  /** The key it was asked for under. */
  readonly key: string
  readonly invitation: Invitation
  /** For a machine of the engineer's own rather than a person. */
  readonly own: boolean
  /**
   * What can be said of its code. Once it was seen to work no more the code
   * is gone from here, whatever the record or the clock say later.
   */
  readonly outcome:
    | { readonly type: "code"; readonly code: string }
    | { readonly type: "lost" | "used" | "withdrawn" | "expired" }
  /** Whether the keyboard goes to it: only where the engineer still waited for it. */
  readonly takesFocus: boolean
}

/** How the invitation's code has ended, by the team's record or the clock. */
const ending = (
  { invitation }: Made,
  names: TeamNames,
  now: number
): "used" | "withdrawn" | "expired" | undefined => {
  const latest = names.invitation(invitation.id) ?? invitation
  if (latest.used !== undefined) return "used"
  // Withdrawing one ends it before its time.
  if (latest.expires < invitation.expires) return "withdrawn"
  return isOpen(latest, now) ? undefined : "expired"
}

const endingText = {
  lost: "The invitation was made, but the answer with its code was lost, and a code is given only once. Make another. An admin can withdraw this one, below.",
  used: "It was used: the machine is in the team now.",
  withdrawn: "It was withdrawn, so its code works no more. Make another if it is still needed.",
  expired: "It has expired, so its code works no more. Make another if it is still needed."
} as const

const when = (timestamp: number) =>
  new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** The keyboard back to a button, once it is there again. */
const back = (button: { readonly current: HTMLButtonElement | null }) =>
  requestAnimationFrame(() => button.current?.focus())

/** The code of an invitation just made: here once, and nowhere after. */
function CodePanel({
  made: { invitation, own, outcome, takesFocus },
  address,
  onCopy,
  onDone
}: Pick<InviteFormProps, "address" | "onCopy"> & {
  readonly made: Made
  readonly onDone: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (takesFocus) panel.current?.focus()
  }, [takesFocus])
  const title = own ? "A code for your other machine" : `A code for ${invitation.name}`
  return (
    <div
      ref={panel}
      tabIndex={-1}
      role="group"
      aria-label={title}
      className="flex flex-col gap-2 rounded-md border border-sky-600/40 bg-sky-500/5 p-3 text-sm outline-none"
    >
      <h3 className="font-medium">{title}</h3>
      {outcome.type !== "code" ? (
        <p>{endingText[outcome.type]}</p>
      ) : (
        <>
          <p>
            In Kunkodo there, choose Settings, Join a team Coordinator, and give{" "}
            {address === undefined
              ? "the address at which that machine reaches this Coordinator, and this code."
              : "this address and this code."}
          </p>
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5">
            {address === undefined ? null : (
              <>
                <dt className="text-muted-foreground">Address</dt>
                <dd className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs break-all">{address}</span>
                  {onCopy && (
                    <CopyButton label="Copy the address" value={address} onCopy={onCopy} />
                  )}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Code</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <span className="font-mono break-all">{outcome.code}</span>
              {onCopy && <CopyButton label="Copy the code" value={outcome.code} onCopy={onCopy} />}
            </dd>
          </dl>
          <p className="text-xs text-muted-foreground">
            It works once, until {when(invitation.expires)}. Kunkodo shows it only here, and forgets
            it when you leave this page. Give it only to who it is for.
          </p>
        </>
      )}
      <div>
        <Button type="button" size="xs" variant="outline" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  )
}

/**
 * Inviting a person, for an admin, and enrolling another machine of one's own,
 * for anyone (team-coordinator 0003). The one-time code comes with the first
 * answer alone and is this form's own state: it goes with the form. Each
 * answer has its own panel, so that a late one takes nothing from another.
 */
export function InviteForm({
  admin,
  address,
  now,
  names,
  actions,
  onInvite,
  onRetry,
  onDismiss,
  unavailable,
  onCopy
}: InviteFormProps) {
  const id = useId()
  const [asking, setAsking] = useState(false)
  const [name, setName] = useState("")
  const [made, setMade] = useState<ReadonlyArray<Made>>([])
  const form = useRef<HTMLDivElement>(null)
  // Seen to have ended, a code is dropped for good. So is what to do about one
  // that was lost.
  const ended = made.map((one): Made => {
    const type =
      one.outcome.type === "code" || one.outcome.type === "lost"
        ? ending(one, names, now)
        : undefined
    return type === undefined ? one : { ...one, outcome: { type } }
  })
  if (ended.some((one, index) => one !== made[index])) setMade(ended)
  const inviteButton = useRef<HTMLButtonElement>(null)
  const ownButton = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useLayoutEffect(() => {
    if (asking) field.current?.focus()
  }, [asking])
  const underWay = actions.some(isTeamActionUnderWay)
  const blocked = unavailable !== undefined || underWay
  const follow = async (
    key: string,
    own: boolean,
    answer: Promise<InviteResult | undefined>
  ): Promise<boolean> => {
    // The control that asked, which the engineer may leave before the answer.
    const from = document.activeElement
    const receipt = (await answer)?.receipt
    // Gone with the form: nothing else may keep the code.
    if (!mounted.current || receipt === undefined) return false
    const { invitation, code } = receipt
    // Where that control is gone, the keyboard fell back to what holds this form.
    const active = document.activeElement
    const takesFocus = active === null || active === from || active.contains(form.current)
    setMade((before) => {
      // Answered already, with the code or its end: a repeat has neither.
      if (before.some((one) => one.key === key)) return before
      const outcome =
        code === undefined ? { type: "lost" as const } : { type: "code" as const, code }
      return [...before, { key, invitation, own, outcome, takesFocus }]
    })
    return true
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const typed = name.trim()
    if (typed === "" || blocked || !admin) return
    const idempotencyKey = crypto.randomUUID()
    if (!(await follow(idempotencyKey, false, onInvite({ name: typed, idempotencyKey })))) return
    setName((current) => (current.trim() === typed ? "" : current))
    setAsking(false)
  }
  return (
    <div ref={form} className="flex flex-col gap-2">
      {ended.map((one) => (
        <CodePanel
          key={one.key}
          made={one}
          address={address}
          onCopy={onCopy}
          onDone={() => {
            setMade((before) => before.filter(({ key }) => key !== one.key))
            // Whether the feed has shown it yet matters no more.
            onDismiss(one.key)
            back(one.own || !admin ? ownButton : inviteButton)
          }}
        />
      ))}
      {asking && admin ? (
        <form
          aria-label="Invite a person"
          className="flex flex-col gap-1.5"
          onSubmit={(event) => void submit(event)}
        >
          <Label htmlFor={`${id}-name`}>Their name</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              ref={field}
              id={`${id}-name`}
              className="w-64"
              value={name}
              maxLength={200}
              autoComplete="off"
              readOnly={underWay}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            <Button
              type="submit"
              size="sm"
              disabled={blocked || name.trim() === ""}
              focusableWhenDisabled
              title={unavailable}
            >
              {underWay ? "Making a code…" : "Make a code"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={underWay}
              onClick={() => {
                setAsking(false)
                back(inviteButton)
              }}
            >
              Cancel
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            They join as a member, who reads and writes every workstream and reads every session's
            transcript. They can change their name later.
          </p>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          {admin ? (
            <Button
              ref={inviteButton}
              type="button"
              size="sm"
              variant="outline"
              disabled={blocked}
              focusableWhenDisabled
              title={unavailable}
              onClick={() => setAsking(true)}
            >
              Invite a person…
            </Button>
          ) : null}
          <Button
            ref={ownButton}
            type="button"
            size="sm"
            variant="outline"
            disabled={blocked}
            focusableWhenDisabled
            title={unavailable}
            onClick={() => {
              const idempotencyKey = crypto.randomUUID()
              void follow(idempotencyKey, true, onInvite({ idempotencyKey }))
            }}
          >
            {underWay ? "Making a code…" : "Enrol another machine of yours"}
          </Button>
        </div>
      )}
      {address === undefined ? (
        <p className="text-xs text-muted-foreground">
          This Coordinator runs on this machine. Another one can join only at an address you have
          set up for it to be reached at.
        </p>
      ) : null}
      {actions.map((action) =>
        isTeamActionUnderWay(action) ||
        // What came of it is above: only the feed is late.
        made.some(({ key }) => key === action.input.idempotencyKey) ? null : (
          <TeamActionLine
            key={action.input.idempotencyKey}
            action={action}
            name={teamActionName(action, names)}
            unavailable={unavailable}
            forbidden={action.input.name !== undefined && !admin ? onlyAdmins : undefined}
            onRetry={(key) => void follow(key, action.input.name === undefined, onRetry(key))}
            onDismiss={onDismiss}
          />
        )
      )}
    </div>
  )
}
