import {
  maxEvidenceCommits,
  maxEvidenceDiffLength,
  maxEvidenceSubjectLength
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, Path, type PlatformError, Schema } from "effect"
import { evidenceDiff, type EvidenceDiff } from "./EvidenceDiff.ts"
import { Git, type GitError } from "./Git.ts"
import type { ForgeRepository, PointerAction, PushObservation } from "./PointerActions.ts"
import {
  checkoutRepository,
  confirmPushes,
  readRemoteRefs,
  type RemoteRefs
} from "./PushPointers.ts"
import { changedPathsOf } from "./StaleOverlap.ts"

// Snapshots of a session's folder, for the checker's diff (decision-review
// 0011, 0025). A snapshot is a tree object in the repository's own object
// database, written through an index of its own in a temporary folder: the
// engineer's index, branches, stash and working files are never touched. No
// hook of the repository's runs, and no filter: a file under a clean filter,
// such as Git LFS's, goes into the tree as it is in the folder. Git keeps the
// tree as long as it keeps loose objects that nothing refers to (two weeks by
// default), so a diff against an older one can be unavailable.

/** A temporary folder for the index could not be made. */
export class SnapshotFolderError extends Schema.TaggedError<
  SnapshotFolderError,
  { readonly brand: unique symbol }
>()("SnapshotFolderError", { message: Schema.String }) {}

export type SnapshotError = GitError | SnapshotFolderError

export interface CheckoutSnapshot {
  readonly tree: string
  readonly head: string
}

const folderError = ({ message }: PlatformError.PlatformError) =>
  new SnapshotFolderError({ message })

export class Snapshots extends Context.Service<
  Snapshots,
  {
    /**
     * The folder as it is now, files that git ignores left out, as a tree.
     * With `committed`, only what HEAD has: for a worktree just made from it,
     * which holds nothing else, without reading every file.
     */
    take(
      folder: string,
      options?: { readonly committed?: boolean }
    ): Effect.Effect<CheckoutSnapshot, SnapshotError>
    /**
     * What changed from one tree to the other, as a patch after a summary of
     * the files: at most `limit` characters, and how many more there were.
     */
    diff(
      folder: string,
      from: string,
      to: string,
      limit: number
    ): Effect.Effect<{ readonly text: string; readonly dropped: number }, GitError>
    checkoutRepository(folder: string): Effect.Effect<ForgeRepository | undefined, GitError>
    remoteRefs(folder: string): Effect.Effect<RemoteRefs | null, GitError>
    pushed(
      folder: string,
      before: RemoteRefs,
      after: RemoteRefs,
      pushes: readonly PushObservation[],
      head: string | null
    ): Effect.Effect<ReadonlyMap<PushObservation, readonly PointerAction[]>, GitError>
    evidenceDiff(folder: string, from: string, to: string): Effect.Effect<EvidenceDiff, GitError>
    /**
     * The paths that changed from one tree to the other, both sides of a
     * rename: for the overlap with approved decisions' evidence. `cut` when
     * git's output was longer than it reads.
     */
    changedPaths(
      folder: string,
      from: string,
      to: string
    ): Effect.Effect<{ readonly paths: ReadonlySet<string>; readonly cut: boolean }, GitError>
    commits(
      folder: string,
      from: string,
      to: string
    ): Effect.Effect<
      {
        readonly commits: ReadonlyArray<{ readonly sha: string; readonly subject: string }>
        readonly cut: boolean
      },
      GitError
    >
  }
