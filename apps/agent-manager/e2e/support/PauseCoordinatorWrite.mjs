// Preloaded only in the Coordinator in the lost-acknowledgement test. Pause
// after the session attachment has been written, just before it commits.
import { writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const prepare = DatabaseSync.prototype.prepare
let attached = false

DatabaseSync.prototype.prepare = function (sql) {
  if (sql.trimStart().startsWith("INSERT INTO session_attachments ")) attached = true
  if (attached && sql === "COMMIT") {
    attached = false
    writeFileSync("coordinator-attachment-before-commit", "")
    process.kill(process.pid, "SIGSTOP")
  }
  return prepare.call(this, sql)
}
