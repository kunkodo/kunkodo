# Kunkodo

**Flow:** Application

Kunkodo is Esperanto for "co-code": _kun_ (with) + _kodo_ (code).

## Summary

Kunkodo is an app where a team of engineers, their coding agents, and each
other's agents work in the same space, keeping a durable record of how an
application got built.

Existing tools are either single-user cockpits or pools of company-owned agents.
Kunkodo models an agent that belongs to a person, runs on that person's machine
under their own login, and works alongside teammates and their agents. The
engineers still own the work their agents do.

It has three components:

- **Agent Manager.** One per engineer, on each of their machines. It manages
  that engineer's agent sessions using the coding-agent CLIs already installed
  there.
- **Workstream Coordinator.** Holds workstreams, the decisions agents made, the
  event bus and the workflow library. One per engineer when working alone,
  shared by a team.
- **Clients.** A chat-first app for desktop and web, and a small phone app.

## Confirmed decisions

Each item was confirmed by the project's author; quotes are theirs.

### Product

- **The core idea.** "an app that enables engineers to collaborate with each
  other, their agents, and each others' agents, all in the same space", with the
  aim of "creating a space to connect and record how an application got built".
- **One integrated experience that hosts agent sessions.** "I also don't love
  splitting the UX across multiple apps like that, I'd rather it all be one
  integrated experience."
- **Chat is the fundamental primitive.** "You should be able to use this tool to
  just spin up chats and talk to your agent, and all of the other stuff gets
  layered on."
- **It keeps a record of work.** "We both want to be able to review what an
  agent did and give the agents a way to share what happened with each other."
- **Three components are built:** "the runtime that manages the agents, the hub
  that manages the workstreams, and the UI".
- **The components are named Agent Manager and Workstream Coordinator.**
  "'Workstream Coordinator' feels good, actually. Let's go with that". Quotes in
  this document that say "runtime" and "hub" predate the names and mean the
  Agent Manager and the Workstream Coordinator.
- **Working alone is the single-player mode of the same product:** a local
  workstream, decisions and the checker for one engineer, with chat on top.
  "Yeah, I can dig this."
- **Value must not require learning a complex configuration language.** "we
  cannot require understanding a complex configuration language to get value out
  of the tool."
- **We do not own the code forge.** Owning it "starts to become a _really_ big
  surface". Kunkodo links to forges instead.

### Workstreams

- **A workstream is a record of one piece of work** with an append-only log. It
  ties together sessions, entries and links to external items.
- **A workstream can originate work.** "Issues/PRs, etc. aren't required to be
  created but can be tied back to the workstream after the fact."
- **A workstream can exist without a chat.** "I'd like to be able to create
  title + brief workstreams to execute on later without needing to spin up a
  whole issue". "Anything more heavyweight and you should use a dedicated tool."
- **A workstream has no single owner.** "workstreams don't have a single
  'owner'."
- **Three ways to start a chat.** "New chat creates a new workstream (default)",
  "New chat attaches to existing workstream", "New chat run independently with
  no workstream (can be attached later)".
- **A session belongs to at most one workstream at a time.** It can be moved,
  but it is never in two at once. "Confirmed."
- **Stage and activity are separate.** Stage is backlog, active or done.
  Activity is derived while active: working, needs input or idle. "Yes this
  makes sense."
- **Starting a session moves a workstream to active**, from backlog or from
  done. Moving to done is manual: "What if we just required it to be set
  manually and backlogged the auto-complete rules?"
