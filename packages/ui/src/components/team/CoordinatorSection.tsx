import type {
  Connection,
  CoordinatorMoveOutcome,
  JoinCoordinatorInput,
  TeamActionState
} from "@kunkodo/client"
import { AgentName, CoordinatorUrl, InvitationCode } from "@kunkodo/protocol"
import { Option, Schema } from "effect"
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from "react"
import { useDraft } from "../../AppMemory.tsx"
import {
  isTeamActionUnderWay,
  moveProblem,
  teamActionName,
  type TeamNames,
  teamRecordShows,
  usesCode
} from "../../lib/team.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { Label } from "../ui/label.tsx"
import { TeamActionLine } from "./TeamActionLine.tsx"

type RenameState = Extract<TeamActionState, { method: "RenameSelf" }>

export interface CoordinatorSectionProps {
  /** Where the Coordinator this machine uses is, and whether that is a team's it joined. */
  readonly address: string
  readonly joined: boolean
  readonly connection: Connection
  /** The engineer as the team's record has them; absent until it is read. */
  readonly self?: { readonly id: string; readonly name: string } | undefined
  /** The latest change of the name. */
  readonly rename?: RenameState | undefined
  readonly names: TeamNames
  readonly onRename: (name: string) => void
  readonly onRetry: (key: string) => void
  readonly onDismiss: (key: string) => void
  /** Why the name cannot be saved now. */
  readonly unavailable?: string | undefined
  /** Moving this machine to another Coordinator; absent where the host cannot. */
  readonly move?:
    | {
        readonly onJoin: (input: JoinCoordinatorInput) => Promise<CoordinatorMoveOutcome<unknown>>
        readonly onLeave: () => Promise<CoordinatorMoveOutcome<unknown>>
      }
    | undefined
  /** How many sessions are in a turn, which a move cuts off. */
  readonly working: number
}

/** Where joining or leaving is, kept while the page is open: never the code. */
type MoveState =
  | { readonly status: "joining" | "leaving" | "moved" }
  | { readonly status: "failed"; readonly problem: string }
  | undefined

const connectionText = (connection: Connection): string => {
  switch (connection.status) {
    case "live":
      return "Connected."
    case "connecting":
      return "Connecting…"
    case "revoked":
      return "This machine was revoked: the team's Coordinator no longer takes it."
    default:
      return "Not connected. Kunkodo keeps trying."
  }
}

const cutsOff = (working: number) =>
  working === 0
    ? "The Agent Manager restarts."
    : `The Agent Manager restarts, which cuts off the turn of ${working === 1 ? "1 session" : `${working} sessions`} working now.`

const readUrl = Schema.decodeUnknownOption(CoordinatorUrl)
const isCode = Schema.is(InvitationCode)
const isName = Schema.is(AgentName)

