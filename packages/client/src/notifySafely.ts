/** Isolate subscriber errors and keep their details out of logs. */
export function notifySafely(notify: () => void) {
  try {
    notify()
  } catch {
    console.error("A Kunkodo client subscriber threw an exception")
  }
}
