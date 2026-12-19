import { assert, describe, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { contentSecurityPolicy } from "@kunkodo/local-server"
import { pageHtml } from "./PlaceholderPage.ts"

describe("the placeholder page", () => {
  it("says that the Agent Manager runs, and where its client is", () => {
    assert.include(pageHtml, "The Kunkodo Agent Manager is running")
    assert.include(pageHtml, "desktop app")
  })

  it("runs nothing, loads nothing and sends nothing", () => {
    assert.notMatch(pageHtml, /<script|<iframe|<form|<img|<a\s|javascript:|\son\w+=|@import|url\(/i)
    // The only address in it is the empty icon, which keeps a browser from
    // asking the server for one.
    assert.deepStrictEqual(pageHtml.match(/(?:href|src)="[^"]*"/g), ['href="data:,"'])
  })

  it("is allowed nothing but its own style, by a policy that names it", () => {
    const [, style] = pageHtml.match(/<style>([^]*)<\/style>/) ?? []
    assert.isDefined(style)
    const hash = createHash("sha256").update(style).digest("base64")
    assert.strictEqual(
      contentSecurityPolicy,
      `default-src 'none'; img-src data:; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    )
    assert.strictEqual(pageHtml.match(/<style/g)?.length, 1)
    assert.notInclude(pageHtml, "style=")
  })
})
