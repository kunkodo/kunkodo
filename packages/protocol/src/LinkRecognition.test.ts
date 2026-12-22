import { assert, describe, it } from "@effect/vitest"
import {
  couldBeForgeItem,
  type ForgeLinkKind,
  forgeItemOf,
  integrationKeyOfHost,
  isWebAddress,
  legacyLinkKind,
  type RecognisedLink,
  recogniseForgeItem,
  recogniseLink
} from "./LinkRecognition.ts"

const item = (
  kind: ForgeLinkKind,
  provider: string,
  repo: string,
  number: number
): RecognisedLink => ({ kind, forge: { provider, repo, number } })

describe("recogniseLink", () => {
  it("reads GitHub pull requests, issues and commits", () => {
    assert.deepStrictEqual(recogniseLink("https://github.com/kunkodo/kunkodo/pull/5"), {
      kind: "pull-request",
      forge: { provider: "github", repo: "kunkodo/kunkodo", number: 5 }
    })
    assert.deepStrictEqual(
      recogniseLink("https://www.github.com/a/b.js/issues/12#issuecomment-1"),
      {
        kind: "issue",
        forge: { provider: "github", repo: "a/b.js", number: 12 }
      }
    )
    assert.deepStrictEqual(recogniseLink("https://GitHub.com/a/b/pull/5/files?w=1"), {
      kind: "pull-request",
      forge: { provider: "github", repo: "a/b", number: 5 }
    })
    assert.deepStrictEqual(recogniseLink("https://github.com/a/b/commit/A1B2C3D4E5"), {
      kind: "commit",
      forge: { provider: "github", repo: "a/b", sha: "a1b2c3d4e5" }
    })
  })

  it("reads Gitea's paths on any host", () => {
    assert.deepStrictEqual(recogniseLink("https://gitea.example.test:3000/team/app/pulls/42"), {
      kind: "pull-request",
      forge: { provider: "gitea", repo: "team/app", number: 42 }
    })
    assert.deepStrictEqual(recogniseLink("http://10.0.0.2/team/app/issues/1"), {
      kind: "issue",
      forge: { provider: "gitea", repo: "team/app", number: 1 }
    })
    assert.deepStrictEqual(
      recogniseLink(
        "https://git.example.test/team/app/commit/0123456789abcdef0123456789abcdef01234567"
      ),
      {
        kind: "commit",
        forge: {
          provider: "gitea",
          repo: "team/app",
          sha: "0123456789abcdef0123456789abcdef01234567"
        }
      }
    )
  })

  it("leaves anything else a url or a path", () => {
    for (const target of [
      "https://github.com/a/b",
      "https://github.com/a/b/pulls/3", // GitHub's list, not Gitea's item
      "https://gitea.test/a/b/pull/3", // GitHub's path on another host
      "https://github.com/a/b/pull/0",
      "https://github.com/a/b/pull/12abc",
      "https://github.com/a/b/pull/99999999999999999999",
      "https://github.com/a/b/commit/abc12", // too short for a sha
      "https://github.com/a/b/commit/xyz1234",
      "https://user@github.com/a/b/pull/3",
      "https://gitlab.test/a/b/-/merge_requests/3",
      "https://gitlab.test/a/b/-/issues/3",
      "https://github.com/a%2Fb/c/pull/3",
      `https://gitea.test/${"o".repeat(150)}/${"r".repeat(50)}/pulls/3` // repo over 200
    ]) {
      assert.deepStrictEqual(recogniseLink(target), { kind: "url" }, target)
    }
    for (const target of ["docs/ideas/kunkodo.md", "ftp://host/file", "github.com/a/b/pull/3"]) {
      assert.deepStrictEqual(recogniseLink(target), { kind: "path" }, target)
    }
  })

  it("reads the item a browser opens: the address as the URL standard normalises it", () => {
    for (const [target, expected] of [
      // Dot segments, plain and percent-encoded, are resolved before the path is read.
      ["https://github.com/a/b/pull/1/../../issues/3", item("issue", "github", "a/b", 3)],
      ["https://github.com/x/y/../../a/b/pull/2", item("pull-request", "github", "a/b", 2)],
      ["https://github.com/a/b/pull/%2e%2e/issues/4", item("issue", "github", "a/b", 4)],
      ["https://github.com/a/b/./pull/5", item("pull-request", "github", "a/b", 5)],
      // A default port, a trailing slash, the scheme's and host's case, a final dot.
      ["https://github.com:443/a/b/pull/6/", item("pull-request", "github", "a/b", 6)],
      ["HTTPS://GITHUB.COM/a/b/pull/7", item("pull-request", "github", "a/b", 7)],
      ["https://github.com./a/b/pull/8", item("pull-request", "github", "a/b", 8)],
      ["http://gitea.test:80/team/app/pulls/9", item("pull-request", "gitea", "team/app", 9)]
    ] as const) {
      assert.deepStrictEqual(recogniseLink(target), expected, target)
    }
  })

  it("reads no item from an address whose host or path is not plain", () => {
    for (const target of [
      // A backslash ends the host for a browser: this opens github.com/evil.test/…
      "https://github.com\\evil.test/a/b/pull/1",
      "https://gitea.test\\@evil.test/a/b/pulls/1",
      // A user name or password before the host.
      "https://user:secret@github.com/a/b/pull/3",
      "https://github.com@gitea.test/a/b/pulls/3",
      // A host written in percent-encoding, or as a number in another base.
      "https://%67itea.test/a/b/pulls/1",
      "http://0x0a.0.0.2/team/app/issues/1",
      // Another port is another server: GitHub's paths are not Gitea's.
      "https://github.com:8443/a/b/pull/3",
      // An encoded slash stays in the segment.
      "https://github.com/a/b%2Fpull/1",
      "https://github.com/a/b/pull%2F1",
      // The kind's segment as GitHub writes it, and only that.
      "https://github.com/a/b/PULL/3",
      // Names an object's own properties do not have.
      "https://github.com/a/b/constructor/1",
      "https://github.com/a/b/__proto__/1",
      "https://gitea.test/a/b/toString/1",
      "https://gitea.test/a/b/hasOwnProperty/1",
      // Space in the address.
      "https://github.com/a/b/pull/1 2"
    ]) {
      assert.deepStrictEqual(recogniseLink(target), { kind: "url" }, target)
    }
    for (const target of [
      // Not an address a browser opens.
      "https://github.com:abc/a/b/pulls/1",
      "https://gitea.test:99999/a/b/pulls/1",
      "https://exa mple.test/a/b/pulls/1",
      "https:///gitea.test/a/b/pulls/1",
      "https://[::1/a/b/pulls/1"
    ]) {
      assert.deepStrictEqual(recogniseLink(target), { kind: "path" }, target)
    }
  })

  it("tells web addresses from paths as links before kinds did", () => {
    assert.isTrue(isWebAddress("HTTPS://example.test"))
    assert.isFalse(isWebAddress("https://"))
    assert.isFalse(isWebAddress("https://exa mple.test"))
    assert.isFalse(isWebAddress("https://example.test:99999/"))
    // An old link keeps the kind it had then, parsed or not.
    assert.strictEqual(legacyLinkKind("https://exa mple.test"), "url")
    assert.strictEqual(legacyLinkKind("https://github.com/a/b/pull/3"), "url")
    assert.strictEqual(legacyLinkKind("src/a.ts"), "path")
  })

  it("finds the forge item only for the kind the target is", () => {
    assert.deepStrictEqual(forgeItemOf("issue", "https://github.com/a/b/issues/3"), {
      provider: "github",
      repo: "a/b",
      number: 3
    })
    assert.isUndefined(forgeItemOf("pull-request", "https://github.com/a/b/issues/3"))
    assert.isUndefined(forgeItemOf("url", "https://github.com/a/b/issues/3"))
    assert.isUndefined(forgeItemOf("issue", "https://bugs.test/3"))
  })
})

