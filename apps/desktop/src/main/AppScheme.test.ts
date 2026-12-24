import { describe, expect, it } from "vitest"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  allowJoinedCoordinator,
  contentSecurityPolicy,
  devServerOrigin,
  fileFor,
  pagePolicy,
  proxyApp,
  serveApp
} from "./AppScheme.ts"

const root = "/app/out/renderer"

describe("fileFor", () => {
  it("names the page for the root, and files in the page's folder", () => {
    expect(fileFor(root, "kunkodo://app/")).toBe(`${root}/index.html`)
    expect(fileFor(root, "kunkodo://app")).toBe(`${root}/index.html`)
    expect(fileFor(root, "kunkodo://app/assets/index-1.js?v=1#x")).toBe(`${root}/assets/index-1.js`)
    expect(fileFor(root, "kunkodo://app/assets/a%20b.css")).toBe(`${root}/assets/a b.css`)
  })

  it("names nothing outside the folder, on another host or scheme", () => {
    for (const url of [
      "kunkodo://app/../main/index.js",
      "kunkodo://app/%2e%2e/main/index.js",
      "kunkodo://app/assets/%2e%2e/%2e%2e/%2e%2e/etc/passwd",
      "kunkodo://app/a%5c..%5c..%5cmain",
      "kunkodo://app/a%00.js",
      "kunkodo://app/%E0%A4%A",
      "kunkodo://other/index.html",
      "file:///app/out/renderer/index.html",
      "not a url"
    ]) {
      const file = fileFor(root, url) ?? `${root}/`
      expect({ url, inside: file.startsWith(`${root}/`) && !file.includes("..") }).toEqual({
        url,
        inside: true
      })
    }
    expect(fileFor(root, "kunkodo://other/index.html")).toBeUndefined()
    expect(fileFor(root, "kunkodo://app/a%00.js")).toBeUndefined()
    expect(fileFor(root, "kunkodo://app/a%5c..%5cmain")).toBeUndefined()
  })
})

describe("serveApp", () => {
  const files = new Map([
    [`${root}/index.html`, "<!doctype html>"],
    [`${root}/assets/index.js`, "export {}"]
  ])
  const serve = serveApp(
    root,
    (path) => {
      const text = files.get(path)
      return text === undefined
        ? Promise.reject(new Error("ENOENT"))
        : Promise.resolve(new TextEncoder().encode(text))
    },
    (path) => Promise.resolve(path)
  )

  it("answers a file with its type and the page's policy", async () => {
    const page = await serve(new Request("kunkodo://app/"))
    expect(page.status).toBe(200)
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(page.headers.get("content-security-policy")).toBe(contentSecurityPolicy)
    expect(await page.text()).toBe("<!doctype html>")
    const script = await serve(new Request("kunkodo://app/assets/index.js"))
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
  })

  it("answers 404 for what is not there or not its own, and 405 for anything but reading", async () => {
    expect((await serve(new Request("kunkodo://app/missing.js"))).status).toBe(404)
    expect((await serve(new Request("kunkodo://app/../secret"))).status).toBe(404)
    expect((await serve(new Request("kunkodo://app/", { method: "POST" }))).status).toBe(405)
  })

  it("has the policy of the page's own <meta> tag", () => {
    const html = readFileSync(new URL("../renderer/index.html", import.meta.url), "utf8")
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1]
    expect(meta).toBe(pagePolicy)
  })

  it("lets the page reach the Agent Manager on loopback only", () => {
    expect(contentSecurityPolicy).toContain("connect-src http://127.0.0.1:* ws://127.0.0.1:*")
    expect(contentSecurityPolicy).toContain("default-src 'self'")
    expect(contentSecurityPolicy).not.toContain("unsafe")
  })
})

