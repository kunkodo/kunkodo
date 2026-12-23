import {
  canonicalItemUrl,
  type ForgeItemRef,
  isDotSegment,
  jiraWorkflowCommentLink,
  jiraWorkflowCommentMarker,
  type KnownWorkflowWrite,
  workflowMessageCut,
  type StoreError
} from "@kunkodo/protocol"
import type { WriteStep } from "@kunkodo/workflow"
import { Effect, Schema } from "effect"
import { ForgeWritePending, ForgeWriteRefused, type ForgeWriteHttp } from "./ForgeWriteHttp.ts"
import type { WorkflowStateWrite } from "./WorkflowEventOrigin.ts"

type Api = ReturnType<ForgeWriteHttp["Service"]["connect"]>
type Mutation = {
  readonly action: KnownWorkflowWrite
  readonly state?: WorkflowStateWrite
  readonly send: (callbacks: {
    readonly beforeSend: Effect.Effect<void, StoreError | ForgeWriteRefused>
    readonly afterRefusal: Effect.Effect<void, StoreError>
  }) => Effect.Effect<"absent" | undefined, ForgeWriteRefused | ForgeWritePending | StoreError>
}
export type ApplyWrite = (
  identity: string,
  verify: (action: KnownWorkflowWrite) => Effect.Effect<boolean, ForgeWriteRefused>,
  plan: Effect.Effect<Mutation | undefined, ForgeWriteRefused>
) => Effect.Effect<void, ForgeWriteRefused | ForgeWritePending | StoreError>

const refused = (message: string) => new ForgeWriteRefused({ message })
const maxPages = 200
// Allow for timestamp precision and for small differences between the clocks.
const startOfComments = (startedAt: number) => Math.max(0, startedAt - 120_000)
const footer = "Posted by the Kunkodo workflow on the engineer's behalf."
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const textOfComment = (
  source: string,
  marker: string,
  action: Extract<WriteStep["action"], { type: "comment" }>
) => {
  if (action.text !== undefined) return action.text
  const text = source.toWellFormed().replaceAll("\0", "\uFFFD").trim()
  const bound = 30_000 - marker.length - footer.length - 4
  return text.length <= bound
    ? text
    : text.slice(0, bound - workflowMessageCut.length).toWellFormed() + workflowMessageCut
}

const ForgeComment = Schema.Struct({ body: Schema.String })
const Label = Schema.Struct({ name: Schema.String, id: Schema.Int })
const ForgeState = Schema.Struct({
  state: Schema.Literals(["open", "closed"]),
  merged: Schema.optionalKey(Schema.Boolean),
  pull_request: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        merged: Schema.optionalKey(Schema.Boolean)
      })
    )
  )
})

const forgeComments = Effect.fn("WorkflowWriteActions.forgeComments")(function* (
  api: Api,
  path: string,
  since: number,
  marker: string,
  github: boolean
) {
  const start = encodeURIComponent(new Date(startOfComments(since)).toISOString())
  if (!github) {
    // Gitea's per-issue comments endpoint returns its whole filtered list.
    const list = yield* api.get(`${path}/comments?since=${start}`, Schema.Array(ForgeComment))
    return list.some(({ body }) => body.startsWith(`${marker}\n`))
  }
  for (let page = 1; page <= maxPages; page++) {
    const list = yield* api.get(
      `${path}/comments?since=${start}&per_page=100&page=${page}`,
      Schema.Array(ForgeComment)
    )
    if (list.some(({ body }) => body.startsWith(`${marker}\n`))) return true
    if (list.length < 100) return false
  }
  return yield* refused("Kunkodo could not check all the comments since this run began.")
})

const readLabels = Effect.fn("WorkflowWriteActions.readLabels")(function* (
  api: Api,
  path: string,
  pageSize: string
) {
  const labels: Array<typeof Label.Type> = []
  const ids = new Set<number>()
  for (let page = 1; page <= maxPages; page++) {
    const list = yield* api.get(`${path}/labels?${pageSize}&page=${page}`, Schema.Array(Label))
    for (const label of list) {
      if (ids.has(label.id))
        return yield* refused("Kunkodo could not read a complete list of labels.")
      ids.add(label.id)
      labels.push(label)
    }
    if (list.length === 0 || (pageSize === "per_page=100" && list.length < 100)) return labels
  }
  return yield* refused("Kunkodo could not read a complete list of labels.")
})

