// How the app says an outside action an agent took (evidence-pointers-jira
// 0004): what it did and on what. An action a later version adds is said by
// its name, never as one this version knows.

/** The action as an entry's heading says it. */
export const pointerActionTitle = (action: string): string => {
  switch (action) {
    case "pull_request_opened":
      return "Pull request opened"
    case "issue_opened":
      return "Issue opened"
    case "pushed":
      return "Pushed"
    case "commented":
      return "Commented"
    case "merged":
      return "Merged"
    default:
      return `Outside action: ${action}`
  }
}

/** The action as a sentence says it, before the item: "opened the pull request". */
export const pointerActionPhrase = (action: string): string => {
  switch (action) {
    case "pull_request_opened":
      return "opened"
    case "issue_opened":
      return "opened"
    case "pushed":
      return "pushed"
    case "commented":
      return "commented on"
    case "merged":
      return "merged"
    default:
      return `took an action this version does not know (${action}) on`
  }
}
