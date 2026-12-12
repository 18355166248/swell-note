import type { Note } from "@/types/note"

export const DEFAULT_TRASH_RETENTION_DAYS = 30

export type TrashRetentionDays = 7 | 30 | 90 | "forever"

export type TrashEntry = {
  deletedAt: number
  folderPath?: string
  id: string
  kind: "folder" | "note"
  notes: Note[]
  originalPath: string
  source: "local" | "webdav"
  trashedPath?: string
}

export function createTrashId() {
  return `trash-${Date.now()}-${crypto.randomUUID()}`
}

export function isTrashEntryExpired(
  entry: TrashEntry,
  retentionDays: TrashRetentionDays,
  now = Date.now(),
) {
  if (retentionDays === "forever") return false
  return now - entry.deletedAt >= retentionDays * 24 * 60 * 60 * 1_000
}

export function buildLocalTrashPath(entryId: string, originalPath: string) {
  const name = originalPath.replace(/\\/g, "/").split("/").filter(Boolean).pop()
  if (!name) throw new Error("回收站源路径无效")
  return `.swell-trash/${entryId}/${name}`
}

export function restoreWebDavNote(snapshot: Note, tombstone?: Note, remotePath = snapshot.remotePath): Note {
  if (!remotePath) throw new Error("无法确定要恢复的笔记路径")
  // 远端删除已完成或新稿从未上传，恢复时不能继续使用旧版本号。
  if (!tombstone && snapshot.contentLoaded === false) {
    throw new Error(`《${snapshot.title}》的回收站记录缺少正文，已阻止创建空笔记`)
  }
  if (!tombstone) return {
    ...snapshot,
    id: `webdav:${remotePath}`,
    operationBeforeDelete: undefined,
    pendingOperation: "create",
    previousRemotePath: undefined,
    readOnly: false,
    remotePath,
    revision: undefined,
    syncError: undefined,
    syncStatus: "modified",
    updatedAt: "已从回收站恢复 · 待同步",
  }

  // 删除本身也会标记 modified。用删除前的快照区分未上传编辑和已同步原文。
  const moving = tombstone.operationBeforeDelete === "move" || snapshot.pendingOperation === "move"
  const conflict = tombstone.syncStatus === "conflict" || snapshot.syncStatus === "conflict"
  return {
    ...tombstone,
    operationBeforeDelete: undefined,
    pendingOperation: moving ? "move" : undefined,
    previousRemotePath: moving ? tombstone.previousRemotePath ?? snapshot.previousRemotePath : undefined,
    syncError: conflict ? tombstone.syncError ?? snapshot.syncError : snapshot.syncError,
    syncStatus: conflict ? "conflict" : moving || snapshot.syncStatus === "modified" ? "modified" : "synced",
    updatedAt: "刚刚恢复",
  }
}