export const writeForge = Effect.fn("WorkflowWriteActions.writeForge")(function* (
  api: Api,
  item: ForgeItemRef,
  step: WriteStep,
  comment: string | undefined,
  marker: string,
  since: number,
  apply: ApplyWrite
) {
  const {
    forge: { repo, number, provider }
  } = item
  const root = `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`
  const issue = `${root}/issues/${number}`
  const github = provider === "github"
  const { action } = step
  switch (action.type) {
    case "comment": {
      const exists = forgeComments(api, issue, since, marker, github)
      yield* apply(
        "comment",
        () => exists,
        Effect.gen(function* () {
          if (yield* exists) return undefined
          const text = textOfComment(comment ?? "", marker, action)
          if (text.trim() === "")
            return yield* refused("There is no text to post for this workflow comment.")
          return {
            action: { type: "commented" },
            send: (callbacks) =>
              api
                .request(
                  "POST",
                  `${issue}/comments`,
                  { body: `${marker}\n\n${text}\n\n${footer}` },
                  callbacks
                )
                .pipe(Effect.as(undefined))
          }
        })
      )
      return
    }
    case "state": {
      // Gitea's issue PATCH also edits pull requests. Its pulls PATCH needs repository scope.
      const path = github && item.kind === "pull-request" ? `${root}/pulls/${number}` : issue
      const state = action.state
      const read = api.get(path, ForgeState)
      yield* apply(
        "state",
        () => read.pipe(Effect.map((current) => current.state === state)),
        Effect.gen(function* () {
          const current = yield* read
          if (current.state === state) return undefined
          if (current.merged || current.pull_request?.merged)
            return yield* refused("This pull request was already merged.")
          return {
            action: { type: state === "closed" ? "closed" : "reopened" },
            state: { itemUrl: canonicalItemUrl(item.url), state },
            send: (callbacks) =>
              api.request("PATCH", path, { state }, callbacks).pipe(Effect.as(undefined))
          }
        })
      )
      return
    }
    case "labels": {
      // Before any request: a URL drops such a segment, encoded or not, and
      // would name all of the item's labels instead.
      const unnamed = [...(action.add ?? []), ...(action.remove ?? [])].find(isDotSegment)
      if (unnamed !== undefined)
        return yield* refused(
          `Kunkodo cannot change a label named "${unnamed}": an address cannot carry it.`
        )
      const read = github
        ? readLabels(api, issue, "per_page=100")
        : api.get(`${issue}/labels`, Schema.Array(Label))
      const currentlyHas = (name: string, labels: ReadonlyArray<typeof Label.Type>) =>
        labels.some((label) => same(label.name, name))
      if (action.add !== undefined) {
        const wanted = action.add
        yield* apply(
          "add-labels",
          (write) =>
            read.pipe(
              Effect.map(
                (labels) =>
                  write.type === "labels_changed" &&
                  write.added.every((name) => currentlyHas(name, labels))
              )
            ),
          Effect.gen(function* () {
            const labels = yield* read
            const added = wanted.filter((name) => !currentlyHas(name, labels))
            if (added.length === 0) return undefined
            const ids: number[] = []
            if (!github) {
              // Gitea silently drops unknown names from an add. Resolve them all
              // before making the mutation.
              const available = yield* readLabels(api, root, "limit=50")
              for (const name of added) {
                const found = available.find((candidate) => same(candidate.name, name))
                if (found === undefined)
                  return yield* refused(`Gitea could not find label "${name}" in this repository.`)
                ids.push(found.id)
              }
            }
            return {
              action: { type: "labels_changed", added, removed: [] },
              send: (callbacks) =>
                api
                  .request("POST", `${issue}/labels`, { labels: github ? added : ids }, callbacks)
                  .pipe(Effect.as(undefined))
            }
          })
        )
      }
      for (const [index, name] of (action.remove ?? []).entries()) {
        const absent = read.pipe(Effect.map((labels) => !currentlyHas(name, labels)))
        yield* apply(
          `remove-label-${index}`,
          () => absent,
          Effect.gen(function* () {
            const label = (yield* read).find((candidate) => same(candidate.name, name))
            if (label === undefined) return undefined
            const endpoint = `${issue}/labels/${github ? encodeURIComponent(label.name) : label.id}`
            return {
              action: { type: "labels_changed", added: [], removed: [label.name] },
              send: (callbacks) =>
                Effect.gen(function* () {
                  const response = yield* api.request("DELETE", endpoint, undefined, {
                    ...callbacks,
                    allowMissing: github
                  })
                  if (response.status !== 404) return undefined
                  // The item may also have disappeared. Confirm the label alone is absent.
                  if (yield* absent) return "absent"
                  return yield* refused("GitHub could not remove the label from this item.")
                })
            }
          })
        )
      }
      return
    }
    case "jira_transition":
      return yield* refused("A Jira transition needs a Jira issue.")
  }
})

const JiraStatus = Schema.Struct({
  name: Schema.String,
  statusCategory: Schema.Struct({ key: Schema.String })
})
const JiraIssue = Schema.Struct({ fields: Schema.Struct({ status: JiraStatus }) })
const Transitions = Schema.Struct({
  transitions: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      to: JiraStatus,
      hasScreen: Schema.optionalKey(Schema.Boolean),
      isAvailable: Schema.optionalKey(Schema.Boolean),
      fields: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            required: Schema.Boolean
          })
        )
      )
    })
  )
})
const JiraCommentPage = Schema.Struct({
  startAt: Schema.Natural,
  total: Schema.Natural,
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      created: Schema.String,
      body: Schema.Unknown
    })
  )
})
const JiraFirstNode = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({
      content: Schema.optionalKey(Schema.Array(Schema.Unknown))
    })
  )
})

