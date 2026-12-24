import { Layer, Schema } from "effect"
import { ForgeWriteFetch } from "../ForgeWriteHttp.ts"

export const writeSecret = "fake-workflow-token"
export const jiraEmail = "writer@example.test"
export const cloudId = "example-cloud"
const issueStatus = (id: string, name: string, key: string) => ({
  id,
  name,
  statusCategory: { key }
})
const open = issueStatus("1", "Open", "new")
const done = issueStatus("2", "Done", "done")

const StateBody = Schema.Struct({ state: Schema.Literals(["open", "closed"]) })
const CommentBody = Schema.Struct({ body: Schema.String })
const AdfBody = Schema.Struct({ body: Schema.JsonObject })
const LabelsBody = Schema.Struct({
  labels: Schema.Array(Schema.Union([Schema.Int, Schema.String]))
})
const TransitionBody = Schema.Struct({ transition: Schema.Struct({ id: Schema.String }) })

const json = (value: unknown, status = 200) => Response.json(value, { status })
const empty = () => new Response(null, { status: 204 })

/** Both forge APIs and Jira's gateway on a fetch that can never reach the network. */
export const fakeForgeWriteProvider = () => {
  let jiraStatus = open
  const state = {
    github: "open",
    gitea: "open",
    requiredField: false,
    jiraAccountRefused: false,
    noTransition: false,
    missing: false,
    forbidden: false,
    lostComment: false,
    hiddenCommentReads: 0,
    removeBeforeDelete: false,
    refusals: [] as Response[]
  }
  const comments = { github: [] as string[], gitea: [] as string[], jira: [] as unknown[] }
  const labels = {
    github: new Map([
      ["keep", 1],
      ["old", 2]
    ]),
    gitea: new Map([
      ["keep", 1],
      ["old", 2]
    ])
  }
  const asked: Array<{ url: URL; method: string; authorization: string | null }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const pathname = url.pathname.toLowerCase()
    const { method } = request
    const authorization = request.headers.get("authorization")
    asked.push({ url, method, authorization })
    if (request.redirect !== "manual") return json({}, 400)
    if (pathname === "/_edge/tenant_info")
      return authorization === null ? json({ cloudId }) : json({}, 400)
    const provider =
      url.hostname === "api.github.com"
        ? "github"
        : url.hostname === "git.example.test"
          ? "gitea"
          : url.hostname === "api.atlassian.com"
            ? "jira"
            : undefined
    const expected =
      provider === "jira"
        ? `Basic ${Buffer.from(`${jiraEmail}:${writeSecret}`).toString("base64")}`
        : `${provider === "github" ? "Bearer" : "token"} ${writeSecret}`
    if (provider === undefined || authorization !== expected) return json({}, 401)
    if (pathname === "/user" || pathname === "/api/v1/user") return json({ login: "writer", id: 4 })
    if (pathname === `/ex/jira/${cloudId}/rest/api/3/myself`)
      return state.jiraAccountRefused
        ? json({}, 403)
        : json({ accountId: "a-1", displayName: "Jira Writer" })

    if (state.missing) return json({}, 404)
    if (method !== "GET" && state.refusals.length !== 0) return state.refusals.shift()!
    if (method !== "GET" && state.forbidden)
      return json({ message: "PRIVATE PROVIDER DETAILS" }, 403)

    if (provider === "jira") {
      const root = `/ex/jira/${cloudId}/rest/api/3/issue/ops-4`
      if (method === "GET" && pathname === root) return json({ fields: { status: jiraStatus } })
      if (pathname === `${root}/transitions`) {
        if (method === "GET") {
          if (url.searchParams.get("expand") !== "transitions.fields") return json({}, 400)
          return json({
            transitions: state.noTransition
              ? []
              : [
                  {
                    id: "21",
                    to: done,
                    hasScreen: state.requiredField,
                    fields: state.requiredField ? { resolution: { required: true } } : {}
                  }
                ]
          })
        }
        if (
          method === "POST" &&
          Schema.decodeUnknownSync(TransitionBody)(await request.json()).transition.id === "21"
        ) {
          jiraStatus = done
          return empty()
        }
      }
      if (pathname === `${root}/comment`) {
        if (method === "POST") {
          const { body } = Schema.decodeUnknownSync(AdfBody)(await request.json())
          comments.jira.push(body)
          if (state.lostComment)
            throw new Error("The fake lost the answer after storing the comment")
          return json({}, 201)
        }
        if (method === "GET" && url.searchParams.get("orderBy") === "-created") {
          const visible = state.hiddenCommentReads-- > 0 ? [] : comments.jira
          return json({
            total: visible.length,
            startAt: 0,
            comments: visible.map((body, index) => ({
              body,
              id: String(index),
              created: new Date(10_000_000).toISOString()
            }))
          })
        }
      }
      return json({}, 404)
    }

    const root = `${provider === "gitea" ? "/api/v1" : ""}/repos/acme/tools`
    const issue = `${root}/issues/31`
    if (method === "GET" && (pathname === issue || pathname === `${root}/pulls/31`))
      return json({ state: state[provider] })
    if (method === "PATCH" && pathname === (provider === "gitea" ? issue : `${root}/pulls/31`)) {
      state[provider] = Schema.decodeUnknownSync(StateBody)(await request.json()).state
      return json({ state: state[provider] })
    }
    if (pathname === `${issue}/comments`) {
      if (method === "POST") {
        const { body } = Schema.decodeUnknownSync(CommentBody)(await request.json())
        comments[provider].push(body)
        if (state.lostComment) {
          state.hiddenCommentReads = 1
          throw new Error("The fake lost the answer after storing the comment")
        }
        return json({}, 201)
      }
      if (method === "GET") {
        if (!url.searchParams.has("since")) return json({}, 400)
        if (state.hiddenCommentReads-- > 0) return json([])
        return json(comments[provider].map((body) => ({ body })))
      }
    }
    if (method === "GET" && pathname === `${root}/labels`)
      return json(url.searchParams.get("page") === "1" ? [{ name: "new", id: 3 }] : [])
    if (pathname === `${issue}/labels`) {
      if (method === "GET") return json([...labels[provider]].map(([name, id]) => ({ name, id })))
      if (method === "POST") {
        const { labels: added } = Schema.decodeUnknownSync(LabelsBody)(await request.json())
        if (added.length !== 1 || added[0] !== (provider === "github" ? "new" : 3))
          return json({}, 400)
        labels[provider].set("new", 3)
        return json([])
      }
    }
    if (
      method === "DELETE" &&
      pathname === `${issue}/labels/${provider === "github" ? "old" : "2"}`
    ) {
      labels[provider].delete("old")
      return state.removeBeforeDelete ? json({}, 404) : empty()
    }
    return json({}, 404)
  }

  return { state, comments, labels, asked, fetcher, layer: Layer.succeed(ForgeWriteFetch, fetcher) }
}
