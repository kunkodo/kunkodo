import { desktopOrigin } from "@kunkodo/protocol"
import { readFile, realpath } from "node:fs/promises"
import { extname, join, normalize, sep } from "node:path"

/**
 * The page's own scheme (client decision 0002): the window loads
 * `kunkodo://app/`, so its requests and WebSockets send `Origin:
 * kunkodo://app`, which the Agent Manager lets in. It is registered as
 * standard, so that it has an origin at all (otherwise Chromium sends `null`),
 * and as secure, so that the page is a secure context with Web Crypto, which
 * the proof of access needs (client decision 0012). Never `file://`: every
 * local page shares that origin.
 */
export const appScheme = "kunkodo"
export const appHost = "app"
export const appUrl = `${desktopOrigin}/`

/** For `protocol.registerSchemesAsPrivileged`, before the app is ready. */
export const appSchemePrivileges = {
  scheme: appScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true }
} as const

/**
 * What the page may load and connect to. It runs only its own scripts and
 * styles, and talks to nothing but the Agent Manager on loopback: the request
 * for a challenge over HTTP and the RPC over a WebSocket. `index.html` has
 * the same policy in a `<meta>` tag, for the development server's page too.
 */
export const pagePolicy = [
  "default-src 'self'",
  "connect-src http://127.0.0.1:* ws://127.0.0.1:*",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ")

/** As a header, it can also keep the page out of frames, which a `<meta>` tag cannot. */
export const contentSecurityPolicy = `${pagePolicy}; frame-ancestors 'none'`

const types: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf"
}

/**
 * The file of the built page that a URL names, or nothing when it names none:
 * another host, a path that climbs out of the page's folder, or one that
 * cannot be decoded. `/` is the page itself.
 */
export const fileFor = (root: string, url: string): string | undefined => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== `${appScheme}:` || parsed.host !== appHost) return undefined
  let path: string
  try {
    path = decodeURIComponent(parsed.pathname)
  } catch {
    return undefined
  }
  if (path.includes("\0") || path.includes("\\")) return undefined
  const relative = normalize(path === "/" || path === "" ? "/index.html" : path).replace(
    /^[/\\]+/,
    ""
  )
  const file = join(root, relative)
  return file.startsWith(root.endsWith(sep) ? root : root + sep) ? file : undefined
}

export type ReadFile = (path: string) => Promise<Uint8Array>
export type RealPath = (path: string) => Promise<string>

/** Whether a path is in a folder, both as the file system resolves them. */
const isInside = (folder: string, path: string) =>
  path.startsWith(folder.endsWith(sep) ? folder : folder + sep)

/**
 * Answers the page's requests from the folder of the built renderer
 * (`protocol.handle`). Only GET and HEAD, only files in that folder, each with
 * its type and the page's policy. Nothing is listed, and nothing is followed
 * out of the folder: a link in it that leads out is not served.
 */
export const serveApp = (root: string, read: ReadFile = readFile, resolve: RealPath = realpath) => {
  const resolvedRoot = resolve(root)
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405 })
    }
    const file = fileFor(root, request.url)
    if (file === undefined) return new Response(null, { status: 404 })
    let body: Uint8Array
    try {
      const real = await resolve(file)
      if (!isInside(await resolvedRoot, real)) return new Response(null, { status: 404 })
      body = await read(real)
    } catch {
      return new Response(null, { status: 404 })
    }
    return new Response(request.method === "HEAD" ? null : new Uint8Array(body), {
      status: 200,
      headers: {
        "Content-Type": types[extname(file).toLowerCase()] ?? "application/octet-stream",
        "Content-Security-Policy": contentSecurityPolicy,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache"
      }
    })
  }
}

/** The port of electron-vite's development server (`electron.vite.config.ts`). */
export const devServerPort = 5173

/**
 * The development server's origin, from the address that electron-vite gives
 * (`ELECTRON_RENDERER_URL`), if it is that server: plain HTTP on loopback, at
 * its fixed port. Anything else is refused: whatever it serves would be the
 * app's page, with the token.
 */
export const devServerOrigin = (address: string | undefined): string | undefined => {
  if (address === undefined) return undefined
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return undefined
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1"
  return url.protocol === "http:" &&
    loopback &&
    url.port === String(devServerPort) &&
    url.username === "" &&
    url.password === ""
    ? url.origin
    : undefined
}

/**
 * In development, the same scheme in front of electron-vite's server, so that
 * the page has the same origin as when built and the Agent Manager needs no
 * other origin allowed. Only paths go to the server, never another host: the
 * target is the server's origin and the path joined as text, never a URL
 * resolved against it (a path that starts with `//` would name another host),
 * and no redirect is followed.
 */
export const proxyApp =
  (origin: string, fetch: (url: string, init: RequestInit) => Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const parsed = new URL(request.url)
    if (parsed.host !== appHost) return new Response(null, { status: 404 })
    const path = parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`
    const target = new URL(`${origin}${path}${parsed.search}`)
    if (target.origin !== origin) return new Response(null, { status: 404 })
    // None of the page's headers: they name its origin and what it fetches,
    // which are for the page's own requests, not for this one.
    let answer: Response
    try {
      answer = await fetch(target.href, { method: request.method, redirect: "error" })
    } catch {
      return new Response(null, { status: 502 })
    }
    // The body comes decoded, so what said how it was encoded no longer holds.
    const headers = new Headers(answer.headers)
    headers.delete("content-encoding")
    headers.delete("content-length")
    return new Response(answer.body, { status: answer.status, headers })
  }

/** Both copies of the page policy admit only the currently joined team address. */
export const allowJoinedCoordinator =
  (serve: (request: Request) => Promise<Response>, joinedUrl: () => string | undefined) =>
  async (request: Request): Promise<Response> => {
    const url = joinedUrl()
    const response = await serve(request)
    if (url === undefined || !(response.headers.get("Content-Type") ?? "").startsWith("text/html"))
      return response

    const sockets = new URL(url)
    sockets.protocol = sockets.protocol === "https:" ? "wss:" : "ws:"
    const original = "connect-src http://127.0.0.1:* ws://127.0.0.1:*"
    const allowed = `${original} ${url} ${sockets.origin}`
    const headers = new Headers(response.headers)
    headers.delete("Content-Length")
    const policy = headers.get("Content-Security-Policy")
    if (policy !== null) headers.set("Content-Security-Policy", policy.replace(original, allowed))
    return new Response(
      request.method === "HEAD" ? null : (await response.text()).replace(original, allowed),
      { status: response.status, headers }
    )
  }