describe("recogniseForgeItem", () => {
  it("names an item by its address alone, however it was written", () => {
    const url = "https://github.com/kunkodo/kunkodo/pull/8"
    for (const written of [
      url,
      "https://GitHub.com/kunkodo/kunkodo/pull/8/files?w=1#diff",
      "https://github.com:443/kunkodo/kunkodo/pull/8",
      "https://github.com./kunkodo/kunkodo/pull/8"
    ]) {
      assert.deepStrictEqual(recogniseForgeItem(written), {
        kind: "pull-request",
        forge: { provider: "github", repo: "kunkodo/kunkodo", number: 8 },
        url
      })
    }
    assert.deepStrictEqual(recogniseForgeItem("http://gitea.test:3000/a/b/commit/ABC1234/x"), {
      kind: "commit",
      forge: { provider: "gitea", repo: "a/b", sha: "abc1234" },
      url: "http://gitea.test:3000/a/b/commit/abc1234"
    })
    assert.strictEqual(recogniseForgeItem("https://github.com/a/b"), undefined)
    assert.strictEqual(recogniseForgeItem("docs/x.md"), undefined)
  })
})

const issue = (number: number, project = "OPS"): RecognisedLink =>
  item("issue", "jira", project, number)

describe("Jira issues", () => {
  it("reads an issue's forms at a site under atlassian.net, in one address", () => {
    for (const [target, expected] of [
      ["https://team.atlassian.net/browse/OPS-12", issue(12)],
      ["https://Team.Atlassian.net/browse/ops-12?focusedCommentId=3#x", issue(12)],
      ["https://team.atlassian.net/jira/software/projects/OPS/issues/OPS-12", issue(12)],
      ["https://team.atlassian.net/jira/software/c/projects/OPS/issues/OPS-12", issue(12)],
      ["https://team.atlassian.net/jira/core/projects/OPS/issues/OPS-12", issue(12)],
      [
        "https://team.atlassian.net/jira/software/projects/OPS/boards/1?selectedIssue=OPS-12",
        issue(12)
      ],
      ["https://team.atlassian.net/issues/?jql=x&selectedIssue=MY_APP2-3", issue(3, "MY_APP2")],
      ["https://a.b.atlassian.net/browse/OPS-1", issue(1)]
    ] as const) {
      assert.deepStrictEqual(recogniseLink(target), expected, target)
    }
    assert.strictEqual(
      recogniseForgeItem("https://Team.Atlassian.net/jira/software/projects/OPS/issues/ops-12")
        ?.url,
      "https://team.atlassian.net/browse/OPS-12"
    )
    // One item whatever the scheme: a site is read over HTTPS.
    for (const target of [
      "http://team.atlassian.net/browse/OPS-12",
      "http://team.atlassian.net:80/browse/ops-12",
      "https://team.atlassian.net:443/browse/OPS-12"
    ]) {
      assert.strictEqual(
        recogniseForgeItem(target)?.url,
        "https://team.atlassian.net/browse/OPS-12",
        target
      )
    }
    assert.strictEqual(
      recogniseForgeItem(
        "http://jira.example.test:8080/browse/OPS-1",
        new Set(["jira.example.test:8080"])
      )?.url,
      "https://jira.example.test:8080/browse/OPS-1"
    )
  })

  it("reads no issue from any other address at a site", () => {
    for (const target of [
      "https://team.atlassian.net/browse/OPS",
      "https://team.atlassian.net/browse/OPS-0",
      "https://team.atlassian.net/browse/1OPS-2",
      "https://team.atlassian.net/browse/OPS-1-2",
      "https://team.atlassian.net/wiki/spaces/OPS/pages/1",
      "https://team.atlassian.net/jira/software/projects/OPS/boards/1",
      "https://team.atlassian.net/jira/software/projects/OPS/boards/1?selectedIssue=A-1&selectedIssue=B-2",
      // Gitea's paths are not a site's.
      "https://team.atlassian.net/team/app/issues/1"
    ]) {
      assert.deepStrictEqual(recogniseLink(target), { kind: "url" }, target)
    }
    // With a port, it is no Jira Cloud site: as any other host, a Gitea.
    assert.deepStrictEqual(recogniseLink("https://team.atlassian.net:8443/a/b/issues/1"), {
      kind: "issue",
      forge: { provider: "gitea", repo: "a/b", number: 1 }
    })
  })

  it("reads an added site's issues only when given the site; any other host stays as it was", () => {
    const sites = new Set(["jira.example.test"])
    const target = "https://jira.example.test/browse/OPS-7"
    assert.deepStrictEqual(recogniseLink(target), { kind: "url" })
    assert.deepStrictEqual(recogniseLink(target, sites), issue(7))
    assert.deepStrictEqual(forgeItemOf("issue", target, sites), {
      provider: "jira",
      repo: "OPS",
      number: 7
    })
    assert.isUndefined(forgeItemOf("issue", target))
    // A site has no Gitea's items, and other hosts keep theirs.
    assert.deepStrictEqual(recogniseLink("https://jira.example.test/team/app/issues/1", sites), {
      kind: "url"
    })
    assert.deepStrictEqual(recogniseLink("https://git.example.test/team/app/issues/1", sites), {
      kind: "issue",
      forge: { provider: "gitea", repo: "team/app", number: 1 }
    })
    assert.deepStrictEqual(integrationKeyOfHost("jira.example.test", sites), {
      provider: "jira",
      host: "jira.example.test"
    })
    assert.deepStrictEqual(integrationKeyOfHost("Team.atlassian.net."), {
      provider: "jira",
      host: "team.atlassian.net"
    })
    // github.com is GitHub's, whatever sites are given.
    assert.deepStrictEqual(integrationKeyOfHost("github.com", new Set(["github.com"])), {
      provider: "github",
      host: "github.com"
    })
  })

  it("says an address could be an item's at a site it does not know", () => {
    assert.isTrue(couldBeForgeItem("https://jira.example.test/browse/OPS-7"))
    assert.isTrue(couldBeForgeItem("https://git.example.test/team/app/pulls/1"))
    assert.isFalse(couldBeForgeItem("https://github.com/browse/OPS-7"))
    assert.isFalse(couldBeForgeItem("https://jira.example.test/wiki/OPS-7"))
  })
})
