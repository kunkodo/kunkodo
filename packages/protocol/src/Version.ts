/**
 * Versions, compared by SemVer 2.0.0's precedence: major, minor and patch as
 * numbers, then a pre-release, which is older than its release; build metadata
 * counts for nothing. The Agent Manager, the desktop app and the other clients
 * all compare versions with this.
 */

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

/** Numbers as numbers, below any text; text in ASCII order. */
const compareIdentifiers = (x: string, y: string): number => {
  const [xNumber, yNumber] = [numeric.test(x), numeric.test(y)]
  if (xNumber && yNumber) return Number(x) - Number(y)
  if (xNumber) return -1
  if (yNumber) return 1
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * Below zero when `a` is older than `b`, zero when they are equal in
 * precedence, above zero when it is newer. Undefined when either is not a
 * SemVer version.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const x = parse(a)
  const y = parse(b)
  if (x === undefined || y === undefined) return undefined
  for (let index = 0; index < 3; index++) {
    const difference = x.parts[index]! - y.parts[index]!
    if (difference !== 0) return difference
  }
  // A release is newer than any of its pre-releases.
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length
  for (let index = 0; index < Math.min(x.pre.length, y.pre.length); index++) {
    const order = compareIdentifiers(x.pre[index]!, y.pre[index]!)
    if (order !== 0) return order
  }
  return x.pre.length - y.pre.length
}

/**
 * Whether a CLI's version is at least the one required, as `AgentStatus`
 * reports both. One that is not a SemVer version never passes.
 */
export function atLeast(version: string, required: string): boolean {
  const order = compareVersions(version, required)
  return order !== undefined && order >= 0
}
