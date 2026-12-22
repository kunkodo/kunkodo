import { Effect } from "effect"
import { createServer } from "node:http"
import { fakeJira } from "../../src/test/FakeJira.ts"

/**
 * The fake Jira site and gateway (`src/test/FakeJira.ts`) on a loopback
 * listener, for the built Coordinator to reach through
 * `KUNKODO_FORGE_LOOPBACK_ORIGINS`: the site's host and `api.atlassian.com`
 * both at its origin. It answers by the wall clock.
 */
export const openFakeJira = Effect.acquireRelease(
  Effect.tryPromise(
    () =>
      new Promise<{
        origin: string
        jira: ReturnType<typeof fakeJira>
        close: () => Promise<void>
      }>((resolve, reject) => {
        const jira = fakeJira()
        const server = createServer((request, response) => {
          const chunks: Array<Buffer> = []
          request.on("data", (chunk: Buffer) => chunks.push(chunk))
          request.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            const said = jira.handle(
              request.method ?? "GET",
              new URL(request.url ?? "/", "http://127.0.0.1"),
              request.headers["authorization"],
              text === "" ? undefined : JSON.parse(text),
              Date.now()
            )
            response.writeHead(said.status, {
              "content-type": "application/json",
              ...said.headers
            })
            response.end(JSON.stringify(said.body))
          })
        })
        server.on("error", reject)
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          if (address === null || typeof address === "string") {
            reject(new Error("The fake Jira has no port"))
            return
          }
          resolve({
            origin: `http://127.0.0.1:${address.port}`,
            jira,
            close: () => new Promise((done) => server.close(() => done()))
          })
        })
      })
  ),
  ({ close }) => Effect.promise(close)
)
