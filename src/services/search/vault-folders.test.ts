import { describe, expect, it } from "vitest"

import {
  buildVaultFolders,
  getDirectChildVaultFolders,
  getFolderAncestorPaths,
  getMoveFolderTargets,
  getParentFolderPath,
  getVisibleVaultFolders,
  noteBelongsToFolder,
  noteBelongsDirectlyToFolder,
} from "./vault-folders"
import type { Note } from "@/types/note"

const notes = [
  { id: "1", folder: "工作 / 项目", title: "A" },
  { id: "2", folder: "工作 / 项目", title: "B" },
  { id: "3", folder: "工作 / 会议", title: "C" },
] as Note[]

describe("vault folders", () => {
  it("移动列表只保留一个虚拟根目录，沿用目录树顺序与层级", () => {
    const folders = buildVaultFolders([], ["根目录", "工作/API/笔记", "生活/笔记"])
    expect(getMoveFolderTargets(folders, "  ").map(({ path, depth }) => [path, depth])).toEqual([
      [null, 0], ["工作", 0], ["工作 / API", 1], ["工作 / API / 笔记", 2], ["生活", 0], ["生活 / 笔记", 1],
    ])
    expect(getMoveFolderTargets(folders, "根目录")).toEqual([{ path: null, label: "根目录", depth: 0 }])
    expect(getMoveFolderTargets([], "")).toHaveLength(1)
  })

  it("按中文名或忽略大小写的路径搜索，保留同名目录的真实路径", () => {
    const folders = buildVaultFolders([], ["工作/API/笔记", "生活/笔记"])
    const paths = (query: string) => getMoveFolderTargets(folders, query).map(({ path }) => path)
    expect(paths("笔记")).toEqual(["工作 / API / 笔记", "生活 / 笔记"])
    expect(paths(" 工作/api ")).toEqual(["工作 / API", "工作 / API / 笔记"])
    expect(paths("Api / 笔")).toEqual(["工作 / API / 笔记"])
    expect(paths("不存在")).toEqual([])
  })

  it("按真实路径生成层级和递归计数", () => {
    const folders = buildVaultFolders(notes)
    expect(folders).toEqual([
      expect.objectContaining({ count: 3, depth: 0, label: "工作", path: "工作" }),
      expect.objectContaining({ count: 2, depth: 1, label: "项目", path: "工作 / 项目" }),
      expect.objectContaining({ count: 1, depth: 1, label: "会议", path: "工作 / 会议" }),
    ])
    expect(folders.find(({ path }) => path === "工作")?.hasChildren).toBe(true)
    expect(folders.find(({ path }) => path === "工作 / 项目")?.hasChildren).toBe(false)
  })

  it("保留没有笔记的显式目录及其父级", () => {
    const folders = buildVaultFolders(notes, ["空目录/子目录"])
    expect(folders).toEqual(expect.arrayContaining([
      expect.objectContaining({ count: 0, path: "空目录" }),
      expect.objectContaining({ count: 0, path: "空目录 / 子目录" }),
    ]))
    expect(folders.find(({ path }) => path === "空目录")?.hasChildren).toBe(true)
  })

  it("选择父目录时包含所有后代笔记", () => {
    expect(notes.filter((note) => noteBelongsToFolder(note, "工作"))).toHaveLength(3)
    expect(notes.filter((note) => noteBelongsToFolder(note, "工作 / 项目"))).toHaveLength(2)
  })

  it("逐级浏览时只返回当前目录的直属笔记", () => {
    expect(notes.filter((note) => noteBelongsDirectlyToFolder(note, "工作"))).toHaveLength(0)
    expect(notes.filter((note) => noteBelongsDirectlyToFolder(note, "工作 / 项目"))).toHaveLength(2)
  })

  it("默认只显示一级目录，并按展开路径逐层显示后代", () => {
    const folders = buildVaultFolders([
      ...notes,
      { id: "4", folder: "工作 / 项目 / 客户端", title: "D" },
      { id: "5", folder: "生活 / 旅行", title: "E" },
    ] as Note[])

    expect(getVisibleVaultFolders(folders, new Set()).map(({ path }) => path)).toEqual(["工作", "生活"])
    expect(getVisibleVaultFolders(folders, new Set(["工作"])).map(({ path }) => path)).toEqual([
      "工作",
      "工作 / 项目",
      "工作 / 会议",
      "生活",
    ])
    expect(getVisibleVaultFolders(folders, new Set(["工作", "工作 / 项目"])).map(({ path }) => path)).toContain("工作 / 项目 / 客户端")
  })

  it("返回深层目录的全部父路径", () => {
    expect(getFolderAncestorPaths("工作 / 项目 / 客户端")).toEqual(["工作", "工作 / 项目"])
    expect(getFolderAncestorPaths("工作")).toEqual([])
    expect(getParentFolderPath("工作 / 项目 / 客户端")).toBe("工作 / 项目")
    expect(getParentFolderPath("工作")).toBeNull()
  })

  it("只返回指定目录的直属子目录", () => {
    const folders = buildVaultFolders([
      ...notes,
      { id: "4", folder: "工作 / 项目 / 客户端", title: "D" },
      { id: "5", folder: "生活 / 旅行", title: "E" },
    ] as Note[])

    expect(getDirectChildVaultFolders(folders, null).map(({ path }) => path)).toEqual(["工作", "生活"])
    expect(getDirectChildVaultFolders(folders, "工作").map(({ path }) => path)).toEqual([
      "工作 / 项目",
      "工作 / 会议",
    ])
    expect(getDirectChildVaultFolders(folders, "工作 / 项目").map(({ path }) => path)).toEqual([
      "工作 / 项目 / 客户端",
    ])
  })

  it("无论子目录首次出现多晚，都紧跟父目录按树形顺序输出", () => {
    const folders = buildVaultFolders([
      { id: "1", folder: "XIMA-AI", title: "首页" },
      { id: "2", folder: "Hobby", title: "爱好" },
      { id: "3", folder: "Person", title: "个人" },
      { id: "4", folder: "XIMA-AI / 2026H1绩效", title: "绩效" },
    ] as Note[])

    expect(folders.map(({ path }) => path)).toEqual([
      "XIMA-AI",
      "XIMA-AI / 2026H1绩效",
      "Hobby",
      "Person",
    ])
  })
})
