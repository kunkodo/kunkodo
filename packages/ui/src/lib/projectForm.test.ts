import { describe, expect, it } from "vitest"
import { checkProject, folderName, projectName } from "./projectForm.ts"

describe("folderName", () => {
  it("takes the last part of a path", () => {
    expect(folderName("/Users/engineer/code/kunkodo")).toBe("kunkodo")
    expect(folderName("/Users/engineer/code/kunkodo/")).toBe("kunkodo")
    expect(folderName("/")).toBe("")
  })
})

describe("projectName", () => {
  it("takes the name typed, exactly, or else the folder's", () => {
    expect(projectName({ name: " first ", path: "/code/repository" })).toBe("first")
    expect(projectName({ name: "", path: "/code/repository" })).toBe("repository")
  })
})

describe("checkProject", () => {
  it("asks for an absolute path, and a name when the path gives none", () => {
    // No folder: only the folder is asked for, since it gives the name too.
    expect(checkProject({ name: " ", path: "" })).toEqual({ path: "Give the folder's path." })
    expect(checkProject({ name: "", path: "  " })).toEqual({ path: "Give the folder's path." })
    expect(checkProject({ name: "", path: "/" })).toEqual({ name: "Give the project a name." })
    expect(checkProject({ name: "kunkodo", path: "code/kunkodo" })).toEqual({
      path: "The path must be absolute, starting with /."
    })
    expect(checkProject({ name: "", path: "/code/kunkodo" })).toEqual({})
  })
})