const jiraComments = Effect.fn("WorkflowWriteActions.jiraComments")(function* (
  api: Api,
  path: string,
  since: number,
  marker: string
) {
  const seen = new Set<string>()
  let offset = 0
  let total: number | undefined
  for (let page = 0; page < maxPages; page++) {
    const list = yield* api.get(
      `${path}/comment?orderBy=-created&maxResults=100&startAt=${offset}`,
      JiraCommentPage
    )
    if (
      list.startAt !== offset ||
      (total !== undefined && list.total !== total) ||
      offset + list.comments.length > list.total
    )
      return yield* refused("Kunkodo could not read a complete page of Jira comments.")
    total = list.total
    for (const comment of list.comments) {
      if (seen.has(comment.id))
        return yield* refused("Kunkodo could not read a complete page of Jira comments.")
      seen.add(comment.id)
      if (
        Schema.is(JiraFirstNode)(comment.body) &&
        jiraWorkflowCommentMarker(comment.body.content[0]?.content?.[0]) === marker
      )
        return true
      if (Date.parse(comment.created) < startOfComments(since)) return false
    }
    offset += list.comments.length
    if (offset === total) return false
    if (list.comments.length === 0)
      return yield* refused("Kunkodo could not read a complete page of Jira comments.")
  }
  return yield* refused("Kunkodo could not check all the Jira comments since this run began.")
})

const adfText = (text: string) => ({ type: "text", text })
const paragraph = (text: string) => ({
  type: "paragraph",
  content: text === "" ? [] : [adfText(text)]
})

const jiraComment = (item: string, marker: string, text: string) => ({
  type: "doc",
  version: 1,
  content: [
    {
      type: "paragraph",
      content: [
        {
          ...adfText("\u200B"),
          marks: [{ type: "link", attrs: { href: jiraWorkflowCommentLink(item, marker) } }]
        },
        ...paragraph(text.split(/\r?\n/, 1)[0] ?? "").content
      ]
    },
    ...text.split(/\r?\n/).slice(1).map(paragraph),
    paragraph(""),
    paragraph(footer)
  ]
})

export const writeJira = Effect.fn("WorkflowWriteActions.writeJira")(function* (
  api: Api,
  item: ForgeItemRef,
  step: WriteStep,
  comment: string | undefined,
  marker: string,
  since: number,
  apply: ApplyWrite
) {
  const path = `/rest/api/3/issue/${encodeURIComponent(`${item.forge.repo}-${item.forge.number}`)}`
  const { action } = step
  if (action.type === "comment") {
    const exists = jiraComments(api, path, since, marker)
    yield* apply(
      "comment",
      () => exists,
      Effect.gen(function* () {
        if (yield* exists) return undefined
        const text = textOfComment(comment ?? "", marker, action)
        if (text.trim() === "")
          return yield* refused("There is no text to post for this workflow comment.")
        return {
          action: { type: "commented" },
          send: (callbacks) =>
            api
              .request(
                "POST",
                `${path}/comment`,
                { body: jiraComment(item.url, marker, text) },
                callbacks
              )
              .pipe(Effect.as(undefined))
        }
      })
    )
    return
  }
  if (action.type !== "jira_transition")
    return yield* refused("Jira needs a transition by its destination status.")
  const status = action.status
  const read = api.get(`${path}?fields=status`, JiraIssue)
  const verify = read.pipe(Effect.map(({ fields }) => same(fields.status.name, status)))
  yield* apply(
    "transition",
    () => verify,
    Effect.gen(function* () {
      if (yield* verify) return undefined
      const { transitions } = yield* api.get(
        `${path}/transitions?expand=transitions.fields`,
        Transitions
      )
      const toStatus = transitions.filter(
        ({ to, isAvailable }) => isAvailable !== false && same(to.name, status)
      )
      const transition = toStatus.find(
        ({ hasScreen, fields }) =>
          (hasScreen !== true || fields !== undefined) &&
          !Object.values(fields ?? {}).some(({ required }) => required)
      )
      if (transition === undefined)
        return yield* refused(
          toStatus.length === 0
            ? `This Jira issue has no available transition to "${status}".`
            : `The Jira transition to "${status}" requires fields on its screen.`
        )
      const { to } = transition
      return {
        action: { type: "transitioned", status: to.name },
        state: {
          itemUrl: canonicalItemUrl(item.url),
          state: to.statusCategory.key === "done" ? "closed" : "open",
          status: to.name
        },
        send: (callbacks) =>
          api
            .request(
              "POST",
              `${path}/transitions`,
              { transition: { id: transition.id } },
              callbacks
            )
            .pipe(Effect.as(undefined))
      }
    })
  )
})
