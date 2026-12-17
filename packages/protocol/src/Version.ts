/**
 * Whether a CLI's version is at least the one required, as `AgentStatus`
 * reports both: dotted numbers, compared part by part. One that is not all
 * numbers never passes. The Agent Manager and its clients compare alike.
 */
export function atLeast(version: string, required: string): boolean {
  const parts = version.split(".").map(Number)
  for (const [index, min] of required.split(".").map(Number).entries()) {
    const actual = parts[index]
    if (actual === undefined || !Number.isInteger(actual)) return false
    if (actual !== min) return actual > min
  }
  return true
}
