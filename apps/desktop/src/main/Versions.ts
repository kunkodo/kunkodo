/**
 * Whether an Agent Manager's version is older than the one that this app
 * brings (client decision 0008), by SemVer 2.0.0's precedence: major, minor
 * and patch as numbers, then a pre-release, which is older than its release;
 * build metadata counts for nothing. A version that is not one is older than
 * any: it was not built from here.
 */
export const isOlder = (running: string, bundled: string): boolean => {
  const a = parse(running)
  const b = parse(bundled)
  if (b === undefined) return false
  if (a === undefined) return true
  return compare(a, b) < 0
}

interface Version {
  readonly parts: readonly [number, number, number]
  readonly pre: ReadonlyArray<string>
}

const numeric = /^(0|[1-9]\d*)$/
const identifier = "[0-9A-Za-z-]+"
const pattern = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${identifier}(?:\\.${identifier})*))?(?:\\+${identifier}(?:\\.${identifier})*)?$`
)

const parse = (version: string): Version | undefined => {
  const match = pattern.exec(version)
  if (match === null) return undefined
  const pre = match[4]?.split(".") ?? []
  // A numeric identifier has no leading zero.
  if (pre.some((part) => /^\d+$/.test(part) && !numeric.test(part))) return undefined
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre }
}

const compare = (a: Version, b: Version): number => {
  for (let index = 0; index < 3; index++) {
    const difference = a.parts[index]! - b.parts[index]!
    if (difference !== 0) return difference
  }
  // A release is newer than any of its pre-releases.
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  for (let index = 0; index < Math.min(a.pre.length, b.pre.length); index++) {
    const order = compareIdentifiers(a.pre[index]!, b.pre[index]!)
    if (order !== 0) return order
  }
  return a.pre.length - b.pre.length
}

/** Numbers as numbers, below any text; text in ASCII order. */
const compareIdentifiers = (x: string, y: string): number => {
  const [xNumber, yNumber] = [numeric.test(x), numeric.test(y)]
  if (xNumber && yNumber) return Number(x) - Number(y)
  if (xNumber) return -1
  if (yNumber) return 1
  return x < y ? -1 : x > y ? 1 : 0
}
