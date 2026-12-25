import { describe, expect, it } from "vitest"

import { buildLocalTrashPath, isTrashEntryExpired, restoreWebDavNote, type TrashEntry } from "./trash-entry"

const entry = { deletedAt: 1_000, id: "trash-1" } as TrashEntry

describe("trash entry", () => {
  it("按原文件名生成隐藏回收路径", () => {
    expect(buildLocalTrashPath("trash-1", "工作/周报.md")).toBe(".swell-trash/trash-1/周报.md")
  })

  it("按保留期限判断过期并支持永久保留", () => {
    const eightDaysLater = 1_000 + 8 * 24 * 60 * 60 * 1_000
    expect(isTrashEntryExpired(entry, 7, eightDaysLater)).toBe(true)
    expect(isTrashEntryExpired(entry, 30, eightDaysLater)).toBe(false)
    expect(isTrashEntryExpired(entry, "forever", eightDaysLater)).toBe(false)
  })
})

describe("恢复 WebDAV 工作副本", () => {
  const original = {
    id: "webdav:/a.md", remotePath: "/a.md", title: "a", content: "正文", preview: "", updatedAt: "",
    starred: false, revision: "v1", syncStatus: "synced",
  } as const
  const deleted = { ...original, previousRemotePath: "/a.md", pendingOperation: "delete", syncStatus: "modified" } as const

  it("只撤销删除，保留修改、冲突和待移动状态", () => {
    expect(restoreWebDavNote(original, deleted)).toMatchObject({ syncStatus: "synced", previousRemotePath: undefined })
    expect(restoreWebDavNote({ ...original, syncStatus: "modified" }, deleted)).toMatchObject({
      syncStatus: "modified", revision: "v1", pendingOperation: undefined,
    })
    expect(restoreWebDavNote(original, { ...deleted, syncStatus: "conflict" }).syncStatus).toBe("conflict")
    expect(restoreWebDavNote({ ...original, syncStatus: "conflict" }, deleted).syncStatus).toBe("conflict")
    expect(restoreWebDavNote({ ...original, pendingOperation: "move" }, { ...deleted, previousRemotePath: "/old.md" }))
      .toMatchObject({ syncStatus: "modified", pendingOperation: "move", previousRemotePath: "/old.md" })
  })

  it("旧回收站缺正文时不创建空文件，确实为空的已加载笔记仍可恢复", () => {
    expect(() => restoreWebDavNote({ ...original, contentLoaded: false, content: "" })).toThrow("缺少正文")
    expect(restoreWebDavNote({ ...original, contentLoaded: true, content: "" }).pendingOperation).toBe("create")
  })

  it("远端删除完成后改为重新创建", () => {
    expect(restoreWebDavNote(original)).toMatchObject({ pendingOperation: "create", syncStatus: "modified", revision: undefined })
  })
})
