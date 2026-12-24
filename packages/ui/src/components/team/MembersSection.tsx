import type { TeamActionState, TeamSubmission } from "@kunkodo/client"
import type { Invitation, Machine, MachineId, Member, TeamIdentity } from "@kunkodo/protocol"
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react"
import { useFocusFallback } from "../../hooks/useFocusFallback.ts"
import {
  isOpen,
  isTeamActionUnderWay,
  needsAnAdmin,
  onlyAdmins,
  teamActionName,
  teamRecordShows
} from "../../lib/team.ts"
import { Button } from "../ui/button.tsx"
import { Badge } from "../workstream/DecisionParts.tsx"
import { InviteForm, type InviteFormProps } from "./InviteForm.tsx"
import { TeamActionLine } from "./TeamActionLine.tsx"

type InviteAction = InviteFormProps["actions"][number]
type RosterAction = Exclude<TeamActionState, { method: "Invite" | "RenameSelf" }>

export interface MembersSectionProps extends Pick<
  InviteFormProps,
  "address" | "now" | "onInvite" | "onRetry" | "onDismiss" | "onCopy" | "names"
> {
  readonly members: ReadonlyArray<Member>
  readonly machines: ReadonlyArray<Machine>
  readonly invitations: ReadonlyArray<Invitation>
  /** The reader's member and role, from the connection; absent until it is known. */
  readonly self?: TeamIdentity | undefined
  /** The enrolled machine the reader is on; absent on the Coordinator's own. */
  readonly machineId?: MachineId | undefined
  readonly actions: ReadonlyArray<TeamActionState>
  readonly onAction: (submission: TeamSubmission) => void
  /** Why nothing can be changed now; the lists are then as last read. */
  readonly unavailable?: string | undefined
}

const day = (timestamp: number) =>
  new Date(timestamp).toLocaleDateString(undefined, { dateStyle: "medium" })
const when = (timestamp: number) =>
  new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** What a change of a member, a machine or an invitation is about: one at a time for each. */
const slotOf = (action: Pick<RosterAction, "method" | "input">): string =>
  JSON.stringify([
    action.method,
    "memberId" in action.input
      ? action.input.memberId
      : "machineId" in action.input
        ? action.input.machineId
        : action.input.invitationId
  ])

/** A question before what cannot be undone, in the row it is about. */
function Confirm({
  label,
  action,
  unavailable,
  onConfirm,
  onCancel,
  children
}: {
  readonly label: string
  readonly action: string
  /** Why it cannot be done now. */
  readonly unavailable: string | undefined
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly children: ReactNode
}) {
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    panel.current?.focus()
  }, [])
  return (
    <div
      ref={panel}
      tabIndex={-1}
      role="group"
      aria-label={label}
      className="flex flex-col gap-2 rounded-md border p-2 text-xs outline-none"
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel()
      }}
    >
      <p>{children}</p>
      <div className="flex gap-2">
        <Button
          type="button"
          size="xs"
          variant="destructive"
          disabled={unavailable !== undefined}
          focusableWhenDisabled
          title={unavailable}
          onClick={onConfirm}
        >
          {action}
        </Button>
        <Button type="button" size="xs" variant="outline" onClick={onCancel}>
          Keep unchanged
        </Button>
      </div>
    </div>
  )
}

/**
 * Settings, Members and machines (team-coordinator 0008): each member with
 * their role and machines, the invitations still open, and for an admin
 * inviting, changing a role, withdrawing and revoking. The role is the
 * connection's, and the Coordinator checks it again with each change. A
 * change is its own row's: it stays there until it is confirmed or dismissed.
 */
