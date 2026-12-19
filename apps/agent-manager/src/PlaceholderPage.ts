import { HttpRouter, HttpServerResponse } from "effect/http"
import { createHash } from "node:crypto"

/**
 * What the Agent Manager shows a browser (client decision 0002): that it runs,
 * and that the desktop app is its client. Anyone can load it, without the
 * token, so it says nothing of the engineer's work, and it runs nothing.
 */

const style = `
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    font: 16px/1.5 system-ui, sans-serif;
  }
  main {
    max-width: 32rem;
    padding: 2rem;
  }
  h1 {
    font-size: 1.25rem;
  }
`

export const pageHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Kunkodo Agent Manager</title>
    <link rel="icon" href="data:," />
    <style>${style}</style>
  </head>
  <body>
    <main>
      <h1>The Kunkodo Agent Manager is running</h1>
      <p>
        It runs your coding agents on this machine. There is nothing to do on
        this page: open the Kunkodo desktop app to work with your sessions.
      </p>
    </main>
  </body>
</html>
`

/** One of the two paths served without the token (`ConnectionGuard`); the other is the challenge's. */
export const pagePath = "/"

/**
 * The policy for every response. A page of ours loads nothing and runs nothing
 * but its own style, named by its hash, and an empty icon, which keeps the
 * browser from asking for one. It posts nowhere, and no site can put it in a
 * frame.
 */
export const contentSecurityPolicy = [
  "default-src 'none'",
  "img-src data:",
  `style-src 'sha256-${createHash("sha256").update(style).digest("base64")}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ")

export const PlaceholderPage = HttpRouter.add("GET", pagePath, HttpServerResponse.html(pageHtml))