describe("serveApp on the file system", () => {
  it("serves no file that a link in the folder leads out to", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "kunkodo-scheme-")))
    try {
      const renderer = join(folder, "renderer")
      mkdirSync(join(renderer, "assets"), { recursive: true })
      writeFileSync(join(renderer, "index.html"), "<!doctype html>")
      writeFileSync(join(folder, "secret.txt"), "secret")
      symlinkSync(join(folder, "secret.txt"), join(renderer, "assets", "out.js"))
      symlinkSync(join(renderer, "index.html"), join(renderer, "assets", "in.html"))
      const serve = serveApp(renderer)
      expect(await (await serve(new Request("kunkodo://app/"))).text()).toBe("<!doctype html>")
      expect((await serve(new Request("kunkodo://app/assets/out.js"))).status).toBe(404)
      expect((await serve(new Request("kunkodo://app/assets/in.html"))).status).toBe(200)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})

describe("devServerOrigin", () => {
  it("takes only electron-vite's server: HTTP on loopback, at its port", () => {
    expect(devServerOrigin("http://localhost:5173/")).toBe("http://localhost:5173")
    expect(devServerOrigin("http://127.0.0.1:5173")).toBe("http://127.0.0.1:5173")
    for (const address of [
      undefined,
      "",
      "https://localhost:5173",
      "http://example.com:5173",
      "http://localhost:8080",
      "http://localhost",
      "http://user:pass@localhost:5173",
      "http://localhost.example.com:5173",
      "file:///tmp/index.html"
    ])
      expect({ address, origin: devServerOrigin(address) }).toEqual({ address, origin: undefined })
  })
})

describe("proxyApp", () => {
  it("sends the path to the development server, and nothing for another host", async () => {
    const asked: Array<string> = []
    const proxy = proxyApp("http://localhost:5173", (url) => {
      asked.push(url)
      return Promise.resolve(
        new Response("ok", {
          headers: { "content-type": "text/javascript", "content-length": "2" }
        })
      )
    })
    const answer = await proxy(new Request("kunkodo://app/src/main.tsx?t=1"))
    expect(await answer.text()).toBe("ok")
    expect(answer.headers.get("content-type")).toBe("text/javascript")
    expect(answer.headers.has("content-length")).toBe(false)
    expect((await proxy(new Request("kunkodo://elsewhere/x"))).status).toBe(404)
    expect(asked).toEqual(["http://localhost:5173/src/main.tsx?t=1"])
  })

  it("never leaves the server's origin, and follows no redirect", async () => {
    const asked: Array<{ url: string; redirect: RequestRedirect | undefined }> = []
    const proxy = proxyApp("http://localhost:5173", (url, init) => {
      asked.push({ url, redirect: init.redirect })
      return Promise.resolve(new Response("ok"))
    })
    await proxy(new Request("kunkodo://app//evil.example/x.js"))
    await proxy(new Request("kunkodo://app/%2F%2Fevil.example/x.js"))
    for (const { url, redirect } of asked) {
      expect(new URL(url).origin).toBe("http://localhost:5173")
      expect(redirect).toBe("error")
    }
    const failing = proxyApp("http://localhost:5173", () =>
      Promise.reject(new TypeError("redirect"))
    )
    expect((await failing(new Request("kunkodo://app/moved"))).status).toBe(502)
  })
})

it("adds only the selected Coordinator to the header and meta policies", async () => {
  const page = `<meta http-equiv="Content-Security-Policy" content="${pagePolicy}">`
  const serve = async () =>
    new Response(page, {
      headers: { "Content-Type": "text/html", "Content-Security-Policy": contentSecurityPolicy }
    })
  let selected: string | undefined = "https://team.example:9443"
  const respond = allowJoinedCoordinator(serve, () => selected)
  const request = new Request("https://test.example/")
  const joined = await respond(request)
  const addresses = "https://team.example:9443 wss://team.example:9443"
  expect(joined.headers.get("Content-Security-Policy")).toContain(addresses)
  expect(await joined.text()).toContain(addresses)
  selected = undefined
  const solo = await respond(request)
  expect(solo.headers.get("Content-Security-Policy")).toBe(contentSecurityPolicy)
  expect(await solo.text()).toBe(page)
})