export function MembersSection({
  members,
  machines,
  invitations,
  self,
  machineId,
  address,
  now,
  names,
  actions,
  onInvite,
  onAction,
  onRetry,
  onDismiss,
  onCopy,
  unavailable
}: MembersSectionProps) {
  const id = useId()
  const [asked, setAsked] = useState<string>()
  const section = useRef<HTMLElement>(null)
  const focus = useFocusFallback(section)
  const admin = self?.role === "admin"
  const active = members
    .filter(({ revoked }) => revoked === undefined)
    .toSorted((a, b) => a.created - b.created)
  const admins = active.filter(({ role }) => role === "admin")
  /** The team's one admin, whom the Coordinator lets nobody demote or revoke. */
  const onlyAdmin = admins.length === 1 ? admins[0]!.id : undefined
  const gone = members.filter(({ revoked }) => revoked !== undefined)
  const goneMachines = machines.filter(({ revoked }) => revoked !== undefined)
  const open = invitations
    .filter((invitation) => isOpen(invitation, now))
    .toSorted((a, b) => a.created - b.created)
  const inviting = actions.filter((action): action is InviteAction => action.method === "Invite")
  const changes = actions.filter(
    (action): action is RosterAction =>
      action.method !== "Invite" && action.method !== "RenameSelf" && action.status !== "confirmed"
  )
  const nameOf = (memberId: string | undefined) =>
    memberId === undefined
      ? undefined
      : memberId === self?.memberId
        ? "you"
        : names.member(memberId)?.name

  /** Why the engineer can no longer make a change they asked for: their role, or who is left. */
  const forbidden = ({ method, input }: RosterAction): string | undefined => {
    if (!admin) return onlyAdmins
    const removesAdmin =
      method === "RevokeMember" || (method === "ChangeMemberRole" && input.role === "member")
    return removesAdmin && input.memberId === onlyAdmin ? needsAnAdmin : undefined
  }
  const line = (action: RosterAction, onRetryAsked?: () => void) => (
    <TeamActionLine
      key={slotOf(action)}
      action={action}
      name={teamActionName(action, names)}
      shown={teamRecordShows(action, names, self?.memberId, now)}
      unavailable={unavailable}
      forbidden={forbidden(action)}
      onRetry={onRetryAsked ?? ((key) => void onRetry(key))}
      onDismiss={onDismiss}
    />
  )
  const shown = new Set<string>()
  /** The control of one change, its question, and how its latest one went. */
  const control = (
    submission: Extract<TeamSubmission, Pick<RosterAction, "method">>,
    {
      text,
      label,
      question,
      confirm,
      retryQuestion
    }: {
      readonly text: string
      readonly label: string
      readonly question?: ReactNode
      readonly confirm?: string
      /** Asked before Retry too, for what the change does now and did not when it was sent. */
      readonly retryQuestion?: ReactNode
    }
  ) => {
    const slot = slotOf(submission)
    shown.add(slot)
    const latest = changes.find((action) => slotOf(action) === slot)
    // Not known to be saved: Retry sends it, not a second change.
    const busy = isTeamActionUnderWay(latest) || latest?.status === "sent-but-unconfirmed"
    const send = () => {
      if (unavailable !== undefined) return
      setAsked(undefined)
      onAction(submission)
    }
    const retrySlot = `retry:${slot}`
    const retryAsks =
      retryQuestion !== undefined && latest !== undefined && !isTeamActionUnderWay(latest)
    if (retryAsks) shown.add(retrySlot)
    const cancel = () => {
      setAsked(undefined)
      requestAnimationFrame(() =>
        section.current
          ?.querySelector<HTMLElement>(`[data-slot-key="${CSS.escape(slot)}"]`)
          ?.focus()
      )
    }
    return {
      button: (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-slot-key={slot}
          disabled={busy || unavailable !== undefined}
          focusableWhenDisabled
          title={unavailable}
          aria-label={label}
          onClick={question === undefined ? send : () => setAsked(slot)}
        >
          {text}
        </Button>
      ),
      below: (
        <>
          {asked === slot && question !== undefined && confirm !== undefined && !busy ? (
            <Confirm
              label={label}
              action={confirm}
              unavailable={unavailable}
              onConfirm={send}
              onCancel={cancel}
            >
              {question}
            </Confirm>
          ) : null}
          {latest === undefined
            ? null
            : line(latest, retryAsks ? () => setAsked(retrySlot) : undefined)}
          {retryAsks && asked === retrySlot && confirm !== undefined ? (
            <Confirm
              label={`Retry: ${label}`}
              action={confirm}
              unavailable={unavailable}
              onConfirm={() => {
                if (unavailable !== undefined) return
                setAsked(undefined)
                void onRetry(latest.input.idempotencyKey)
              }}
              onCancel={cancel}
            >
              {retryQuestion}
            </Confirm>
          ) : null}
        </>
      )
    }
  }

  const machineRow = (machine: Machine) => {
    const here = machine.id === machineId
    const lastOfAdmins =
      machine.memberId === onlyAdmin &&
      machines.filter(({ memberId, revoked }) => memberId === onlyAdmin && revoked === undefined)
        .length === 1
    const lastWarning =
      here && lastOfAdmins
        ? "This is the machine you are on, and the only one of the team's only admin. Once it is revoked, nobody is left who can invite people, enrol it again or revoke a machine. Make someone else an admin first."
        : undefined
    const revoke = admin
      ? control(
          {
            method: "RevokeMachine",
            input: { machineId: machine.id, idempotencyKey: crypto.randomUUID() }
          },
          {
            text: "Revoke…",
            label: `Revoke the machine ${machine.label}`,
            confirm: `Revoke ${machine.label}`,
            question: here
              ? (lastWarning ??
                "This is the machine you are on: it loses the Coordinator at once, and only a new code brings it back, as a new machine.")
              : "It loses the Coordinator at once: its app and its agents can no longer read or write there. What they wrote stays. It comes back only with a new code, as a new machine.",
            // The others may have gone since it was sent.
            retryQuestion: lastWarning
          }
        )
      : undefined
    return (
      <li key={machine.id} className="flex flex-col gap-1">
        <div className="flex min-h-6 flex-wrap items-center gap-x-2 text-xs">
          <span className="min-w-0 font-medium wrap-anywhere">{machine.label}</span>
          {here ? (
            <Badge className="border-border text-muted-foreground">This machine</Badge>
          ) : null}
          <span className="text-muted-foreground">Enrolled {day(machine.created)}</span>
          <span className="ml-auto">{revoke?.button}</span>
        </div>
        {revoke?.below}
      </li>
    )
  }

  const memberRow = (member: Member) => {
    const you = member.id === self?.memberId
    const theirs = machines
      .filter(({ memberId, revoked }) => memberId === member.id && revoked === undefined)
      .toSorted((a, b) => a.created - b.created)
    const next = member.role === "admin" ? "member" : "admin"
    const changeable = admin && member.id !== onlyAdmin
    const role = changeable
      ? control(
          {
            method: "ChangeMemberRole",
            input: { memberId: member.id, role: next, idempotencyKey: crypto.randomUUID() }
          },
          {
            text: next === "admin" ? "Make an admin" : "Make a member",
            label: `${next === "admin" ? "Make an admin" : "Make a member"}: ${member.name}`,
            // Of oneself, it cannot be taken back alone.
            ...(you
              ? {
                  question:
                    "You stop being an admin: only another admin can make you one again. Codes you made for people stop working.",
                  confirm: "Make me a member"
                }
              : {})
          }
        )
      : undefined
    const revoke = changeable
      ? control(
          {
            method: "RevokeMember",
            input: { memberId: member.id, idempotencyKey: crypto.randomUUID() }
          },
          {
            text: "Revoke…",
            label: `Revoke ${member.name}`,
            confirm: `Revoke ${member.name}`,
            question: `${you ? "You and every machine of yours lose" : "They and every machine of theirs lose"} the Coordinator at once, and codes ${you ? "you" : "they"} made stop working. What ${you ? "you" : "they"} wrote stays. Coming back takes a new invitation, as a new member.`
          }
        )
      : undefined
    return (
      <li key={member.id} data-row className="flex flex-col gap-1.5 rounded-md border p-2 text-sm">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 font-medium wrap-anywhere">{member.name}</span>
          {you ? (
            <Badge className="border-sky-600/40 text-sky-800 dark:text-sky-300">You</Badge>
          ) : null}
          <span className="text-xs text-muted-foreground">
            {member.role === "admin" ? "Admin" : "Member"}
          </span>
          <span className="ml-auto flex gap-1">
            {role?.button}
            {revoke?.button}
          </span>
        </div>
        {role?.below}
        {revoke?.below}
        <ul
          aria-label={`Machines of ${member.name}`}
          className="flex flex-col gap-1 border-l-2 pl-2.5"
        >
          {you && machineId === undefined ? (
            <li className="flex min-h-6 flex-wrap items-center gap-x-2 text-xs">
              <span className="font-medium">This machine</span>
              <span className="text-muted-foreground">It runs the Coordinator.</span>
            </li>
          ) : null}
          {theirs.map(machineRow)}
          {theirs.length === 0 && !(you && machineId === undefined) ? (
            <li className="text-xs text-muted-foreground">No enrolled machine</li>
          ) : null}
        </ul>
      </li>
    )
  }

  const invitationRow = (invitation: Invitation) => {
    const own = invitation.memberId !== undefined
    const by = nameOf(invitation.invitedBy)
    const who = own
      ? invitation.memberId === self?.memberId
        ? "Another machine of yours"
        : `Another machine of ${nameOf(invitation.memberId) ?? invitation.name ?? "a member"}`
      : (invitation.name ?? "The team's first admin")
    const withdraw = admin
      ? control(
          {
            method: "WithdrawInvitation",
            input: { invitationId: invitation.id, idempotencyKey: crypto.randomUUID() }
          },
          { text: "Withdraw", label: `Withdraw the invitation for ${who}` }
        )
      : undefined
    return (
      <li
        key={invitation.id}
        data-row
        className="flex flex-col gap-1 rounded-md border p-2 text-sm"
      >
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="min-w-0 font-medium wrap-anywhere">{who}</span>
          <span className="text-xs text-muted-foreground">
            {by === undefined || own ? "" : `Invited by ${by} · `}Code works until{" "}
            {when(invitation.expires)}
          </span>
          <span className="ml-auto">{withdraw?.button}</span>
        </div>
        {withdraw?.below}
      </li>
    )
  }

  const memberRows = active.map(memberRow)
  const invitationRows = open.map(invitationRow)
  // A question whose control went, as with the engineer's role, is not asked
  // again should the control come back.
  if (asked !== undefined && !shown.has(asked)) setAsked(undefined)
  // Changes of what has no row any more, such as a machine revoked meanwhile.
  const elsewhere = changes.filter((action) => !shown.has(slotOf(action)))
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3 outline-none"
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          Members and machines
        </h2>
        <p className="text-xs text-muted-foreground">
          {admin || self === undefined
            ? "Who uses this Coordinator, and from which machines."
            : "Who uses this Coordinator, and from which machines. Only an admin can invite people, change roles or revoke."}
        </p>
      </div>
      {unavailable === undefined || active.length === 0 ? null : (
        <p role="status" className="text-xs text-muted-foreground">
          As last read. {unavailable}
        </p>
      )}
      {active.length === 0 ? (
        <p className="text-sm text-muted-foreground">{unavailable ?? "No members."}</p>
      ) : (
        <ul aria-label="Members" data-rows="members" className="flex flex-col gap-2">
          {memberRows}
        </ul>
      )}
      {self === undefined ? null : (
        <InviteForm
          admin={admin}
          address={address}
          now={now}
          names={names}
          actions={inviting}
          onInvite={onInvite}
          onRetry={onRetry}
          onDismiss={onDismiss}
          unavailable={unavailable}
          onCopy={onCopy}
        />
      )}
      {open.length === 0 ? null : (
        <div className="flex flex-col gap-1.5">
          <h3 id={`${id}-invitations`} className="text-xs font-medium">
            Codes not used yet
          </h3>
          <ul
            aria-labelledby={`${id}-invitations`}
            data-rows="invitations"
            className="flex flex-col gap-2"
          >
            {invitationRows}
          </ul>
        </div>
      )}
      {elsewhere.map((action) => line(action))}
      {gone.length + goneMachines.length === 0 ? null : (
        <details className="text-xs">
          <summary className="w-fit cursor-pointer text-muted-foreground">
            Revoked ({gone.length + goneMachines.length})
          </summary>
          <ul aria-label="Revoked" className="flex flex-col gap-1 pt-1.5 pl-3">
            {gone.map(({ id: key, name, revoked }) => (
              <li key={key} className="wrap-anywhere">
                {name} <span className="text-muted-foreground">· member · {day(revoked!)}</span>
              </li>
            ))}
            {goneMachines.map(({ id: key, label, memberId, revoked }) => (
              <li key={key} className="wrap-anywhere">
                {label}{" "}
                <span className="text-muted-foreground">
                  · machine of {nameOf(memberId) ?? "a member"} · {day(revoked!)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
