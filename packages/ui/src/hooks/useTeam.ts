import type { InvitationRow, MachineRow, MemberRow } from "@kunkodo/client"
import type { Author, SessionId, TeamIdentity } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useEffect, useState } from "react"
import { useStore } from "../AppContext.tsx"
import { coordinatorsMachine, type SessionOwner, type TeamNames } from "../lib/team.ts"
import { useCoordinator } from "./useWorkstreams.ts"

const none: ReadonlyArray<never> = []

/** The members and machines, read for the renders: the client's lookups read the collections. */
const useRoster = () => {
  const coordinator = useCoordinator()
  const { data: members } = useLiveQuery(() => coordinator.members)
  const { data: machines } = useLiveQuery(() => coordinator.machines)
  const identity = useStore(coordinator.identity)
  return {
    coordinator,
    members: (members as ReadonlyArray<MemberRow> | undefined) ?? none,
    machines: (machines as ReadonlyArray<MachineRow> | undefined) ?? none,
    identity
  }
}

/** The time, again every half minute: an invitation expires without a change in the log. */
export const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/**
 * The team as Settings shows it. `self` is the connection's member and role,
 * kept as last known while the feed is away, when no change can be sent.
 */
export const useTeam = () => {
  const { coordinator, members, machines, identity } = useRoster()
  const { data } = useLiveQuery(() => coordinator.invitations)
  const invitations = (data as ReadonlyArray<InvitationRow> | undefined) ?? none
  const [known, setKnown] = useState<TeamIdentity>()
  if (identity !== undefined && identity !== known) setKnown(identity)
  const feeds = [
    useStore(coordinator.memberState).status,
    useStore(coordinator.machineState).status,
    useStore(coordinator.invitationState).status
  ]
  const names: TeamNames = {
    member: (id) => members.find((member) => member.id === id),
    machine: (id) => machines.find((machine) => machine.id === id),
    invitation: (id) => invitations.find((invitation) => invitation.id === id)
  }
  return {
    members,
    machines,
    invitations,
    names,
    self: identity ?? known,
    live: identity !== undefined && feeds.every((status) => status === "live"),
    actions: useStore(coordinator.teamActions)
  }
}

/** Resolves an author to the member's name now, and whether that is the reader. */
export const useAuthor = () => {
  const { coordinator } = useRoster()
  return (author: Author) => coordinator.author(author)
}

/**
 * The name of the teammate whose word something was, or `undefined` where it
 * was the reader's: a person no member is known for is the engineer, on this
 * machine's own Coordinator.
 */
export const useTeammate = () => {
  const { coordinator } = useRoster()
  const joined = coordinator.target.machineId !== undefined
  return (author: Author): string | undefined => {
    const { name, isYou, memberId } = coordinator.author(author)
    return isYou || (memberId === undefined && !joined) ? undefined : name
  }
}

/** What the Coordinator knows of where a session is. */
export interface SessionPlace {
  /** Whether it is, or was, in a workstream: the Coordinator can have its transcript. */
  readonly attached: boolean
  /** Present for a session of another machine than this one. */
  readonly owner?: SessionOwner
}

/**
 * Where each session is, by the Coordinator's attachments. It never says that
 * a session is not here: only the Agent Manager's answer does.
 */
export const useSessionPlaces = () => {
  const { coordinator } = useRoster()
  useStore(coordinator.ownershipState)
  useLiveQuery(() => coordinator.attachments)
  const { status } = useStore(coordinator.attachmentState)
  const place = (sessionId: SessionId): SessionPlace => {
    const row = coordinator.attachments.get(sessionId)
    const attachment = row?.attachment ?? row?.detachedFrom
    if (attachment === undefined) return { attached: row !== undefined }
    if (attachment.machineId === coordinator.target.machineId) return { attached: true }
    const { member, memberId, machine } = coordinator.sessionOwnership(attachment)
    return {
      attached: true,
      owner: {
        member: member?.name,
        isYou: memberId !== undefined && coordinator.identity.getSnapshot()?.memberId === memberId,
        machine: attachment.machineId === undefined ? coordinatorsMachine : machine?.label
      }
    }
  }
  return { place, live: status === "live" }
}

/**
 * Whether putting a session in its first workstream lets teammates read its
 * transcript (team-coordinator 0005), and `"unknown"` until the team's record
 * can say. `undefined` asks for a session not started yet.
 */
export const useSharesTranscript = (sessionId?: SessionId): boolean | "unknown" => {
  const { coordinator } = useRoster()
  useLiveQuery(() => coordinator.invitations)
  useLiveQuery(() => coordinator.attachments)
  useStore(coordinator.memberState)
  useStore(coordinator.invitationState)
  useStore(coordinator.attachmentState)
  // A team's Coordinator is shared whatever its feeds say.
  if (sessionId === undefined && coordinator.target.machineId !== undefined) return true
  return coordinator.firstAttachmentSharesTranscript(sessionId)
}
