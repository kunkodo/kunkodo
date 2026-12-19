// Chromium's remote debugging (`--remote-debugging-port`, or a pipe) would
// let whatever reaches it drive the page, which holds the token: over
// loopback, any user of the machine (client decision 0004). The packaged app
// drops the switches before `ready`, when Electron starts the listener, unless
// a test opts in. Run from the repository, Playwright drives the app this way.

/** The test-only opt-in. Programs that run as the engineer are out of scope (0004). */
export const allowRemoteDebugging = "KUNKODO_ALLOW_REMOTE_DEBUGGING"

export const remoteDebuggingSwitches = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "remote-debugging-address",
  "remote-allow-origins"
] as const

/** The switches to drop from the app's command line. */
export const debuggingSwitchesToDrop = (
  packaged: boolean,
  environment: Readonly<Record<string, string | undefined>>
): ReadonlyArray<string> =>
  packaged && environment[allowRemoteDebugging] !== "1" ? remoteDebuggingSwitches : []
