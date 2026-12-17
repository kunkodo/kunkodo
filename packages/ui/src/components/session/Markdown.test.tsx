import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { Markdown } from "./Markdown.tsx"

it("renders HTML literally and removes images and unsafe link targets", () => {
  const html = renderToStaticMarkup(
    <Markdown
      text={[
        "<strong>Literal HTML</strong>",
        "![Remote image](https://example.test/image.png)",
        "[unsafe script](javascript:alert%281%29) [local file](file:///tmp/file) [valid](https://example.test/)"
      ].join("\n\n")}
    />
  )
  expect(html).toContain("&lt;strong&gt;Literal HTML&lt;/strong&gt;")
  expect(html).not.toContain('data-streamdown="strong"')
  expect(html).not.toContain("<img")
  expect(html).not.toContain("image.png")
  expect(html).not.toMatch(/(?:data-href|href)="(?:javascript:|file:)/)
  expect(html).toContain('data-href="https://example.test/"')
})
