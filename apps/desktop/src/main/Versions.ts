import { compareVersions } from "@kunkodo/protocol"

/**
 * Whether an Agent Manager's version is older than the one that this app
 * brings (client decision 0008), by SemVer 2.0.0's precedence, as everything
 * of Kunkodo compares versions (`compareVersions`). A version that is not one
 * is older than any: it was not built from here. When the app's own is none,
 * nothing is older.
 */
export const isOlder = (running: string, bundled: string): boolean => {
  const order = compareVersions(running, bundled)
  if (order !== undefined) return order < 0
  return compareVersions(bundled, bundled) !== undefined
}
