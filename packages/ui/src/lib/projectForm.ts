/** The last part of a path, as a project's name to suggest. */
export const folderName = (path: string): string => {
  const parts = path.split("/").filter((part) => part.length > 0)
  return parts.at(-1) ?? ""
}

export interface ProjectInput {
  readonly name: string
  readonly path: string
}

/**
 * The name a project is registered with: the one typed, or else its folder's.
 * The folder's is only ever a suggestion, never written into the field, so
 * what the engineer types is never added to it.
 */
export const projectName = ({ name, path }: ProjectInput): string =>
  name.trim() || folderName(path.trim())

/** What is wrong with a project as typed, field by field, before the Agent Manager is asked. */
export const checkProject = (
  input: ProjectInput
): { readonly name?: string; readonly path?: string } => {
  const path = input.path.trim()
  return {
    // With no folder, the folder is what to fix: giving it gives a name too.
    ...(path.length > 0 && projectName(input).length === 0
      ? { name: "Give the project a name." }
      : {}),
    ...(path.length === 0
      ? { path: "Give the folder's path." }
      : !path.startsWith("/")
        ? { path: "The path must be absolute, starting with /." }
        : {})
  }
}