- **Sessions, entries and requests are three different things.** Sessions are
  objects attached to a workstream. Entries are deliberate records (note,
  report, decision, review) plus Agent Manager-derived ones (finding, pointer,
  handoff), each referencing its session and turn. Requests (permission prompt,
  workflow gate, the agent's ask-question tool) are open items on a session or
  workflow run. "Yes, this makes sense."
- **Entries are immutable; a later entry supersedes and is linked.** "if an
  entry is corrected later, the UI displays it and it's indicated to the agent."
- **The transcript is attached to the workstream**, which enables audit and
  experiments with agent design. "attaching the transcript would be part of the
  workstream."
- **Teammates see the whole run and transcript.** "teammates can see the whole
  thing."
- **There is no question entry.** A question for someone other than the
  session's user is posted in an external tool, "e.g. as a comment on Jira or a
  message on Slack."

### Decisions and review

- **Agents report what they accomplished and what they decided, for engineers to
  review.** "what they've accomplished and what decisions they made & why, which
  engineers can review to validate the logic."
- **A decision is a first-class entry with a designed review experience.** "Love
  the idea of making this first-class, and a good UX for the decision review
  process."
- **Anatomy.** The agent writes the choice, the options rejected and a short
  rationale; the Agent Manager attaches commits, diff hunks, test runs and the
  transcript span. "This sounds good."
- **A decision links to the work it concerns**, so a teammate can flag it during
  code review. "a decision should have a link to a specific PR or chunk of
  work".
- **Authority has three values**: instructed, externally informed, and the
  agent's own call, "with 'externally informed' being subdivided" by how far the
  source is trusted.
- **Statuses are declared, approved, disputed, superseded and stale.**
- **One supersede mechanism resolves decisions, for people and agents alike.**
  Anyone replaces a decision with a new one, linked both ways, with the author
  recorded. A person's superseding decision is born approved and wakes the
  agent, which decides the follow-up. An agent's is born declared and reviewed
  like any other. An agent never approves. Dispute is a challenge that wakes the
  agent and resolves by approval or supersede. "Confirmed, love this."
- **The purpose of review** is to decide which decisions ask for a person's
  attention and which are only recorded. "Purpose is accurate".
- **Needs review is a flag beside the status.** The agent, the checker or a
  person sets it. Flags surface as one inbox item per checked turn, and the flag
  clears when a person acts. "Yes".
  [Decision-review 0025](../workstreams/decision-review/entries/0025-decision-checks-follow-turns.md)
- **An independent checker runs at the end of each agent turn that wrote
  decisions.** It is a separate headless session on the run owner's login with
  read-only tools. It uses the diff and the tool log as evidence and writes
  findings as corroborated, declared but unsupported, or undeclared but
  detected. "the model/runtime can be configured".
  [Decision-review 0025](../workstreams/decision-review/entries/0025-decision-checks-follow-turns.md)
- **Rules such as "always show me new dependencies" are checker configuration.**
- **The run owner pays for the check.** A reviewer's own agent checking
  independently runs on the reviewer's login.
- **Whether approval gates later work is configurable through the workflow.**
  "you could have the agent build, present its decisions for review/approval
  before moving on to the actual PR stage."

### Inbox and requests

- **Permission prompts and secret requests are owner-only; everything else can
  be delegated.** "Yes".
- **Delegation happens through the Workstream Coordinator or an external tool**,
  not by a teammate answering in my inbox. The model case: the agent posts a
  question on the Jira ticket, the product manager replies there, "The event
  flows through the hub, lands back on the agent to review, and once it has
  confirmed the question is answered, it proceeds."
- **External signals on linked items reach workflows only**, not the inbox.
  "Only reach workflows."

### Agent Manager

- **One Agent Manager per engineer, on their own machines, with the installed
  CLIs.** "running off the installed Claude, Codex, etc. installations so I can
  run the agent from anywhere."
- **Nobody else dispatches onto an engineer's Agent Manager.** "I wouldn't allow
  an admin to dispatch work onto an engineer's machine this way."
- **Native drivers for Claude and Codex**, with ACP for other agents later and
  as a fallback. The internal session interface follows ACP v2's lifecycle. "We
  will start with just Codex & Claude".
- **Agents shut down when idle and resume on demand.** A Agent Manager upgrade
  drains running turns first. After a restart the Agent Manager tells the
  session, "giving it enough context to know it restarted and may have lost
  work."
- **A worktree per session by default; a shared checkout is optional.**
- **Diff review, terminals and browser preview are in the app.** "Yes, all of
  these are available in the app."
- **Terminals attach to the chat thread.** They are shell tabs the engineer
  drives, opened in the session's working folder. "it's attached to the chat
  thread, and you can create multiple of them."
- **The agent can read output from those terminals.** "yes, I like that idea."
- **Same-owner agents can dispatch and message each other.** An agent may
  dispatch and message child sessions of the same owner, on any of that owner's
  machines; a child attaches to its parent's workstream by default. Different
  engineers' agents interact only through the workstream. "All of this sounds
  great."
- **The Agent Manager records external actions automatically from the tool
  log**, and an MCP tool lets the agent add a note. "I like this a lot, let's
  include that."
- **The desktop app can install the Agent Manager on a remote machine**, and
  manual install paths exist as well. "there are likely to be multiple
  installation paths for people, so we'll need manual steps available too."
- **Remote access is part of the app**; the agent vendors' own remote control is
  not used. "that's going to be part of our app."

### Workstream Coordinator and topology

- **One Workstream Coordinator per engineer when working alone; a shared
  Workstream Coordinator for a team.** The desktop app bootstraps a Agent
  Manager and a Workstream Coordinator. Further machines get the Agent Manager
  only, with an offer to move the Workstream Coordinator to an always-on
  machine. A team forms by importing workstreams into a shared Workstream
  Coordinator.
- **The Workstream Coordinator holds the canonical log.** "Runtimes should cache
  and sync down the latest but their local version isn't canonical."
- **No mesh between engineers.** Each engineer manages their own machines
  running their own subscriptions, and all connect to one Workstream
  Coordinator. "The hub itself is never really federated".
- **Clients drive their own Agent Managers, and the Workstream Coordinator never
  commands a Agent Manager.** Agents, Agent Managers and clients call into the
  Workstream Coordinator. The only thing that flows from Workstream Coordinator
  to Agent Manager is data the Agent Manager asked for. "Yeah, I think this
  makes sense."
- **Events reach a Agent Manager over a connection the Agent Manager holds open
  to the Workstream Coordinator**, with a cursor so a reconnect or a poll
  fetches whatever was missed.
- **The Workstream Coordinator stores subscriptions and routes each event to a
  Agent Manager; the Agent Manager delivers it to the session or workflow.**
  Agents, workflows and people can all register a subscription. "This all
  tracks, confirmed."
- **Agents reach the Workstream Coordinator through the Agent Manager's MCP
  server**, which stamps the session identity and forwards with the Agent
  Manager's credentials. The Workstream Coordinator has no MCP server of its own
  at first.
- **Several Workstream Coordinators consolidate into one by importing whole
  workstreams.** Records keep globally unique ids, a workstream moves whole, and
  duplicate workstreams stay separate.
- **A shared team agent is just another enrolled Agent Manager.** "Just another
  runtime keeps things simple."
- **Reachability leans on Tailscale.** "All of these apps lean on Tailscale, so
  I would also lean on that tool."
- **The Agent Manager serves the full web app.**

### Workflows

- **People build workflows on workstream events.** "We can definitely allow
  people to build workflows around what they want their agents do in response to
  these events".
- **A workflow is one definition stored as data**, authored mainly by chat and
  edited as a vertical step list, with one-way conversion to code and a run view
  on the same list. There is no free canvas. "Confirmed".
- **Control flow stays in the engine:** branches test a step's typed result,
  every loop has a cap, and gates name who can answer and when they expire.
- **Definitions live in the Workstream Coordinator library**, are enabled on a
  Agent Manager by its owner, and are pinned to a version with updates accepted
  by the owner. Workflows run on Agent Managers. "Yes".
- **The library ships empty.** "Empty library to start."

### Integrations

- **GitHub, Gitea and Jira.** "I'm going to start by building the integrations I
  use, because those will be easiest."
- **An external item is a link with metadata, not a sync.** "a mere link with
  metdata rather anything resembling full sync." Agents talk to the external
  system directly: "The agent can connect to Jira's MCP directly."
- **External state is not projected onto the workstream.** "the workstream
  itself is merely a coordination layer. The workflow is what's responsible for
  determining the state."
- **Writes to external systems are defined by the workflow**, which "can say
  'move linked ticket to X status'".
- **Writes are made as the engineer whose Agent Manager did the work.** "the
  engineers still own the work that their agents do, so the questions are posted
  as that engineer (maybe there's some note like 'Posted by X model on behalf of
  Y user' included".
- **The Workstream Coordinator caches a linked item's metadata and takes
  webhooks from linked systems.**
- **External sources carry a trust level**, defaulting by who can write there,
  with forge roles vouching for maintainers and collaborators on public repos. A
  decision resting on an untrusted reply is always flagged.
- **An external reply satisfies a gate only when it comes from a source the
  forge vouches for;** otherwise it only answers a question. "Yeah, only if
  vouched for."

### Stack and clients

- **TypeScript for every component.** "I think we should just say TS all the way
  down and call it a day."
- **React for the views.** "let's just stick with React. Tried-and-true."
- **Two UI codebases.** React for web and desktop (Electron), and a small
  separate Expo phone app sharing the client layer. react-native-web is ruled
  out.
- **The phone client is slim:** approvals and reading, not building. "You're not
  going to be able to build workflows on your phone for sure".

### How the work is organised

- **Flow is "Application", and the work is broken into epics**, in dependency
  order: (0) repository structure and tech choices, including the spikes; (1)
  Agent Manager core; (2) client; (3) Workstream Coordinator core; (4)
  decisions, checker, review and inbox; (5) events and integrations; (6)
  workflows; (7) team Workstream Coordinator; (8) phone app. After epics 1 to 3
  the product is built inside itself; after epic 5 the development workflow
  moves onto it.
- **The repository is on GitHub.**

## Backlog

Accepted for later, not part of the first design:

- Sub-workstreams and a work graph of typed links between workstreams.
- Automatic completion rules for workstreams.
- Memory.
- Plugins. "can't be defined up front until we know the foundation we're
  building on."
- Dev containers and VMs as session isolation.
- Moving a session between machines.
- A hosted web page for managing sessions from anywhere, and a relay of our own.
- A GitHub Action that will "check if all of the decisions against a PR are
  approved, and fails if any of them are open."
- Support for agents that do not run under the Kunkodo Agent Manager, through an
  MCP server on the Workstream Coordinator generated from the same tool
  definitions.
- A library of ready-made workflows "users can pluck off the shelf & modify."
- More integrations beyond GitHub, Gitea and Jira.

## Open questions

- **Runs caused by a teammate's event.** The canonical case: "engineer assigns
  PR to another for review, should it trigger a review workflow?" Deferred until
  the feature is built.
- **What may a plugin do, and how is it trusted?** Deferred with plugins.
- **How writes are attributed on a shared team Agent Manager**, which has no
  single engineer behind it.
- **How development runs before the product can host itself.** "we need to
  design a workflow live to some extent."

For the spikes in epic 0:

- **Effect versus alternatives** for the Agent Manager, the Workstream
  Coordinator and the client layer below the views. The list of alternatives
  still needs research.
- **The durable workflow engine:** `effect/workflow` in single-runner mode,
  DBOS, Vercel's workflow primitive, and others.
- **A UI stress test and phone approvals.**
- **Driving Claude Code headlessly on a subscription login.** Anthropic's docs
  say `--bare` will become the default for `claude -p`, and bare mode does not
  use the subscription login. Whether to drive the CLI directly or through the
  Agent SDK bears on this.

Also not yet done: no trademark registry has been searched for the name.

## Out of scope

- **Owning a code forge**, and integrations with agent-native forges. They will
  be considered "if/when we get requests for them."
- **A client signed in to several Workstream Coordinators at once.**
- **Taking workstreams out of a shared Workstream Coordinator.** "If you're at
  work and you contribute a workstream to your job, then you leave that job, you
  don't really get to take the workstream with you."
- **A free-form workflow canvas.**
- **Claims or leases on work.** Sub-workstreams subdivide work instead.
