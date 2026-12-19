import { describe, expect, it } from "vitest"
import { element, escapeAttribute, escapeText } from "./KunkodoXml.ts"

describe("Kunkodo's elements", () => {
  it('escapes & first, then < and >, and " in attributes', () => {
    expect(escapeText("a & <b> &amp;")).toBe("a &amp; &lt;b&gt; &amp;amp;")
    expect(escapeText('"quoted"')).toBe('"quoted"')
    expect(escapeAttribute('say "hi" & <go>')).toBe("say &quot;hi&quot; &amp; &lt;go&gt;")
  })

  it("writes an open tag, a blank line, the body, a blank line and the close tag", () => {
    expect(
      element("kunkodo-event", { kind: "x", left: undefined, by: 'A "B"' }, "</kunkodo-event>")
    ).toBe(
      '<kunkodo-event kind="x" by="A &quot;B&quot;">\n\n&lt;/kunkodo-event&gt;\n\n</kunkodo-event>'
    )
  })
})
