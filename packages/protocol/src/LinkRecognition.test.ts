import { assert, describe, it } from "@effect/vitest"
import { forgeItemOf, isWebAddress, legacyLinkKind, recogniseLink } from "./LinkRecognition.ts"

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

  it("tells web addresses from paths as links before kinds did", () => {
    assert.isTrue(isWebAddress("HTTPS://example.test"))
    assert.isFalse(isWebAddress("https://"))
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
