import { HttpRouter, HttpServerResponse } from "effect/http"
import { createHash } from "node:crypto"

/**
 * A public page that says the service is running. The service supplies its
 * own name and copy as static text.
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

export const placeholderHtml = (serviceName: string, description: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Kunkodo ${serviceName}</title>
    <link rel="icon" href="data:," />
    <style>${style}</style>
  </head>
  <body>
    <main>
      <h1>The Kunkodo ${serviceName} is running</h1>
      <p>${description}</p>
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

export const placeholderPage = (html: string) =>
  HttpRouter.add("GET", pagePath, HttpServerResponse.html(html))
