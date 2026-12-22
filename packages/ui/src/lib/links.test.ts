import { makeLink, recogniseLink } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import {
  detectedKind,
  forgeItemName,
  recognisedKind,
  type LinkRecogniser,
  linkDraft,
  linkKindLabel,
  linksFromDrafts,
  linksWaitingForSites,
  linkText
} from "./links.ts"

const ws = "01a28002-0000-7000-8000-000000000005"

// The client's recognition once the sites are listed, with one added, and before.
const known: LinkRecogniser = (target) => ({
  type: "known",
  value: recogniseLink(target, { has: (host) => host === "jira.example.com" })
})
const unknown: LinkRecogniser = () => ({ type: "sites-unknown" })

describe("links", () => {
  it("names a forge item by its repository and number or short sha", () => {
    expect(forgeItemName({ provider: "github", repo: "a/b", number: 3 })).toBe("a/b#3")
    expect(forgeItemName({ provider: "gitea", repo: "a/b", sha: "0123456789abcdef" })).toBe(
      "a/b@0123456"
    )
    expect(forgeItemName({ provider: "jira", repo: "OPS", number: 12 })).toBe("OPS-12")
    expect(linkKindLabel("pull-request")).toBe("Pull request")
    expect(linkKindLabel("dataset")).toBe("dataset")
  })

  it("shows the label first, then the item, title or target", () => {
    expect(linkText(makeLink({ target: "https://github.com/a/b/pull/3" }))).toEqual({
      text: "a/b#3",
      code: true
    })
    expect(linkText(makeLink({ target: "https://github.com/a/b/pull/3", label: "PR" }))).toEqual({
      text: "PR",
      detail: "a/b#3",
      code: false
    })
    // A forge kind with no item read from it falls back to its target.
    expect(linkText({ kind: "issue", target: "https://bugs.test/3" })).toEqual({
      text: "https://bugs.test/3",
      code: true
    })
    expect(linkText({ kind: "workstream", target: ws }, "Core")).toEqual({
      text: "Core",
      code: false
    })
    expect(linkText({ kind: "workstream", target: ws })).toEqual({
      text: "Workstream …00000005",
      code: false
    })
    expect(linkText({ kind: "path", target: "a.md", label: "A" })).toEqual({
      text: "A",
      detail: "a.md",
      code: false
    })
  })

  it("edits a link with its kind detected, unless it has another", () => {
    expect(linkDraft(makeLink({ target: "https://github.com/a/b/pull/3" }))).toEqual({
      target: "https://github.com/a/b/pull/3",
      label: "",
      kind: undefined,
      recorded: { target: "https://github.com/a/b/pull/3", kind: "pull-request" }
    })
    // An old link of a pull request stays a web page until the engineer says otherwise.
    expect(linkDraft({ kind: "url", target: "https://github.com/a/b/pull/3" }).kind).toBe("url")
    expect(linkDraft({ kind: "dataset", target: "s3://x", label: "X" })).toMatchObject({
      target: "s3://x",
      label: "X",
      kind: "dataset"
    })
    expect(
      linksFromDrafts([
        { target: "  https://github.com/a/b/commit/abcdef1 ", label: " ", kind: undefined },
        { target: "", label: "dropped", kind: undefined },
        { target: ws, label: "Core", kind: "workstream" }
      ])
    ).toEqual([
      {
        kind: "commit",
        target: "https://github.com/a/b/commit/abcdef1",
        forge: { provider: "github", repo: "a/b", sha: "abcdef1" }
      },
      { kind: "workstream", target: ws, label: "Core" }
    ])
  })

  it("keeps a kind it does not know, even one named as the choice to detect", () => {
    for (const kind of ["detect", "constructor", "dataset"]) {
      const stored = { kind, target: "s3://x" }
      expect(linksFromDrafts([linkDraft(stored)])).toEqual([stored])
    }
  })

  it("detects a link's kind with the added Jira sites, and waits while they are unknown", () => {
    const site = "https://jira.example.com/browse/OPS-7"
    const typed = { target: site, label: "", kind: undefined }
    expect(detectedKind(typed, known)).toBe("issue")
    expect(detectedKind(typed, unknown)).toBeUndefined()
    expect(linksFromDrafts([{ target: site, label: "", kind: undefined }], known)).toEqual([
      { kind: "issue", target: site }
    ])
    const drafts = [
      { target: site, label: "", kind: undefined },
      { target: site, label: "", kind: "url" },
      { target: "", label: "", kind: undefined }
    ]
    expect(linksWaitingForSites(drafts, unknown)).toEqual([0])
    expect(linksWaitingForSites(drafts, known)).toEqual([])
  })

  it("never changes a stored link's kind unless the engineer does", () => {
    const site = "https://jira.example.com/browse/OPS-42"
    // A web page there stays one when only its label changes, whatever the sites say now.
    const page = linkDraft({ kind: "url", target: site }, known)
    expect(page.kind).toBe("url")
    expect(linksFromDrafts([{ ...page, label: "Ops" }], known)).toEqual([
      { kind: "url", target: site, label: "Ops" }
    ])
    // An issue there opens as Detect once the sites are known, and saves as an issue.
    const issue = linkDraft({ kind: "issue", target: site }, known)
    expect(issue.kind).toBeUndefined()
    expect(linksFromDrafts([issue], unknown)).toEqual([{ kind: "issue", target: site }])
    expect(linksWaitingForSites([issue], unknown)).toEqual([])
    // While the sites are not known, it shows its own kind.
    expect(linkDraft({ kind: "issue", target: site }, unknown).kind).toBe("issue")
    // A target the engineer changed is recognised again.
    const moved = { ...issue, target: "https://example.com/notes" }
    expect(linksFromDrafts([moved], known)).toEqual([
      { kind: "url", target: "https://example.com/notes" }
    ])
    expect(detectedKind({ ...issue, target: site }, unknown)).toBe("issue")
  })

  it("detects afresh when the engineer chooses Detect, whatever the kind recorded", () => {
    const site = "https://jira.example.com/browse/OPS-42"
    expect(recognisedKind(site, known)).toBe("issue")
    const page = linkDraft({ kind: "url", target: site }, known)
    expect(linksFromDrafts([{ ...page, kind: undefined, kindChosen: true }], known)).toEqual([
      { kind: "issue", target: site }
    ])
    const issue = linkDraft({ kind: "issue", target: site }, known)
    const asPath = { ...issue, kind: "path", kindChosen: true }
    expect(recognisedKind(asPath.target, known)).toBe("issue")
    expect(linksFromDrafts([{ ...asPath, kind: undefined }], known)).toEqual([
      { kind: "issue", target: site }
    ])
    // Untouched, it keeps what was recorded.
    expect(linksFromDrafts([page], unknown)).toEqual([{ kind: "url", target: site }])
  })
})