>()("kunkodo/agent-manager/Snapshots") {
  /** Needs `Git` and the platform's file system. */
  static readonly layerNoDeps = Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const git = yield* Git
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path

      const take = Effect.fn("Snapshots.take")(function* (
        folder: string,
        options?: { readonly committed?: boolean }
      ) {
        const temporary = yield* fs.makeTempDirectoryScoped().pipe(Effect.mapError(folderError))
        // A folder for hooks that stays empty: no hook of the repository's runs.
        const hooks = paths.join(temporary, "hooks")
        yield* fs.makeDirectory(hooks).pipe(Effect.mapError(folderError))
        const quiet = { config: { "core.hooksPath": hooks } }
        const head = yield* git
          .run(folder, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], quiet)
          .pipe(
            Effect.map((line) => line.trim()),
            // With `--quiet`, 1 means a branch without commits.
            Effect.catchTag("GitCommandFailed", (error) =>
              error.exitCode === 1 ? Effect.succeed("") : Effect.fail(error)
            )
          )
        if (options?.committed === true) {
          const tree = yield* git.run(
            folder,
            head === "" ? ["mktree"] : ["rev-parse", "--verify", `${head}^{tree}`],
            quiet
          )
          return { head, tree: tree.trim() }
        }
        // Every filter that the repository's config names, turned off: with
        // no command, git takes the file as it is in the folder.
        const filters = yield* git
          .run(
            folder,
            ["config", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|process)$"],
            quiet
          )
          .pipe(
            // 1: there is none.
            Effect.catchTag("GitCommandFailed", (error) =>
              error.exitCode === 1 ? Effect.succeed("") : Effect.fail(error)
            )
          )
        const config: Record<string, string> = { ...quiet.config }
        for (const name of filters.split("\n")) {
          const driver = /^filter\.(.+)\.(?:clean|process)$/.exec(name.trim())?.[1]
          if (driver === undefined) continue
          config[`filter.${driver}.clean`] = ""
          config[`filter.${driver}.process`] = ""
          config[`filter.${driver}.required`] = "false"
        }
        const own = { indexFile: paths.join(temporary, "index"), config }
        yield* git.run(folder, ["read-tree", head === "" ? "--empty" : head], own)
        // Every file, as `git add` sees it: what the repository ignores is
        // left out, and nothing is committed.
        yield* git.run(folder, ["add", "--all"], own)
        return { head, tree: (yield* git.run(folder, ["write-tree"], own)).trim() }
      }, Effect.scoped)

      const diff = Effect.fn("Snapshots.diff")(function* (
        folder: string,
        from: string,
        to: string,
        limit: number
      ) {
        const { output, dropped } = yield* git.runLimited(
          folder,
          [
            "diff-tree",
            "-r",
            "--patch-with-stat",
            "--find-renames",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            from,
            to
          ],
          limit
        )
        return { text: output, dropped }
      })

      const describeDiff = Effect.fn("Snapshots.evidenceDiff")(function* (
        folder: string,
        from: string,
        to: string
      ) {
        if (from === to) return { files: [], diff: "", cut: false }
        const args = [
          "diff-tree",
          "-r",
          "--find-renames",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none"
        ]
        const config = { "core.quotePath": "true" }
        const raw = yield* git.runLimited(
          folder,
          [...args, "--raw", "--abbrev=12", "-z", from, to, "--"],
          1_000_000,
          { config }
        )
        const numstat = yield* git.runLimited(
          folder,
          [...args, "--numstat", "-z", from, to, "--"],
          1_000_000,
          { config }
        )
        const patch = yield* git.runLimited(
          folder,
          [...args, "--patch", "--src-prefix=a/", "--dst-prefix=b/", from, to, "--"],
          maxEvidenceDiffLength,
          { config }
        )
        return evidenceDiff(raw, numstat, patch)
      })

      const listCommits = Effect.fn("Snapshots.commits")(function* (
        folder: string,
        from: string,
        to: string
      ) {
        if (from === to || to === "") return { commits: [], cut: false }
        const { output, dropped } = yield* git.runLimited(
          folder,
          [
            "log",
            "--no-show-signature",
            "--no-notes",
            "--encoding=UTF-8",
            "-z",
            "--format=%H%x00%s",
            `--max-count=${maxEvidenceCommits + 1}`,
            from === "" ? to : `${from}..${to}`,
            "--"
          ],
          200_000
        )
        // A capped output can end in a partial subject. Keep only complete pairs.
        const fields = output.split("\0")
        fields.pop()
        const commits = []
        let cut = dropped > 0 || fields.length > maxEvidenceCommits * 2
        for (let index = 0; index < maxEvidenceCommits * 2; index += 2) {
          const [sha, subject] = [fields[index], fields[index + 1]]
          if (sha === undefined || subject === undefined) break
          commits.push({ sha, subject: subject.slice(0, maxEvidenceSubjectLength).toWellFormed() })
          cut ||= subject.length > maxEvidenceSubjectLength
        }
        return { commits, cut }
      })

      const changedPaths = Effect.fn("Snapshots.changedPaths")(function* (
        folder: string,
        from: string,
        to: string
      ) {
        if (from === to) return { paths: new Set<string>(), cut: false }
        const { output, dropped } = yield* git.runLimited(
          folder,
          [
            "diff-tree",
            "-r",
            "--find-renames",
            "--name-status",
            "-z",
            "--no-ext-diff",
            "--ignore-submodules=none",
            from,
            to,
            "--"
          ],
          1_000_000
        )
        return changedPathsOf(output, dropped)
      })

      return Snapshots.of({
        take,
        checkoutRepository: (folder) => checkoutRepository(git, folder),
        remoteRefs: (folder) => readRemoteRefs(git, folder),
        pushed: (folder, before, after, pushes, head) =>
          confirmPushes(git, folder, before, after, pushes, head),
        diff,
        evidenceDiff: describeDiff,
        commits: listCommits,
        changedPaths
      })
    })
  )
}
