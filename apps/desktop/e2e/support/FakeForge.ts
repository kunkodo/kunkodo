import { Effect } from "effect"
import { createServer } from "node:http"
import { attempt } from "./BuiltApp.ts"

export const forgeToken = "e2e-forge-token"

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
      new Promise<{ origin: string; change: () => void; close: () => Promise<void> }>(
        (resolve, reject) => {
          let changedAt: string | undefined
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
            if (
              request.method !== "GET" ||
              request.headers.authorization !== `${scheme} ${forgeToken}`
            ) {
              response.writeHead(401).end()
              return
            }
            const closed = changedAt !== undefined
            const state = closed ? "closed" : "open"
            const replies: Record<string, unknown> = {
              "/user": engineer,
              "/api/v1/user": engineer,
              [githubItem]: { title: githubIssue.title, state, closed_by: engineer },
              [`${githubItem}/comments`]: comments(githubIssue.title),
              [giteaItem]: { title: giteaPull.title, state },
              [`${giteaItem}/comments`]: comments(giteaPull.title),
              [giteaPullPath]: {
                title: giteaPull.title,
                state,
                merged: closed,
                merged_by: engineer,
                head: { sha }
              },
              [`${giteaRepo}/commits/${sha}/status`]: { statuses: [] }
            }
            if (path === `${giteaRepo}/collaborators/maintainer`) response.writeHead(204).end()
            else if (path === `${giteaRepo}/collaborators/visitor`) response.writeHead(404).end()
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
        }
      )
  ),
  (forge) => Effect.promise(forge.close)
)
