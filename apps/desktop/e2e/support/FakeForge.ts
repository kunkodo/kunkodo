import { Effect } from "effect"
import { createServer } from "node:http"
import { attempt } from "./BuiltApp.ts"

export const forgeToken = "e2e-forge-token"
export const forgeWriteToken = "e2e-forge-write-token"

export const githubIssue = {
  provider: "github",
  host: "github.com",
  url: "https://github.com/acme/tools/issues/31",
  title: "GitHub issue about sorting",
  state: "Closed",
  event: "Issue closed"
} as const

export const giteaPull = {
  provider: "gitea",
  host: "git.example.test",
  url: "https://git.example.test/acme/tools/pulls/32",
  title: "Gitea pull request for sorting",
  state: "Merged",
  event: "Pull request merged"
} as const

export const commentAuthors = [
  { id: 2, login: "maintainer", association: "COLLABORATOR", badge: "Vouched for" },
  { id: 3, login: "visitor", association: "NONE", badge: "Not vouched for" }
] as const

const engineer = { id: 1, login: "operator" }
const sha = "a".repeat(40)
const githubRepo = "/repos/acme/tools"
const giteaRepo = "/api/v1/repos/acme/tools"
const githubItem = `${githubRepo}/issues/31`
const giteaItem = `${giteaRepo}/issues/32`
const giteaPullPath = `${giteaRepo}/pulls/32`

export const commentBody = (title: string, login: string) => `${login} comments on ${title}.`

/** Both providers' real API paths on one loopback listener. */
export const openFakeForge = Effect.acquireRelease(
  attempt(
    "listen for forge API requests on loopback",
    () =>
      new Promise<{
        origin: string
        change: () => void
        writes: ReadonlyArray<{ method: string; path: string; body: unknown }>
        close: () => Promise<void>
      }>((resolve, reject) => {
        let changedAt: string | undefined
        const writer = { id: 4, login: "writer" }
        const writes: Array<{ method: string; path: string; body: unknown }> = []
        const posted = new Map<
          string,
          Array<{ id: number; user: typeof writer; body: string; created_at: string }>
        >()
        const states = new Map<string, string>()
        const labels = new Map<string, Map<string, number>>()
        const catalog = ["workflow", "reviewed", "old"].map((name, i) => ({ name, id: i + 1 }))
        const readLabels = (path: string) => labels.get(path) ?? new Map<string, number>()
        const stateOf = (path: string) =>
          states.get(path) ?? (changedAt === undefined ? "open" : "closed")
        const comments = (title: string) =>
          changedAt === undefined
            ? []
            : commentAuthors.map(({ id, login, association }) => ({
                id,
                user: { id, login },
                author_association: association,
                body: commentBody(title, login),
                created_at: changedAt
              }))
        const server = createServer((request, response) => {
          const path = request.url?.split("?")[0]
          const scheme = path?.startsWith("/api/v1/") === true ? "token" : "Bearer"
          const token = request.headers.authorization
          const canWrite = token === `${scheme} ${forgeWriteToken}`
          if (
            (!canWrite && (request.method !== "GET" || token !== `${scheme} ${forgeToken}`)) ||
            path === undefined
          ) {
            response.writeHead(401).end()
            return
          }
          if (request.method !== "GET") {
            const chunks: Buffer[] = []
            request.on("data", (chunk: Buffer) => chunks.push(chunk))
            request.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8")
              const body = text === "" ? {} : JSON.parse(text)
              const match = /^(.*\/issues\/\d+)(?:\/(comments|labels)(?:\/(.+))?)?$/.exec(path)
              const item = match?.[1]
              if (item !== githubItem && item !== giteaItem) {
                response.writeHead(404).end()
                return
              }
              const kind = match?.[2]
              const id = match?.[3]
              const method = request.method ?? ""
              let status: number
              if (method === "POST" && kind === "comments" && typeof body.body === "string") {
                const list = posted.get(item) ?? []
                list.push({
                  id: list.length + 100,
                  user: writer,
                  body: body.body,
                  created_at: new Date().toISOString()
                })
                posted.set(item, list)
                status = 201
              } else if (
                method === "PATCH" &&
                kind === undefined &&
                (body.state === "open" || body.state === "closed")
              ) {
                states.set(item, body.state)
                status = 200
              } else if (method === "POST" && kind === "labels" && Array.isArray(body.labels)) {
                const list = readLabels(item)
                for (const label of catalog)
                  if (body.labels.includes(label.name) || body.labels.includes(label.id))
                    list.set(label.name, label.id)
                labels.set(item, list)
                status = 200
              } else if (method === "DELETE" && kind === "labels" && id !== undefined) {
                const list = readLabels(item)
                const label = catalog.find(
                  (candidate) =>
                    candidate.name === decodeURIComponent(id) || String(candidate.id) === id
                )
                status = label !== undefined && list.delete(label.name) ? 204 : 404
              } else {
                response.writeHead(400).end()
                return
              }
              writes.push({ method, path, body })
              response.writeHead(status).end()
            })
            return
          }
          const closed = changedAt !== undefined
          const replies: Record<string, unknown> = {
            "/user": canWrite ? writer : engineer,
            "/api/v1/user": canWrite ? writer : engineer,
            [githubItem]: {
              title: githubIssue.title,
              state: stateOf(githubItem),
              closed_by: engineer
            },
            [`${githubItem}/comments`]: [
              ...comments(githubIssue.title),
              ...(posted.get(githubItem) ?? [])
            ],
            [giteaItem]: { title: giteaPull.title, state: stateOf(giteaItem) },
            [`${giteaItem}/comments`]: [
              ...comments(giteaPull.title),
              ...(posted.get(giteaItem) ?? [])
            ],
            [giteaPullPath]: {
              title: giteaPull.title,
              state: stateOf(giteaItem),
              merged: closed,
              merged_by: engineer,
              head: { sha }
            },
            [`${giteaRepo}/commits/${sha}/status`]: { statuses: [] }
          }
          const page = Number(
            new URL(request.url ?? "/", "http://fake").searchParams.get("page") ?? "1"
          )
          if (path === `${giteaRepo}/labels`) replies[path] = page === 1 ? catalog : []
          if (path === `${githubItem}/labels` || path === `${giteaItem}/labels`)
            replies[path] = [...readLabels(path.slice(0, -7))].map(([name, id]) => ({ name, id }))
          if (path === `${giteaRepo}/collaborators/maintainer`) response.writeHead(204).end()
          else if (
            path === `${giteaRepo}/collaborators/visitor` ||
            path === `${giteaRepo}/collaborators/writer`
          )
            response.writeHead(404).end()
          else if (path !== undefined && Object.hasOwn(replies, path)) {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(replies[path]))
          } else response.writeHead(500).end()
        })
        server.once("error", reject)
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          if (address === null || typeof address === "string") {
            server.close()
            reject(new Error("The fake forge has no TCP address"))
            return
          }
          resolve({
            origin: `http://127.0.0.1:${address.port}`,
            writes,
            change: () => {
              changedAt = new Date().toISOString()
            },
            close: () =>
              new Promise<void>((done) => {
                server.close(() => done())
                server.closeAllConnections()
              })
          })
        })
      })
  ),
  (forge) => Effect.promise(forge.close)
)