function Field({
  id,
  label,
  problem,
  help,
  children
}: {
  readonly id: string
  readonly label: string
  readonly problem?: string | undefined
  readonly help?: string
  readonly children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {problem === undefined ? null : (
        <p id={`${id}-problem`} className="text-xs text-destructive">
          {problem}
        </p>
      )}
      {help === undefined ? null : (
        <p id={`${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </p>
      )}
    </div>
  )
}

type JoinField = "url" | "code" | "label" | "name"

/**
 * Joining a team's Coordinator: its address and a one-time code. The code is
 * this form's own state alone, and goes with it, and once it is used.
 */
function JoinForm({
  working,
  busy,
  onJoin,
  onCancel
}: {
  readonly working: number
  readonly busy: boolean
  /** Resolves to whether the code is used up. */
  readonly onJoin: (input: JoinCoordinatorInput) => Promise<boolean>
  readonly onCancel: () => void
}) {
  const id = useId()
  const form = useRef<HTMLFormElement>(null)
  const [url, setUrl] = useDraft("join:url", "")
  const [label, setLabel] = useDraft("join:label", "")
  const [name, setName] = useDraft("join:name", "")
  const [code, setCode] = useState("")
  const [problems, setProblems] = useState<Partial<Record<JoinField, string>>>({})
  useLayoutEffect(() => {
    form.current?.querySelector<HTMLElement>("input")?.focus()
  }, [])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const address = readUrl(url.trim())
    const found: Partial<Record<JoinField, string>> = {
      ...(Option.isNone(address)
        ? {
            url: "Give an https address with no path, such as https://team.example."
          }
        : {}),
      ...(isCode(code.trim())
        ? {}
        : { code: "Paste the whole code: 22 letters, digits, - and _." }),
      ...(label.trim() === "" || isName(label.trim())
        ? {}
        : { label: "A name is one line of at most 200 characters." }),
      ...(name.trim() === "" || isName(name.trim())
        ? {}
        : { name: "A name is one line of at most 200 characters." })
    }
    setProblems(found)
    const first = (["url", "code", "label", "name"] as const).find((field) => found[field])
    if (Option.isNone(address) || first !== undefined) {
      if (first !== undefined)
        form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus()
      return
    }
    const used = await onJoin({
      url: address.value,
      code: code.trim(),
      ...(label.trim() === "" ? {} : { label: label.trim() }),
      ...(name.trim() === "" ? {} : { name: name.trim() })
    })
    // Only the code that was sent: one pasted since is another.
    if (used) setCode((current) => (current === code ? "" : current))
  }
  const field = (which: JoinField, value: string, set: (value: string) => void, help = false) => ({
    id: `${id}-${which}`,
    name: which,
    value,
    readOnly: busy,
    autoComplete: "off",
    spellCheck: false,
    "aria-invalid": problems[which] !== undefined,
    "aria-describedby":
      [
        ...(problems[which] === undefined ? [] : [`${id}-${which}-problem`]),
        ...(help ? [`${id}-${which}-help`] : [])
      ].join(" ") || undefined,
    onChange: (event: { readonly currentTarget: { readonly value: string } }) => {
      setProblems(({ [which]: _gone, ...rest }) => rest)
      set(event.currentTarget.value)
    }
  })
  return (
    <form
      ref={form}
      aria-label="Join a team Coordinator"
      className="flex flex-col gap-3 rounded-md border p-3"
      onSubmit={(event) => void submit(event)}
    >
      <Field id={`${id}-url`} label="Address" problem={problems.url}>
        <Input {...field("url", url, setUrl)} placeholder="https://team.example" />
      </Field>
      <Field
        id={`${id}-code`}
        label="Code"
        problem={problems.code}
        help="From an admin of the team, or from Settings on a machine of yours that is in it. It works once, for 24 hours."
      >
        <Input {...field("code", code, setCode, true)} className="font-mono" />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          id={`${id}-label`}
          label="This machine's name (optional)"
          problem={problems.label}
          help="Your teammates see it. Its host name, unless you give another."
        >
          <Input {...field("label", label, setLabel, true)} />
        </Field>
        <Field
          id={`${id}-name`}
          label="Your name (optional)"
          problem={problems.name}
          help="Only for the team's first admin. An invitation has your name already."
        >
          <Input {...field("name", name, setName, true)} />
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        This machine then uses the team's workstreams in place of its own, which stay here: you can
        import them afterwards, or go back. {cutsOff(working)}
      </p>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy} focusableWhenDisabled>
          {busy ? "Joining…" : "Join"}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** The engineer's own name, which their entries go by. */
function NameForm({
  self,
  rename,
  names,
  onRename,
  onRetry,
  onDismiss,
  unavailable
}: Pick<
  CoordinatorSectionProps,
  "rename" | "names" | "onRename" | "onRetry" | "onDismiss" | "unavailable"
> & { readonly self: NonNullable<CoordinatorSectionProps["self"]> }) {
  const id = useId()
  // Unset: the name in the team's record, whoever changed it last.
  const [draft, setDraft, clear] = useDraft<string | undefined>("coordinator:name", undefined)
  const value = draft ?? self.name
  const typed = value.trim()
  const pending = isTeamActionUnderWay(rename)
  const changed = typed !== "" && typed !== self.name
  // Sent already, and not known to be saved: Retry sends it, not a second change.
  const unsure = rename?.status === "sent-but-unconfirmed" && rename.input.name === typed
  // What was sent is the name now, and nothing was typed since: the field
  // follows the record again.
  const saved = rename?.status === "confirmed" && draft === rename.input.name && draft === self.name
  useEffect(() => {
    if (saved) clear()
  }, [saved, clear])
  return (
    <form
      aria-label="Your name"
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault()
        if (changed && !pending && !unsure && unavailable === undefined) onRename(typed)
      }}
    >
      <Label htmlFor={id}>Your name</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          className="w-64"
          value={value}
          maxLength={200}
          autoComplete="off"
          aria-describedby={`${id}-help`}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <Button
          type="submit"
          disabled={!changed || pending || unsure || unavailable !== undefined}
          focusableWhenDisabled
          title={unavailable}
        >
          {pending ? "Saving…" : "Save"}
        </Button>
        <p role="status" className="text-xs text-muted-foreground">
          {pending || unsure
            ? null
            : changed
              ? "Not saved yet."
              : rename?.status === "confirmed"
                ? "Saved."
                : null}
        </p>
      </div>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        Your entries and reviews show it, those written before too.
      </p>
      {rename === undefined || pending ? null : (
        <TeamActionLine
          action={rename}
          name={teamActionName(rename, names)}
          shown={teamRecordShows(rename, names, self.id, 0)}
          unavailable={unavailable}
          onRetry={onRetry}
          onDismiss={onDismiss}
        />
      )}
    </form>
  )
}

/**
 * Settings, Coordinator (team-coordinator 0008): which Coordinator this
 * machine uses, joining a team's or leaving it, and the engineer's own name.
 * Joining and leaving go through the desktop's main process, which loads the
 * page anew once the machine has moved; what went wrong is kept while the page
 * is open, since the code may be used up.
 */
export function CoordinatorSection({
  address,
  joined,
  connection,
  self,
  rename,
  names,
  onRename,
  onRetry,
  onDismiss,
  unavailable,
  move,
  working
}: CoordinatorSectionProps) {
  const id = useId()
  const [state, setState] = useDraft<MoveState>("coordinator:move", undefined)
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const confirm = useRef<HTMLDivElement>(null)
  const busy = state !== undefined && state.status !== "failed"
  useLayoutEffect(() => {
    if (open && joined) confirm.current?.focus()
  }, [open, joined])
  const close = () => {
    setOpen(false)
    requestAnimationFrame(() => opener.current?.focus())
  }
  const run = async (
    kind: "join" | "leave",
    send: () => Promise<CoordinatorMoveOutcome<unknown>>
  ): Promise<boolean> => {
    setState({ status: kind === "join" ? "joining" : "leaving" })
    // A call that broke off says nothing of what it did.
    const outcome = await send().catch(() => ({ status: "unconfirmed" }) as const)
    const problem = moveProblem(kind, outcome)
    setState(problem === undefined ? { status: "moved" } : { status: "failed", problem })
    return usesCode(outcome)
  }
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          Coordinator
        </h2>
        <p className="text-sm wrap-anywhere">
          {joined ? (
            <>
              This machine uses your team's Workstream Coordinator, at{" "}
              <span className="font-mono text-xs">{address}</span>.
            </>
          ) : (
            "This machine uses its own Workstream Coordinator."
          )}
        </p>
        <p
          className={
            connection.status === "revoked"
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {connectionText(connection)}
        </p>
      </div>
      {self === undefined ? null : (
        <NameForm
          self={self}
          rename={rename}
          names={names}
          onRename={onRename}
          onRetry={onRetry}
          onDismiss={onDismiss}
          unavailable={unavailable}
        />
      )}
      {move === undefined ? null : (
        <div className="flex flex-col gap-2">
          {state?.status === "failed" ? (
            <Alert variant="destructive">
              <AlertDescription>{state.problem}</AlertDescription>
            </Alert>
          ) : null}
          {state?.status === "moved" ? (
            <p role="status" className="text-xs text-muted-foreground">
              Done. Loading the workstreams of the Coordinator this machine uses now…
            </p>
          ) : null}
          {open && !joined ? (
            <JoinForm
              working={working}
              busy={busy}
              onJoin={(input) => run("join", () => move.onJoin(input))}
              onCancel={close}
            />
          ) : open ? (
            <div
              ref={confirm}
              tabIndex={-1}
              role="group"
              aria-label="Leave the team"
              className="flex flex-col gap-2 rounded-md border p-3 text-sm outline-none"
            >
              <p>
                This machine goes back to its own Coordinator and the workstreams kept there. The
                team keeps what you wrote and your sessions' transcripts.
              </p>
              <p>
                To join again you need a new code, and this machine is then a new one to the team:
                its agents cannot write for the sessions they had there. An admin can revoke the old
                one. {cutsOff(working)}
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  focusableWhenDisabled
                  onClick={() => void run("leave", move.onLeave)}
                >
                  {busy ? "Leaving…" : "Leave the team"}
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
                  Stay
                </Button>
              </div>
            </div>
          ) : (
            <div>
              <Button
                ref={opener}
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                focusableWhenDisabled
                onClick={() => setOpen(true)}
              >
                {state?.status === "joining"
                  ? "Joining…"
                  : state?.status === "leaving"
                    ? "Leaving…"
                    : joined
                      ? "Leave the team…"
                      : "Join a team Coordinator…"}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
