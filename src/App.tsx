import type { CalendarDraft } from "@/services/calendar/calendar-notes"
import { saveCalendarDraft } from "@/services/calendar/calendar-save"
import { syncCompletionMessage } from "@/services/sync/sync-summary"
import { clearPersistedBlockDrafts } from "@/components/editor/block-edit-session"
import { isTauri } from "@tauri-apps/api/core"
import { flushLifecycleSave, registerLifecycleSave } from "@/services/vault/save-lifecycle"
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { Navigate, Route, Routes, useLocation, useMatch, useNavigate } from "react-router-dom"

import { batchWebDavPath, organizeNotes, type BatchOrganizeAction, type BatchOrganizeState } from "@/services/vault/batch-organize"
import { Workspace, type LibraryView } from "@/components/workspace/workspace"
import { AppInitializationState } from "@/components/app-initialization-state"
import {
  AboutSettingsPage,
  AppearanceSettingsPage,
  CacheSettingsPage,
  SettingsLayout,
  SettingsOverview,
  StorageMaintenancePage,
  SyncSettingsPage,
  TodoPage,
  TrashSettingsPage,
} from "@/components/routes/app-pages"
import { WebDavSettingsForm } from "@/components/settings/webdav-settings-form"
import { QuickWebDavConnectDialog } from "@/components/settings/quick-webdav-connect-dialog"
import { useLinkRepairDialog } from "@/components/workspace/link-repair-dialog"
import { FolderOrderConflictDialog } from "@/components/workspace/folder-order-conflict-dialog"
import { hasSavedWebDavConfig, loadWebDavConfig, type WebDavConfig } from "@/lib/webdav-config"
import { getNoteReturnRoute, getNotesListRoute } from "@/lib/note-routes"
import {
  isNoteMoveScopeCurrent,
  normalizeVaultPathIdentity,
  resolveRefreshedActiveNoteId,
  resolveRouteNoteId,
  resolveStableVaultNoteId,
  shouldAutoLoadRouteNote,
  shouldSyncMovedNoteRoute,
} from "@/lib/note-route-resolution"
import { findMissingNoteSuggestions } from "@/lib/missing-note-suggestions"
import {
  canSelectLocalVault,
  selectLocalVaultAdapter,
} from "@/services/vault/local-vault-adapter"
import {
  VaultConflictError,
  type VaultAsset,
  type VaultAdapter,
  type VaultFileEntry,
} from "@/services/vault/vault-adapter"
import { resolveVaultAssetPath } from "@/services/vault/vault-path"
import { buildAttachmentHref } from "@/services/vault/attachment-path"
import { LocalSaveCoordinator } from "@/services/vault/local-save-coordinator"
import {
  appendBlockMarkdown,
  canWriteVaultAttachments,
  writeVaultAttachments,
  type AttachmentWriteResult,
} from "@/services/vault/attachment-writer"
import {
  createAttachmentQueue,
  type AttachmentQueueFallbackResult,
  type AttachmentQueueTarget,
} from "@/services/vault/attachment-queue"
import { resolveAttachmentFallback } from "@/services/vault/attachment-target"
import { createWebDavVaultAdapter } from "@/services/vault/webdav-vault-adapter"
import { WebDavAuthenticationError, WebDavHttpError } from "@/services/webdav-client"
import { adoptRemoteConflictDocument, findRemoteConflictCandidates } from "@/services/sync/remote-conflict-recovery"
import { RemoteConflictDialog } from "@/components/workspace/remote-conflict-dialog"
import {
  cacheSyncedVaultAttachment,
  cacheVaultNoteDocuments,
  commitVaultDirectoryRename,
  createVaultCacheId,
  deleteVaultCache,
  deleteSyncedVaultAttachments,
  discardPendingVaultAttachments,
  listPendingVaultAttachments,
  listWorkingCopyAttachments,
  purgeTrashAttachments,
  listCachedNoteDocuments,
  listVaultCaches,
  loadVaultAttachment,
  loadCachedNoteDocument,
  loadLastVaultCache,
  loadVaultCache,
  queueVaultAttachment,
  renameCachedWebDavTag,
  remapVaultAttachmentNoteId,
  saveVaultCache,
  rememberVaultCache,
  saveVaultNoteQueueCheckpoint,
  saveVaultWorkingCopyEdit,
  searchCachedNoteDocuments,
  hydrateNoteFromCachedDocument,
  isIndexedDbConnectionLostError,
  updateVaultAttachmentStatus,
  type VaultCacheSnapshot,
  type VaultCacheSummary,
  type PendingWebDavDirectoryMove,
} from "@/services/cache/vault-cache"
import {
  loadCachePrivacyMode,
  prepareNotesForCache,
  saveCachePrivacyMode,
  type CachePrivacyMode,
} from "@/services/cache/cache-privacy"
import {
  extractWikiLinks,
  extractFrontmatter,
  findBacklinks,
  indexVaultFiles,
  normalizeNoteTarget,
} from "@/services/search/note-index"
import { sortNotes, type NoteSort } from "@/services/search/note-sort"
import { hasPendingNotePin, notePinQueueKey, syncNotePins } from "@/services/sync/note-pin-sync"
import { noteMatchesLibraryQuery } from "@/services/search/note-list-filter"
import {
  buildVaultFolders,
  noteBelongsDirectlyToFolder,
  noteBelongsToFolder,
} from "@/services/search/vault-folders"
import {
  createFolderRenamePlan,
  getFolderRenameTarget,
  isPendingDirectoryTree,
  remapWebDavNoteForDirectory,
  remapWebDavTrashForDirectory,
} from "@/services/search/folder-rename"
import { syncWebDavDirectoryQueue } from "@/services/sync/webdav-directory-queue"
import { resolveWebDavPhysicalPath } from "@/services/sync/webdav-physical-path"
import {
  clearNativeSearchIndex,
  rebuildNativeSearchIndex,
  searchNativeNoteIndex,
  supportsNativeSearchIndex,
  toNativeSearchEntry,
  upsertNativeSearchIndex,
} from "@/services/search/sqlite-note-index"
import {
  resolveQuickTaskTarget,
  setMarkdownTaskChecked,
  type MarkdownTask,
} from "@/services/tasks/markdown-tasks"
import { obsidianAnchorId, parseMarkdownNoteHref, splitWikiTarget } from "@/services/markdown/markdown-preview-utils"
import {
  resolveMarkdownMovedPath,
  rewriteMarkdownLinksForMoves,
  type MarkdownPathMove,
} from "@/services/markdown/markdown-link-rewrite"
import { buildNotePreview } from "@/services/markdown/note-preview"
import { parseEditableTags } from "@/services/markdown/note-tags"
import { renameTagInLocalVault, type TagRenameReport } from "@/services/markdown/local-tag-rename"
import { remapNoteVersions, saveNoteVersion } from "@/services/history/note-history"
import { backupFilename, createVaultBackup, parseVaultBackup } from "@/services/backup/vault-backup"
import { collectBackupInventory, type BackupIssue } from "@/services/backup/backup-inventory"
import { inspectVaultRestore, type VaultRestorePreview, type VaultRestoreResult } from "@/services/backup/vault-restore-preview"
import { exportNoteBundle, exportZipArchive } from "@/services/export/markdown-export"
import { createNoteExportBundle } from "@/services/export/note-export-bundle"
import { uniqueHistoryCopyPath } from "@/services/history/note-history-copy"
import { MAX_MARKDOWN_IMPORT_BYTES, sanitizeImportedMarkdownName, uniqueMarkdownPath } from "@/services/import/markdown-import"
import {
  deleteWebDavPassword,
  loadWebDavPassword,
  saveWebDavPassword,
} from "@/services/security/credential-store"
import {
  canReuseCachedContent,
  isWebDavWorkingCopy,
  remoteChangedFromBase,
  shouldReadVaultDocument,
} from "@/services/sync/webdav-working-copy"
import { syncWebDavNoteQueue } from "@/services/sync/webdav-note-queue"
import { buildAutoSyncQueueKey } from "@/services/sync/auto-sync-queue"
import { resolveFolderOrderConflict, syncFolderOrder, type FolderOrderSyncRunResult } from "@/services/sync/folder-order-sync"
import type { SyncProgress } from "@/services/sync/sync-progress"
import { summarizeWebDavSync } from "@/services/sync/sync-summary"
import { mergeMarkdownVersions } from "@/services/sync/three-way-merge"
import { appendSyncLog, clearSyncLog, loadSyncLog, type SyncLogEntry } from "@/services/sync/sync-log"
import {
  loadSyncPreferences,
  saveSyncPreferences,
  type AutoSyncMode,
} from "@/services/sync/sync-preferences"
import {
  buildLocalTrashPath,
  createTrashId,
  isTrashEntryExpired,
  restoreWebDavNote,
  type TrashEntry,
  type TrashRetentionDays,
} from "@/services/trash/trash-entry"
import { loadTrashRetention, saveTrashRetention } from "@/services/trash/trash-preferences"
import {
  applyColorMode,
  applyEditorDisplay,
  loadUiPreferences,
  saveUiPreferences,
  type ColorMode,
  type EditorDisplay,
  type MarkdownSourceMode,
  type NoteViewMode,
} from "@/services/preferences/ui-preferences"
import { applyFolderOrderToTree } from "@/services/preferences/folder-order-preferences"
import { useFolderOrder } from "@/services/preferences/use-folder-order"
import type { FolderOrderConflict } from "@/services/cache/folder-order-sync-store"
import {
  deriveDirectoryPath,
  deriveRemoteFolder,
  equalBytes,
  formatFileTimestamp,
  formatRemoteDate,
  getNoteSaveState,
  indexNoteContent,
  isDiscardableEmptyDraft,
  isEmptyDraftContent,
  parseRemoteTimestamp,
  readVaultDocuments,
  replaceFolderPrefix,
  sanitizeFolderName,
  toStorageDirectoryPath,
} from "@/services/app/app-note-utils"
import type { Note, NoteSaveState } from "@/types/note"
import { useKeyboardInset } from "@/components/use-keyboard-inset"
import "./App.css"

type ActiveCacheMeta = Pick<VaultCacheSnapshot, "id" | "label" | "lastSyncedAt" | "sourceKind">
type SyncRun = { cancelled: boolean }
type VaultSyncScope = {
  adapterIdentity: string
  cacheId: string
  isCurrent: () => boolean
}
type MarkdownLinkRepair = {
  changedCount: number
  content: string
  newPath: string
  noteId: string
  oldPath: string
}

type FolderOrderSyncStartSource = "automatic" | "explicit" | "passive"
type FolderOrderResolutionScope = {
  adapter: VaultAdapter
  cacheId: string
  requestId: number
}
type ScopedWebDavAuthenticationFailureOptions = {
  adapter: VaultAdapter
  cacheId: string
  config: WebDavConfig
  createCacheId: (identity: string) => Promise<string>
  deletePassword: (config: WebDavConfig) => Promise<void>
  isCurrent: () => boolean
  message: string
  onApply: (message: string, result: { credentialDeleted: boolean }) => void
}
type FolderOrderResolutionRequestOptions = {
  handleAuthenticationFailure: (message: string) => Promise<void>
  isCurrent: () => boolean
  onFinally: () => void
  resolve: () => Promise<FolderOrderSyncRunResult>
  showFailure: (message: string) => void
}

const CalendarPage = lazy(() => import("@/components/calendar/calendar-page"))

function hasMobileNavigationOverlay(value: unknown) {
  return typeof value === "object" && value !== null
    && (value as { mobileOverlay?: unknown }).mobileOverlay === "navigation"
}

export function buildFolderOrderConflictDialogId(
  cacheId: string | null | undefined,
  conflict: FolderOrderConflict | null,
) {
  if (!cacheId || !conflict) return null
  return JSON.stringify({
    cacheId,
    localGeneration: conflict.localGeneration,
    localOrder: conflict.localOrder,
    remoteChangeId: conflict.remoteChangeId,
    remoteExists: conflict.remoteExists,
    remoteOrder: conflict.remoteOrder,
  })
}

export function nextFolderOrderConflictDismissed(
  dismissedConflictId: string | null,
  source: FolderOrderSyncStartSource,
) {
  // 只有用户明确发起同步才重新给一次选择机会；后台自动同步和前台只读拉取都保持已关闭状态。
  return source === "explicit" ? null : dismissedConflictId
}

export function isCurrentFolderOrderResolution(
  scope: FolderOrderResolutionScope,
  current: {
    activeCacheMeta: ActiveCacheMeta | null
    requestId: number
    vaultSession: VaultAdapter | null
  },
) {
  return current.requestId === scope.requestId
    && current.vaultSession === scope.adapter
    && current.activeCacheMeta?.sourceKind === "webdav"
    && current.activeCacheMeta.id === scope.cacheId
}

export async function handleScopedWebDavAuthenticationFailure({
  adapter,
  cacheId,
  config,
  createCacheId,
  deletePassword,
  isCurrent,
  message,
  onApply,
}: ScopedWebDavAuthenticationFailureOptions) {
  // 排序冲突选择可能跨库悬挂；删除凭据和断开连接都必须确认仍属于发起库。
  if (!isCurrent()) return
  const configIdentity = createWebDavVaultAdapter(config, "").cacheIdentity
  const configCacheId = await createCacheId(configIdentity).catch(() => null)
  if (!isCurrent()) return
  const canDeleteCredential = configIdentity === adapter.cacheIdentity && configCacheId === cacheId
  if (!canDeleteCredential) {
    // 设置页可能已保存另一个 WebDAV 配置；此时只提示当前排序请求失效，不能删除新配置的凭据。
    onApply(message, { credentialDeleted: false })
    return
  }
  await deletePassword(config).catch(() => undefined)
  if (!isCurrent()) return
  onApply(message, { credentialDeleted: true })
}

export async function runFolderOrderResolutionRequest({
  handleAuthenticationFailure,
  isCurrent,
  onFinally,
  resolve,
  showFailure,
}: FolderOrderResolutionRequestOptions) {
  try {
    const result = await resolve()
    if (!isCurrent()) return
    if (result.outcome === "error") showFailure(result.message ?? "文件夹排序同步失败，本机修改已保留")
    // outcome 为 conflict 时对话框保持打开并展示刷新后的候选；其余结果由订阅清掉冲突后自动关闭。
  } catch (error) {
    if (!isCurrent()) return
    if (error instanceof WebDavAuthenticationError) {
      await handleAuthenticationFailure("坚果云应用密码已失效，请输入新密码；本地修改仍安全保留")
    } else {
      showFailure(error instanceof Error ? error.message : "文件夹排序同步失败，本机修改已保留")
    }
  } finally {
    if (isCurrent()) onFinally()
  }
}

function App() {
  // 键盘高度写在根节点上，工作区、设置页和各类弹层都要靠它避让，所以挂在应用最外层而不是某个页面里。
  useKeyboardInset()
  const navigate = useNavigate()
  const location = useLocation()
  const locationRef = useRef(location)
  locationRef.current = location
  const notesLibraryRouteMatch = useMatch("/notes")
  const folderRouteMatch = useMatch("/notes/folder/:folderPath")
  const noteRouteMatch = useMatch("/notes/:noteId")
  const noteRouteMatchRef = useRef(noteRouteMatch)
  noteRouteMatchRef.current = noteRouteMatch
  const viewRouteMatch = useMatch("/notes/view/:view")
  const isNotesLibraryRoute = notesLibraryRouteMatch !== null
  const mobileScreen = noteRouteMatch ? "editor" as const
    : folderRouteMatch || viewRouteMatch ? "notes" as const : "library" as const
  const [notes, setNotes] = useState<Note[]>([])
  const [vaultDirectories, setVaultDirectories] = useState<string[]>([])
  const [pendingWebDavDirectories, setPendingWebDavDirectories] = useState<string[]>([])
  const [pendingWebDavDirectoryMoves, setPendingWebDavDirectoryMoves] = useState<PendingWebDavDirectoryMove[]>([])
  const [trashEntries, setTrashEntries] = useState<TrashEntry[]>([])
  const [trashRetention, setTrashRetention] = useState<TrashRetentionDays>(loadTrashRetention)
  const [activeNoteId, setActiveNoteId] = useState("")
  const discardingDraftIdsRef = useRef(new Set<string>())
  const pendingNoteRouteMove = useRef<{ from: string; to: string } | null>(null)
  const [query, setQuery] = useState("")
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null)
  const [nestedFolderNotesPath, setNestedFolderNotesPath] = useState<string | null>(null)
  const [libraryView, setLibraryView] = useState<LibraryView>("all")
  const [noteSort, setNoteSort] = useState<NoteSort>("updated-desc")
  const [selectedTag, setSelectedTag] = useState<string | null>(null)
  const [noteViewMode, setNoteViewMode] = useState<NoteViewMode>(() => loadUiPreferences().noteViewMode)
  const [markdownSourceMode, setMarkdownSourceMode] = useState<MarkdownSourceMode>(() => loadUiPreferences().markdownSourceMode)
  const [colorMode, setColorMode] = useState<ColorMode>(() => loadUiPreferences().colorMode)
  const [editorDisplay, setEditorDisplay] = useState<EditorDisplay>(() => {
    const { editorFontSize, editorLineWidth, editorLineHeight } = loadUiPreferences()
    return { editorFontSize, editorLineWidth, editorLineHeight }
  })
  const changeEditorDisplay = useCallback((display: EditorDisplay) => {
    setEditorDisplay(display)
    saveUiPreferences(display)
  }, [])
  useEffect(() => applyEditorDisplay(editorDisplay), [editorDisplay])
  const changeNoteViewMode = useCallback((mode: NoteViewMode) => {
    setNoteViewMode(mode)
    saveUiPreferences({ noteViewMode: mode })
  }, [])
  // 正文呈现方式是本机编辑偏好：写成偏好而不写进笔记，也不随笔记同步到远端。
  const changeMarkdownSourceMode = useCallback((mode: MarkdownSourceMode) => {
    setMarkdownSourceMode(mode)
    saveUiPreferences({ markdownSourceMode: mode })
  }, [])
  // 新建笔记必须落在统一画布：空白笔记在锁定态下无从输入。
  // 这里只切当前视图，不写入偏好，用户显式选择的只读偏好在下次启动时依然生效。
  const openNoteViewForEditing = useCallback(() => setNoteViewMode("unified"), [])
  const changeColorMode = useCallback((mode: ColorMode) => {
    setColorMode(mode)
    saveUiPreferences({ colorMode: mode })
  }, [])
  const [isCreatingNote, setIsCreatingNote] = useState(false)
  const [isManagingNote, setIsManagingNote] = useState(false)
  const [isOpeningVault, setIsOpeningVault] = useState(false)
  const [isRefreshingVault, setIsRefreshingVault] = useState(false)
  const [syncEditableCacheId, setSyncEditableCacheId] = useState<string | null>(null)
  const [vaultError, setVaultError] = useState<string | null>(null)
  const conflictResolutionBusyRef = useRef(false)
  const conflictResolutionDoneRef = useRef<Promise<void> | null>(null)
  const [isResolvingConflict, setIsResolvingConflict] = useState(false)
  const [remoteConflictChoice, setRemoteConflictChoice] = useState<{
    cacheId: string; noteId: string; sourcePath: string; candidates: VaultFileEntry[]
  } | null>(null)
  const [webDavConfigured, setWebDavConfigured] = useState(hasSavedWebDavConfig)
  const [quickConnectOpen, setQuickConnectOpen] = useState(false)
  const [vaultNoteCount, setVaultNoteCount] = useState(0)
  const [vaultSession, setVaultSession] = useState<VaultAdapter | null>(null)
  const [vaultCaches, setVaultCaches] = useState<VaultCacheSummary[]>([])
  const [activeCacheMeta, setActiveCacheMeta] = useState<ActiveCacheMeta | null>(null)
  const [cacheReady, setCacheReady] = useState(false)
  const [cacheInitializationError, setCacheInitializationError] = useState<string | null>(null)
  const [cacheLoadAttempt, setCacheLoadAttempt] = useState(0)
  const [loadingNoteIds, setLoadingNoteIds] = useState<Set<string>>(() => new Set())
  const [noteLoadErrors, setNoteLoadErrors] = useState<Record<string, string>>({})
  const [cachePrivacyMode, setCachePrivacyMode] = useState<CachePrivacyMode>(loadCachePrivacyMode)
  const [saveStates, setSaveStates] = useState<Record<string, NoteSaveState>>({})
  const [indexProgress, setIndexProgress] = useState<{ indexed: number; total: number } | null>(null)
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  )
  const [autoSyncMode, setAutoSyncMode] = useState<AutoSyncMode>(() => loadSyncPreferences().autoSyncMode)
  const [syncLogs, setSyncLogs] = useState<SyncLogEntry[]>(loadSyncLog)
  const [pendingAttachmentCount, setPendingAttachmentCount] = useState(0)
  const [failedAttachmentCount, setFailedAttachmentCount] = useState(0)
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null)
  const [syncFailure, setSyncFailure] = useState<string | null>(null)
  const showSyncFailure = useCallback((message: string) => {
    // WKWebView 的 IndexedDB 断连只抛英文系统信息，重试无效，翻译成可操作的提示。
    const display = isIndexedDbConnectionLostError(message)
      ? "本地数据库连接已被系统中断，请完全退出应用重新打开后再同步"
      : message
    setVaultError(display)
    setSyncFailure(display)
  }, [])
  const [nativeSearchResult, setNativeSearchResult] = useState<{ paths: Set<string>; query: string } | null>(null)
  const saveTimersRef = useRef(new Map<string, number>())
  const pendingLocalSavesRef = useRef(new Map<string, () => void>())
  const localSaveErrorsRef = useRef(new Map<string, string>())
  const localSaveCoordinatorRef = useRef(new LocalSaveCoordinator())
  const loadingNoteIdsRef = useRef(new Set<string>())
  const revisionByPathRef = useRef(new Map<string, string | undefined>())
  const indexGenerationRef = useRef(0)
  const latestCacheSnapshotRef = useRef<VaultCacheSnapshot | null>(null)
  const cacheSnapshotWritesRef = useRef<Promise<void>>(Promise.resolve())
  const creatingNoteRef = useRef(false)
  const batchOrganizeRef = useRef(false)
  const webDavTagRenameRef = useRef(false)
  const activeCacheIdRef = useRef<string | null>(null)
  const restoreScopeRef = useRef({ cacheId: null as string | null, noteId: "", generation: 0 })
  const noteContentRevisionRef = useRef(new Map<string, number>())
  const restoringVersionRef = useRef(false)
  const creatingHistoryCopyRef = useRef(false)
  const pendingDirectoryMovesRef = useRef<PendingWebDavDirectoryMove[]>([])
  const notesRef = useRef(notes)
  const previousOnlineRef = useRef(isOnline)
  const activeSyncRunRef = useRef<SyncRun | null>(null)
  const syncEditableCacheIdRef = useRef<string | null>(null)
  const liveEditWritesRef = useRef<Promise<void>>(Promise.resolve())
  const liveEditWriteErrorRef = useRef<unknown>(null)
  const syncScopeSequenceRef = useRef(0)
  const vaultMutationBarrierRef = useRef(0)
  const attemptedAutoSyncQueueRef = useRef<string | null>(null)
  const autoSyncQueueKeyRef = useRef("")
  const pendingWikiAnchorRef = useRef("")
  const passiveWebDavReaderRef = useRef<Promise<VaultAdapter | null> | null>(null)
  // 前台只读拉取按库节流（30 秒）；显式同步不经过该限流。
  const folderOrderForegroundPullAtRef = useRef(new Map<string, number>())
  const folderOrderResolutionRequestRef = useRef(0)
  const [folderOrderConflictDismissed, setFolderOrderConflictDismissed] = useState<string | null>(null)
  const [folderOrderResolving, setFolderOrderResolving] = useState(false)

  const invalidateLocalSaveContext = useCallback(() => {
    for (const timer of saveTimersRef.current.values()) window.clearTimeout(timer)
    saveTimersRef.current.clear()
    pendingLocalSavesRef.current.clear()
    localSaveErrorsRef.current.clear()
    // 已进入原生文件 API 的 Promise 无法取消；递增代际后，它们只能完成旧写入，不能回填当前 Vault 状态。
    localSaveCoordinatorRef.current.invalidate()
  }, [])
  const restoredCredentialCacheIdRef = useRef<string | null>(null)
  const refreshVaultRef = useRef<(noteIds?: ReadonlySet<string>, options?: { automatic?: boolean }) => Promise<void>>(async () => undefined)
  notesRef.current = notes
  activeCacheIdRef.current = activeCacheMeta?.id ?? null
  if (restoreScopeRef.current.cacheId !== (activeCacheMeta?.id ?? null) || restoreScopeRef.current.noteId !== activeNoteId) {
    // A→B→A 也算目标切换；仅比较最终 ID 会让旧异步恢复误以为仍在原现场。
    restoreScopeRef.current = { cacheId: activeCacheMeta?.id ?? null, noteId: activeNoteId, generation: restoreScopeRef.current.generation + 1 }
  }
  pendingDirectoryMovesRef.current = pendingWebDavDirectoryMoves

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const applyCurrentMode = () => applyColorMode(colorMode, media.matches)
    applyCurrentMode()
    if (colorMode !== "system") return

    // 跟随系统时持续监听外观变化；手动选色后立即解绑，避免系统主题覆盖用户选择。
    media.addEventListener("change", applyCurrentMode)
    return () => media.removeEventListener("change", applyCurrentMode)
  }, [colorMode])

  useEffect(() => {
    // 切换缓存可能意味着切换 WebDAV 账号或根目录，旧读取器不能跨笔记库复用。
    passiveWebDavReaderRef.current = null
  }, [activeCacheMeta?.id])

  const applyCachedSnapshot = useCallback((snapshot: VaultCacheSnapshot) => {
    // 缓存恢复时主动断开运行时适配器，确保离线浏览不会误走本地文件或 WebDAV 写入链路。
    // 新的库选择会使所有旧库异步同步作用域失效；旧库可落自己的检查点，但不能再改当前 UI。
    syncScopeSequenceRef.current += 1
    invalidateLocalSaveContext()
    revisionByPathRef.current.clear()
    indexGenerationRef.current += 1

    const cachedNotes = snapshot.notes.map((note) => {
      const contentIndex = note.contentLoaded && !note.tags ? indexNoteContent(note.content) : undefined
      return {
        ...note,
        ...contentIndex,
        content: note.contentLoaded
          ? note.content
          : "# 正文尚未缓存\n\n重新连接原笔记库后，可以读取这篇文档的完整内容。",
        contentLoaded: note.contentLoaded,
        // 旧缓存会在恢复时补建 Frontmatter/标签索引，不要求用户重新下载整个笔记库。
        readOnly: note.format === "canvas" || (note.source === "webdav" ? !note.contentLoaded : true),
        syncStatus: note.source === "webdav"
          ? note.syncStatus ?? (note.contentLoaded ? "synced" : undefined)
          : note.syncStatus,
      }
    })
    const restoredActiveId = cachedNotes.some((note) => note.id === snapshot.activeNoteId && note.pendingOperation !== "delete")
      ? snapshot.activeNoteId
      : cachedNotes.find((note) => note.pendingOperation !== "delete")?.id ?? ""

    setVaultSession(null)
    setActiveCacheMeta({
      id: snapshot.id,
      label: snapshot.label,
      lastSyncedAt: snapshot.lastSyncedAt,
      sourceKind: snapshot.sourceKind,
    })
    setNotes(cachedNotes)
    setVaultDirectories(snapshot.directories ?? [])
    setPendingWebDavDirectories(snapshot.pendingDirectories ?? [])
    setPendingWebDavDirectoryMoves(snapshot.pendingDirectoryMoves ?? [])
    setTrashEntries(snapshot.trash ?? [])
    setActiveNoteId(restoredActiveId)
    setVaultNoteCount(cachedNotes.filter((note) => note.pendingOperation !== "delete").length)
    setSelectedFolder(null)
    setQuery("")
    setIndexProgress(null)
    setSaveStates(Object.fromEntries(cachedNotes.map((note) => [note.id, getNoteSaveState(note)])))
    setLoadingNoteIds(new Set())
    setNoteLoadErrors({})
    setVaultError(null)
  }, [invalidateLocalSaveContext])

  useEffect(() => {
    let cancelled = false
    setCacheInitializationError(null)
    // IndexedDB 是本机离线快照；这里只恢复笔记数据与最后位置，不存储 WebDAV 密码或连接实例。
    void Promise.all([loadLastVaultCache({ hydrate: "active" }), listVaultCaches()])
      .then(([snapshot, caches]) => {
        if (cancelled) return
        setVaultCaches(caches)
        if (snapshot) applyCachedSnapshot(snapshot)
      })
      .catch((error) => {
        if (!cancelled) setCacheInitializationError(error instanceof Error ? error.message : "读取离线缓存失败")
      })
      .finally(() => {
        if (!cancelled) setCacheReady(true)
      })
    return () => { cancelled = true }
  }, [applyCachedSnapshot, cacheLoadAttempt])

  useEffect(() => {
    if (!activeCacheMeta) {
      restoredCredentialCacheIdRef.current = null
      return
    }
    if (!cacheReady || activeCacheMeta.sourceKind !== "webdav" || vaultSession || !isOnline || !webDavConfigured) return
    if (restoredCredentialCacheIdRef.current === activeCacheMeta.id) return
    restoredCredentialCacheIdRef.current = activeCacheMeta.id
    let cancelled = false
    const config = loadWebDavConfig()

    // 原生安装版只恢复适配器，不在启动时写云端；用户点击同步后仍走版本校验与冲突合并链路。
    void loadWebDavPassword(config)
      .then(async (password) => {
        if (!password || cancelled) return
        const adapter = createWebDavVaultAdapter(config, password)
        const cacheId = await createVaultCacheId(adapter.cacheIdentity)
        if (!cancelled && cacheId === activeCacheMeta.id) {
          setVaultSession(adapter)
          setVaultError(null)
          // 启动恢复成功后只读拉取排序配置；不写云端，失败只记入工作副本，不弹登录框。
          void syncFolderOrder({ adapter, allowUpload: false, cacheId }).catch(() => undefined)
        }
      })
      .catch(() => {
        if (!cancelled) setVaultError("无法读取系统安全存储，本地缓存仍可使用；同步时可重新输入密码")
      })

    return () => { cancelled = true }
  }, [activeCacheMeta, cacheReady, isOnline, vaultSession, webDavConfigured])

  useEffect(() => {
    if (!cacheReady || !activeCacheMeta || creatingNoteRef.current) return
    if (conflictResolutionBusyRef.current) return
    // 显式同步的检查点拥有缓存写权；旧渲染产生的整库防抖快照不能覆盖新 ETag。
    if (activeSyncRunRef.current && activeCacheIdRef.current === activeCacheMeta.id) return
    if (batchOrganizeRef.current || (webDavTagRenameRef.current && activeCacheMeta.sourceKind === "webdav")) return
    const snapshot: VaultCacheSnapshot = {
      ...activeCacheMeta,
      activeNoteId,
      directories: vaultDirectories,
      pendingDirectories: pendingWebDavDirectories,
      pendingDirectoryMoves: pendingWebDavDirectoryMoves,
      notes: prepareNotesForCache(notes, cachePrivacyMode),
      savedAt: Date.now(),
      trash: trashEntries,
    }
    latestCacheSnapshotRef.current = snapshot
    const timer = window.setTimeout(() => {
      // 清除/切库/原子目录重命名都会替换 ref；旧闭包不得把过期快照重新写回。
      if (latestCacheSnapshotRef.current !== snapshot || creatingNoteRef.current) return
      if (conflictResolutionBusyRef.current) return
      if (activeSyncRunRef.current && activeCacheIdRef.current === snapshot.id) return
      if (batchOrganizeRef.current || (webDavTagRenameRef.current && snapshot.sourceKind === "webdav")) return
      // 内容读取、收藏、置顶和本地编辑后统一刷新离线快照；敏感凭据不属于 Note 模型，因此不会进入缓存。
      const write = saveVaultCache(snapshot)
        .then(listVaultCaches)
        .then(setVaultCaches)
        .catch((error) => setVaultError(error instanceof Error ? error.message : "保存离线缓存失败"))
      cacheSnapshotWritesRef.current = write
    }, 450)
    return () => window.clearTimeout(timer)
  }, [activeCacheMeta, activeNoteId, cachePrivacyMode, cacheReady, isCreatingNote, isManagingNote, isResolvingConflict, notes, pendingWebDavDirectories, pendingWebDavDirectoryMoves, trashEntries, vaultDirectories])

  useEffect(() => {
    if (!activeCacheMeta || activeCacheMeta.sourceKind !== "webdav") {
      setPendingAttachmentCount(0)
      setFailedAttachmentCount(0)
      return
    }
    let cancelled = false
    void listPendingVaultAttachments(activeCacheMeta.id, { notes: notesRef.current, trash: trashEntries })
      .then((entries) => {
        if (cancelled) return
        setPendingAttachmentCount(entries.length)
        setFailedAttachmentCount(entries.filter((entry) => entry.status === "failed").length)
      })
      .catch(() => {
        if (cancelled) return
        setPendingAttachmentCount(0)
        setFailedAttachmentCount(0)
      })
    return () => { cancelled = true }
  }, [activeCacheMeta, trashEntries])

  useEffect(() => registerLifecycleSave(async () => {
    // 定时器里的内容就是最近一笔待保存正文；先转为实际任务，再等待路径队列排空。
    do {
      for (const save of [...pendingLocalSavesRef.current.values()]) save()
      await localSaveCoordinatorRef.current.drain()
    } while (pendingLocalSavesRef.current.size)
    await liveEditWritesRef.current
    if (liveEditWriteErrorRef.current) throw liveEditWriteErrorRef.current
    await cacheSnapshotWritesRef.current
    // 冲突恢复会替换笔记身份；后台/关闭保存必须等内存与持久化检查点一同完成，不能写回旧副本。
    await conflictResolutionDoneRef.current
    const snapshot = latestCacheSnapshotRef.current
    if (snapshot && !activeSyncRunRef.current) {
      await saveVaultCache({ ...snapshot, notes: prepareNotesForCache(notesRef.current, cachePrivacyMode), savedAt: Date.now() })
    }
    if (localSaveErrorsRef.current.size) throw new Error([...localSaveErrorsRef.current.values()][0])
  }), [cachePrivacyMode])

  useEffect(() => {
    const saveWhenHidden = () => {
      if (document.visibilityState === "hidden") void flushLifecycleSave("background").catch((error) => {
        setVaultError(error instanceof Error ? error.message : "后台保存失败，修改仍需重新保存")
      })
    }
    const saveOnPageHide = () => { void flushLifecycleSave("background").catch(() => undefined) }
    document.addEventListener("visibilitychange", saveWhenHidden)
    window.addEventListener("pagehide", saveOnPageHide)
    return () => {
      document.removeEventListener("visibilitychange", saveWhenHidden)
      window.removeEventListener("pagehide", saveOnPageHide)
    }
  }, [])

  useEffect(() => {
    if (!isTauri() || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) return
    let disposed = false, allowClose = false, closing = false
    let unlisten: (() => void) | undefined
    let unlistenExit: (() => void) | undefined
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const appWindow = getCurrentWindow()
      const stop = await appWindow.onCloseRequested((event) => {
        if (allowClose) return
        event.preventDefault()
        if (closing) return
        closing = true
        // 正常关闭可等待落盘；错误时留在原窗口，避免把保存失败变成不可恢复的退出。
        void flushLifecycleSave("close").then(async () => {
          if (disposed) return
          if (activeSyncRunRef.current) throw new Error("同步仍在进行，请先安全停止同步再关闭")
          allowClose = true
          try { await appWindow.close() } catch (error) { allowClose = false; throw error }
        }).catch((error) => setVaultError(error instanceof Error ? error.message : "保存失败，暂未关闭窗口"))
          .finally(() => { closing = false })
      })
      if (disposed) stop()
      else unlisten = stop
      const { listen } = await import("@tauri-apps/api/event")
      const stopExit = await listen("swell:request-saved-exit", () => {
        if (closing) return
        closing = true
        // Cmd+Q 由 Rust 暂停退出，使用与普通关闭一致的落盘流程；失败保留原窗口。
        void flushLifecycleSave("close").then(async () => {
          if (disposed) return
          if (activeSyncRunRef.current) throw new Error("同步仍在进行，请先安全停止同步再退出")
          const { invoke } = await import("@tauri-apps/api/core")
          await invoke("complete_saved_exit")
        }).catch((error) => setVaultError(error instanceof Error ? error.message : "保存失败，暂未退出应用"))
          .finally(() => { closing = false })
      })
      if (disposed) stopExit()
      else unlistenExit = stopExit
    }).catch((error) => setVaultError(error instanceof Error ? error.message : "无法启用退出保存保护"))
    return () => { disposed = true; unlisten?.(); unlistenExit?.() }
  }, [])

  // 应用从后台回到前台：按库节流（≥30 秒）只读拉取排序配置，不写云端；离线或无凭据时保持本地显示。
  useEffect(() => {
    const pullFolderOrderWhenVisible = () => {
      if (document.visibilityState !== "visible" || !isOnline) return
      if (vaultSession?.kind !== "webdav" || activeCacheMeta?.sourceKind !== "webdav") return
      const cacheId = activeCacheMeta.id
      const now = Date.now()
      const lastPullAt = folderOrderForegroundPullAtRef.current.get(cacheId) ?? 0
      if (now - lastPullAt < 30_000) return
      folderOrderForegroundPullAtRef.current.set(cacheId, now)
      void syncFolderOrder({ adapter: vaultSession, allowUpload: false, cacheId }).catch(() => undefined)
    }
    document.addEventListener("visibilitychange", pullFolderOrderWhenVisible)
    return () => document.removeEventListener("visibilitychange", pullFolderOrderWhenVisible)
  }, [activeCacheMeta, isOnline, vaultSession])

  useEffect(() => () => {
    invalidateLocalSaveContext()
  }, [invalidateLocalSaveContext])

  useEffect(() => {
    const updateNetworkState = () => setIsOnline(navigator.onLine)
    window.addEventListener("online", updateNetworkState)
    window.addEventListener("offline", updateNetworkState)
    return () => {
      window.removeEventListener("online", updateNetworkState)
      window.removeEventListener("offline", updateNetworkState)
    }
  }, [])

  useEffect(() => {
    if (!cacheReady) return
    // 详情路由保留进入前的目录上下文；只有明确进入列表或笔记库路由时才重建筛选状态。
    if (noteRouteMatch?.params.noteId) return
    if (folderRouteMatch?.params.folderPath) {
      setLibraryView("all")
      setSelectedFolder(decodeURIComponent(folderRouteMatch.params.folderPath))
      return
    }
    const routeView = viewRouteMatch?.params.view
    if (routeView === "all" || routeView === "recent" || routeView === "starred") {
      setLibraryView(routeView)
      setSelectedFolder(null)
      return
    }
    if (isNotesLibraryRoute) {
      setLibraryView("all")
      setSelectedFolder(null)
    }
  }, [cacheReady, folderRouteMatch?.params.folderPath, isNotesLibraryRoute, noteRouteMatch?.params.noteId, viewRouteMatch?.params.view])

  useEffect(() => {
    if (!["/todos", "/calendar"].includes(location.pathname) || !activeCacheMeta) return
    let cancelled = false
    // 待办与日历需要跨笔记读取正文；仅进入聚合页时恢复缓存，普通目录浏览保持元数据常驻。
    void listCachedNoteDocuments(activeCacheMeta.id).then((documents) => {
      if (cancelled) return
      const byNoteId = new Map(documents.map((document) => [document.noteId, document]))
      setNotes((current) => current.map((note) => {
        if (note.contentLoaded || note.syncStatus === "modified" || note.syncStatus === "conflict") return note
        const document = byNoteId.get(note.id)
        return document
          ? {
              ...hydrateNoteFromCachedDocument(note, document),
              readOnly: note.source === "webdav" ? false : note.readOnly,
            }
          : note
      }))
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [activeCacheMeta, location.pathname])

  const deferredQuery = useDeferredValue(query)
  const normalizedQuery = deferredQuery.trim().toLocaleLowerCase()
  const availableNotes = useMemo(
    () => notes.filter((note) => note.pendingOperation !== "delete"),
    [notes],
  )
  const activeNote = notes.find((note) => note.id === activeNoteId) ?? null
  const folders = useMemo(
    () => buildVaultFolders(availableNotes, vaultDirectories),
    [availableNotes, vaultDirectories],
  )
  // 侧栏选中项与列表内容的唯一来源，都不直接读 selectedFolder。
  // 跟随当前打开的笔记所在目录（打开的是哪个文件，左边就选中哪个目录）：
  // 进入详情前残留的 selectedFolder 代表上一次的浏览位置，此时让位给笔记自身的目录。
  // 笔记的目录可能已被重命名或删除，必须确认它仍在目录树里，否则会选中一个不存在的行。
  // recent/starred 是用户显式选择的跨目录视图，不跟随，免得打开一篇笔记就把视图切走。
  const followedFolder = libraryView === "all" && activeNote?.folder
    && folders.some((folder) => folder.path === activeNote.folder)
    ? activeNote.folder
    : null
  // `/notes` 是启动落点：恢复出来的笔记在右栏开着，左侧就跟随它所在的目录。
  // 只有确实没有可跟随的笔记时才落回未选中——那才是空态引导要出场的场合，
  // 不能按 URL 一律判空，否则启动时会一边开着笔记一边清空侧栏和列表。
  // 列表路由沿用用户当次点击的结果，不能用 `selectedFolder ?? followedFolder`：
  // 从目录进入、但笔记属于另一个目录时，残留的 selectedFolder 会盖住跟随结果。
  const effectiveFolder = noteRouteMatch || isNotesLibraryRoute
    ? followedFolder
    : selectedFolder
  // 空态只认「没有目录上下文」这一件事，与它是不是 `/notes` 无关：
  // `/notes` 有笔记可跟随时照常展示列表，`/notes/view/all` 也永远不会命中这里。
  const hasNoFolderSelection = isNotesLibraryRoute && effectiveFolder === null
  // 聚合偏好绑定到具体路径：切目录时无需等待 effect 即可恢复“仅当前层”，避免旧内容闪现。
  const includeNestedFolderNotes = Boolean(effectiveFolder && nestedFolderNotesPath === effectiveFolder)
  // 目录筛选、标签筛选、视图筛选和排序都要扫全库，随手一个菜单开合都重算的话，
  // 笔记一多就会拖慢每一次交互；这里逐层缓存，只有真正相关的输入变了才重跑。
  const folderNotes = useMemo(() => effectiveFolder
    ? availableNotes.filter((note) => includeNestedFolderNotes
      ? noteBelongsToFolder(note, effectiveFolder)
      : noteBelongsDirectlyToFolder(note, effectiveFolder))
    : availableNotes, [availableNotes, effectiveFolder, includeNestedFolderNotes])
  const taggedNotes = useMemo(() => selectedTag
    ? folderNotes.filter((note) => note.tags?.includes(selectedTag))
    : folderNotes, [folderNotes, selectedTag])
  const libraryNotes = useMemo(() => libraryView === "recent"
    ? sortNotes(taggedNotes, "updated-desc", { pinnedFirst: false }).slice(0, 32)
    : libraryView === "starred"
      ? taggedNotes.filter((note) => note.starred)
      : taggedNotes, [libraryView, taggedNotes])
  const availableTags = useMemo(
    () => [...new Set(availableNotes.flatMap((note) => note.tags ?? []))].sort((left, right) => left.localeCompare(right)),
    [availableNotes],
  )
  const nativeSearchPaths = nativeSearchResult?.query === normalizedQuery
    ? nativeSearchResult.paths
    : null
  const filteredNotes = useMemo(() => normalizedQuery
    ? libraryNotes.filter((note) => noteMatchesLibraryQuery(note, normalizedQuery, nativeSearchPaths))
    : libraryNotes, [libraryNotes, nativeSearchPaths, normalizedQuery])
  const visibleNotes = useMemo(() => sortNotes(filteredNotes, noteSort), [filteredNotes, noteSort])
  const requestedNoteId = resolveRouteNoteId(noteRouteMatch?.params.noteId, notes.map((note) => note.id))
  const missingNoteRoute = Boolean(cacheReady && requestedNoteId && !notes.some((note) => note.id === requestedNoteId) && pendingNoteRouteMove.current?.from !== requestedNoteId)
  const missingNoteSuggestions = useMemo(
    () => missingNoteRoute ? findMissingNoteSuggestions(requestedNoteId, availableNotes) : [],
    [availableNotes, missingNoteRoute, requestedNoteId],
  )
  // 待办页与快速添加共用同一个目标，避免界面提示与实际写入的文件不一致。
  const quickTaskTarget = useMemo(
    () => resolveQuickTaskTarget(activeNote, availableNotes),
    [activeNote, availableNotes],
  )
  const backlinks = useMemo(() => findBacklinks(availableNotes, activeNote), [activeNote, availableNotes])
  const connected = vaultSession !== null && vaultNoteCount > 0
  const starredNoteCount = useMemo(
    () => availableNotes.filter((note) => note.starred).length,
    [availableNotes],
  )
  // 兜底状态对象不能在渲染里现造：编辑器面板靠 memo 跳过与自己无关的重渲染，
  // 每次都换一个新对象等于把这层 memo 直接废掉。
  const activeSaveState = useMemo<NoteSaveState>(
    () => saveStates[activeNoteId] ?? { status: activeNote ? getNoteSaveState(activeNote).status : "saved" },
    [activeNote, activeNoteId, saveStates],
  )

  useEffect(() => {
    if (!activeCacheMeta || !activeNote?.remotePath || !activeNote.contentLoaded || !supportsNativeSearchIndex()) return
    const timer = window.setTimeout(() => {
      void upsertNativeSearchIndex(activeCacheMeta.id, [{
        content: activeNote.content,
        noteId: activeNote.remotePath!,
        path: activeNote.remotePath!,
        tags: activeNote.tags?.join(" ") ?? "",
        title: activeNote.title,
      }]).catch(() => undefined)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [activeCacheMeta, activeNote?.content, activeNote?.contentLoaded, activeNote?.remotePath, activeNote?.tags, activeNote?.title])

  useEffect(() => {
    if (!normalizedQuery || !activeCacheMeta) {
      setNativeSearchResult(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      const search = supportsNativeSearchIndex()
        ? searchNativeNoteIndex(activeCacheMeta.id, normalizedQuery)
        : searchCachedNoteDocuments(activeCacheMeta.id, normalizedQuery)
      void search
        .then((paths) => {
          if (!cancelled && paths) setNativeSearchResult({ paths: new Set(paths), query: normalizedQuery })
        })
        .catch(() => { if (!cancelled) setNativeSearchResult(null) })
    }, 120)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [activeCacheMeta, normalizedQuery])
  const connectionLabel = vaultSession?.kind === "webdav"
    ? "已连接坚果云"
    : vaultSession
      ? "已打开本地笔记库"
      : activeCacheMeta?.label ?? "配置 WebDAV"
  // 目录顺序按稳定缓存标识隔离：activeCacheMeta.id 由笔记库身份派生，同一库的桌面/移动布局共享。
  // 只有在完全没有库（也就没有目录可排）时才落到 label 兜底，不会把顺序写进其他库。
  const folderOrderKey = activeCacheMeta?.id ?? `library:${connectionLabel}`
  // WebDAV 库的排序以 IndexedDB 工作副本为事实来源并可跨设备同步；本地库保持本机 v1 排序，不参与上传。
  const folderOrderSyncCacheId = activeCacheMeta?.sourceKind === "webdav" ? activeCacheMeta.id : null
  const { folderOrder, folderOrderSync, migrateFolderOrderPath, updateFolderOrder } = useFolderOrder(folderOrderKey, folderOrderSyncCacheId)
  // 顶层顺序应用在完整目录树上，子树随父目录整体移动；可见目录只是这棵有序树按展开状态的裁剪。
  const orderedFolders = useMemo(() => applyFolderOrderToTree(folders, folderOrder), [folders, folderOrder])

  const cached = !vaultSession && activeCacheMeta !== null && vaultNoteCount > 0
  const syncSummary = useMemo(() => summarizeWebDavSync(notes), [notes])
  // 一份排序配置算一个待处理项目（不按目录条目计数）；冲突单独展示，不计入待处理数。
  const folderOrderPendingCount = folderOrderSync && (folderOrderSync.status === "pending" || folderOrderSync.status === "error") ? 1 : 0
  const pinPendingCount = notes.some(hasPendingNotePin) ? 1 : 0
  const pendingSyncCount = syncSummary.pending + syncSummary.failed + pendingWebDavDirectories.length + pendingWebDavDirectoryMoves.length + pendingAttachmentCount + folderOrderPendingCount + pinPendingCount
  const autoSyncQueueKey = useMemo(() => `${buildAutoSyncQueueKey(
    activeCacheMeta?.id,
    notes,
    pendingWebDavDirectories,
    pendingAttachmentCount,
    pendingWebDavDirectoryMoves,
  )}|folder-order:${folderOrderSync?.queueSignature ?? ""}|note-pins:${notePinQueueKey(notes)}`,
  [activeCacheMeta?.id, folderOrderSync?.queueSignature, notes, pendingAttachmentCount, pendingWebDavDirectories, pendingWebDavDirectoryMoves])
  autoSyncQueueKeyRef.current = autoSyncQueueKey
  const conflictCount = syncSummary.conflicts
  const folderOrderHasConflict = folderOrderSync?.status === "conflict"
  const syncLabel = vaultSession && vaultSession.kind !== "webdav"
    ? `${vaultSession.displayName} · ${vaultNoteCount} 篇`
    : connected
    ? !isOnline
      ? `${pendingSyncCount} 项待同步 · 当前离线`
      : conflictCount > 0
      ? `${conflictCount} 篇存在同步冲突`
      : folderOrderHasConflict
      ? "文件夹排序存在冲突"
      : pendingSyncCount > 0
        ? `${pendingSyncCount} 项修改待同步`
        : indexProgress && indexProgress.indexed < indexProgress.total
          ? `正在索引 ${indexProgress.indexed}/${indexProgress.total}`
          : `${vaultSession?.displayName ?? "笔记库"} · ${vaultNoteCount} 篇`
    : cached
      ? `离线缓存 · ${vaultNoteCount} 篇`
      : webDavConfigured
      ? "等待输入应用密码"
      : "尚未连接"
  const mobileConnectionLabel = vaultSession?.kind === "webdav"
    ? !isOnline
      ? "离线"
      : conflictCount > 0
      ? `${conflictCount} 个冲突`
      : folderOrderHasConflict
      ? "排序冲突"
      : pendingSyncCount > 0
        ? `${pendingSyncCount} 项待同步`
        : "已同步"
    : vaultSession
      ? "本地"
      : cached
        ? "缓存"
        : "未连接"

  const handleWebDavAuthenticationFailure = useCallback(async (message: string) => {
    const config = loadWebDavConfig()
    // 只在服务端明确拒绝凭据时清除 Keychain 条目；网络错误不能误删仍然有效的密码。
    await deleteWebDavPassword(config).catch(() => undefined)
    restoredCredentialCacheIdRef.current = activeCacheMeta?.id ?? null
    passiveWebDavReaderRef.current = null
    setVaultSession(null)
    setVaultError(message)
    setQuickConnectOpen(true)
  }, [activeCacheMeta?.id])

  const assetResolverContextRef = useRef({ activeCacheMeta, activeNote, isOnline, vaultSession })
  assetResolverContextRef.current = { activeCacheMeta, activeNote, isOnline, vaultSession }
  const authenticationFailureRef = useRef(handleWebDavAuthenticationFailure)
  authenticationFailureRef.current = handleWebDavAuthenticationFailure

  // 排序冲突选择：关闭只记录“已暂不处理”的冲突身份，候选变化（新代次/新远端）时重新展示，不循环弹窗。
  const folderOrderConflict = folderOrderSync?.conflict ?? null
  const folderOrderConflictId = buildFolderOrderConflictDialogId(activeCacheMeta?.id, folderOrderConflict)
  const folderOrderConflictOpen = Boolean(
    folderOrderConflict
    && folderOrderConflictId !== folderOrderConflictDismissed
    && vaultSession?.kind === "webdav"
    && activeCacheMeta?.sourceKind === "webdav",
  )

  const resolveFolderOrderChoice = async (choice: "local" | "remote") => {
    if (folderOrderResolving || vaultSession?.kind !== "webdav" || activeCacheMeta?.sourceKind !== "webdav") return
    const config = loadWebDavConfig()
    const scope: FolderOrderResolutionScope = {
      adapter: vaultSession,
      cacheId: activeCacheMeta.id,
      requestId: folderOrderResolutionRequestRef.current + 1,
    }
    folderOrderResolutionRequestRef.current = scope.requestId
    const isCurrentResolution = () => isCurrentFolderOrderResolution(scope, {
      activeCacheMeta: assetResolverContextRef.current.activeCacheMeta,
      requestId: folderOrderResolutionRequestRef.current,
      vaultSession: assetResolverContextRef.current.vaultSession,
    })
    setFolderOrderResolving(true)
    void runFolderOrderResolutionRequest({
      handleAuthenticationFailure: (message) => handleScopedWebDavAuthenticationFailure({
        adapter: scope.adapter,
        cacheId: scope.cacheId,
        config,
        createCacheId: createVaultCacheId,
        deletePassword: deleteWebDavPassword,
        isCurrent: isCurrentResolution,
        message,
        onApply: (nextMessage, result) => {
          if (!result.credentialDeleted) {
            showSyncFailure(nextMessage)
            return
          }
          restoredCredentialCacheIdRef.current = scope.cacheId
          passiveWebDavReaderRef.current = null
          setVaultSession(null)
          setVaultError(nextMessage)
          setQuickConnectOpen(true)
        },
      }),
      isCurrent: isCurrentResolution,
      onFinally: () => setFolderOrderResolving(false),
      resolve: () => resolveFolderOrderConflict({
        adapter: scope.adapter,
        cacheId: scope.cacheId,
        choice,
        // “使用本机”同样受结构阻断约束：存在未完成的 MOVE/DELETE/create 时只允许拉取，不允许覆盖上传。
        structureUploadBlocked: pendingWebDavDirectories.length > 0 || pendingWebDavDirectoryMoves.length > 0 || hasPendingStructureOperations(notes),
      }),
      showFailure: showSyncFailure,
    })
  }

  useEffect(() => {
    // 切换库或重建适配器会让旧冲突选择请求失去 UI 归属；旧请求可继续写回原库工作副本，但不能回填当前库状态。
    folderOrderResolutionRequestRef.current += 1
    setFolderOrderResolving(false)
  }, [activeCacheMeta?.id, vaultSession])

  // IndexedDB 不可用时排序仍留在会话内，但必须明确提示“本机保存失败”，不能声称刷新后仍安全保留。
  useEffect(() => {
    if (folderOrderSync?.persistenceFailed) {
      setVaultError("本机保存失败：文件夹排序仅在本次会话内有效，刷新后可能丢失")
    }
  }, [folderOrderSync?.persistenceFailed])

  const resolveNoteAsset = useCallback(async (noteId: string, source: string) => {
    // 同步会连续替换笔记和缓存元数据；读取入口必须保持引用稳定，否则图片组件会反复撤销 Blob URL 并重新加载。
    const { activeCacheMeta, isOnline, vaultSession } = assetResolverContextRef.current
    const notePath = notesRef.current.find((note) => note.id === noteId)?.remotePath
    if (!notePath) return null
    const assetPath = resolveVaultAssetPath(notePath, source)
    if (!assetPath) return null
    if (activeCacheMeta?.sourceKind === "webdav") {
      const cachedAttachment = await loadVaultAttachment(activeCacheMeta.id, assetPath)
      if (cachedAttachment) return { data: new Uint8Array(cachedAttachment.data), mimeType: cachedAttachment.mimeType, origin: "cache" as const }
    }
    let assetReader = vaultSession
    if (!assetReader?.readBinaryFile && activeCacheMeta?.sourceKind === "webdav" && isOnline) {
      // 重启后正文可直接使用离线缓存；附件缺失时只恢复一个只读 WebDAV 读取器。
      // 这里不调用 connectWebDav，避免“查看图片”隐式上传待同步笔记或修改任何云端数据。
      passiveWebDavReaderRef.current ??= (async () => {
        const config = loadWebDavConfig()
        const storedPassword = await loadWebDavPassword(config)
        return storedPassword ? createWebDavVaultAdapter(config, storedPassword) : null
      })().catch(() => null)
      assetReader = await passiveWebDavReaderRef.current
    }
    if (!assetReader?.readBinaryFile) return null
    let asset: VaultAsset
    try {
      const remoteAssetPath = resolveWebDavPhysicalPath(assetPath, pendingDirectoryMovesRef.current, assetReader)
      asset = await assetReader.readBinaryFile(remoteAssetPath)
    } catch (error) {
      if (error instanceof WebDavAuthenticationError) {
        await authenticationFailureRef.current("坚果云应用密码已失效，请输入新密码后重试加载附件")
      }
      throw error
    }
    if (activeCacheMeta?.sourceKind === "webdav") {
      // 图片在线首次打开后落入附件缓存，之后刷新或离线启动仍可直接预览。
      await cacheSyncedVaultAttachment({
        cacheId: activeCacheMeta.id,
        data: new Uint8Array(asset.data).slice().buffer,
        mimeType: asset.mimeType,
        noteId,
        path: assetPath,
      })
    }
    return { ...asset, origin: assetReader.kind === "webdav" ? "remote" as const : "local" as const }
  }, [])
  const resolveActiveAsset = useCallback(
    (source: string) => resolveNoteAsset(activeNoteId, source),
    [activeNoteId, resolveNoteAsset],
  )

  /**
   * 按「发起时固定的目标笔记」找当前可写的落点。
   *
   * 队列的写入可能隔很久（用户排队了好几批），期间用户可能重命名、切库、甚至删掉原笔记。
   * 因此这里每次都重新解析：
   * - 库换了 → 直接拒绝。旧路径配新适配器会写到另一个库里，比失败更糟。
   * - 笔记重命名（id 与路径都变了，但 editorSessionKey 不变）→ 跟上新路径继续写，
   *   这是同一篇笔记，不该被当成「原笔记不见了」。
   * - 笔记被删 → 返回 null，由调用方如实报告，绝不复活它，也不改写到别的笔记。
   */
  const resolveAttachmentTarget = useCallback((target: AttachmentQueueTarget) => {
    const { activeCacheMeta, vaultSession } = assetResolverContextRef.current
    const currentCacheId = activeCacheMeta?.id ?? null
    if (currentCacheId !== target.cacheId) return null
    const note = notesRef.current.find((candidate) =>
      (candidate.editorSessionKey ?? candidate.id) === target.editorSessionKey)
    if (!note || note.pendingOperation === "delete" || !note.remotePath) return null
    return {
      cacheId: target.cacheId,
      noteId: note.id,
      notePath: note.remotePath,
      noteSource: note.source,
      vaultSession,
    }
  }, [])

  const writeAttachmentsForTarget = useCallback(async (target: AttachmentQueueTarget, files: File[]): Promise<AttachmentWriteResult> => {
    const resolved = resolveAttachmentTarget(target)
    if (!resolved) {
      return { errors: [`「${target.noteTitle}」已不在当前笔记库或已被删除，附件未写入`], markdown: "" }
    }
    if (resolved.noteSource === "webdav" && target.cacheId) {
      const config = loadWebDavConfig()
      const rootPath = config.remotePath.replace(/^\/+|\/+$/g, "")
      const cacheId = target.cacheId
      const writer = {
        createBinaryFile: async (path: string, data: Uint8Array, mimeType?: string) => {
          // WebDAV 附件先持久化到 IndexedDB；这里不持有 File，刷新页面后队列仍可继续同步。
          await queueVaultAttachment({
            cacheId,
            data: data.slice().buffer,
            mimeType,
            noteId: resolved.noteId,
            path,
          })
          return { path }
        },
        getDisplayPath: (path: string) => rootPath && path.replace(/^\/+/, "").startsWith(`${rootPath}/`)
          ? path.replace(/^\/+/, "").slice(rootPath.length + 1)
          : path.replace(/^\/+/, ""),
        getStoragePath: (displayPath: string) => `${config.remotePath.replace(/\/+$/g, "")}/${displayPath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/"),
      }
      const result = await writeVaultAttachments(writer, resolved.notePath, files)
      setPendingAttachmentCount((await listPendingVaultAttachments(cacheId)).length)
      return result
    }
    const adapter = resolved.vaultSession
    if (!adapter || !canWriteVaultAttachments(adapter)) {
      return { errors: ["当前笔记库不支持写入附件"], markdown: "" }
    }
    // 附件不进入 Markdown 文件列表，写盘后由预览按相对路径直接读取，无需重新扫描笔记库。
    return writeVaultAttachments(adapter, resolved.notePath, files)
  }, [resolveAttachmentTarget])

  const updateNoteById = (noteId: string, patch: Partial<Note>) => {
    const targetNote = notesRef.current.find((note) => note.id === noteId)
    if (!targetNote) return
    const touchesDocument = typeof patch.content === "string" || typeof patch.title === "string"
    const liveBodyEdit = typeof patch.content === "string" && typeof patch.title !== "string"
      && targetNote.source === "webdav" && activeCacheMeta?.id === syncEditableCacheIdRef.current
      && activeCacheIdRef.current === syncEditableCacheIdRef.current
    if (touchesDocument && (isRefreshingVault || vaultMutationBarrierRef.current > 0) && !liveBodyEdit) {
      setVaultError(isRefreshingVault ? "正在同步当前笔记库，请等待完成后继续编辑" : "正在提交笔记库结构，请等待完成后继续编辑")
      return
    }
    if (typeof patch.content === "string" && patch.content !== targetNote.content && activeCacheMeta) {
      // 自动历史保存的是“本次修改前”的版本；服务层会按五分钟窗口合并连续输入，避免逐键生成快照。
      void saveNoteVersion({
        cacheId: activeCacheMeta.id,
        content: targetNote.content,
        noteId: targetNote.id,
        reason: "编辑前",
        title: targetNote.title,
      }).catch(() => undefined)
    }
    // 等待历史保护版本落盘期间，即使正文改动后又改回原文，也不能让旧恢复覆盖这次编辑。
    if (typeof patch.content === "string" && patch.content !== targetNote.content) {
      const revisionKey = `${activeCacheMeta?.id ?? ""}\u0000${noteId}`
      noteContentRevisionRef.current.set(revisionKey, (noteContentRevisionRef.current.get(revisionKey) ?? 0) + 1)
    }
    const indexedPatch: Partial<Note> = typeof patch.content === "string"
      ? (() => {
          const frontmatter = extractFrontmatter(patch.content)
          return {
          ...patch,
          frontmatter: frontmatter.properties,
          outgoingLinks: extractWikiLinks(patch.content),
          searchText: `${patch.content} ${frontmatter.tags.join(" ")}`.toLocaleLowerCase(),
          tags: frontmatter.tags,
        }
        })()
      : patch
    // 同一附件批次可能先原位插入、再降级追加；React 批处理结束前后者也必须读到最新正文。
    const nextEditSequence = typeof patch.content === "string" && patch.content !== targetNote.content
      ? (targetNote.localEditSequence ?? 0) + 1
      : targetNote.localEditSequence
    const nextNote: Note = {
      ...targetNote,
      ...indexedPatch,
      localEditSequence: nextEditSequence,
      ...(touchesDocument ? { modifiedAt: Date.now(), updatedAt: "刚刚" } : {}),
      ...(touchesDocument && targetNote.source === "webdav"
        ? {
            syncError: undefined,
            syncStatus: targetNote.syncStatus === "conflict" ? "conflict" as const : "modified" as const,
            writeContentAfterMove: targetNote.pendingOperation === "move" ? true : targetNote.writeContentAfterMove,
          }
        : {}),
    }
    notesRef.current = notesRef.current.map((note) => note.id === noteId ? nextNote : note)
    setNotes((current) =>
      current.map((note) =>
        note.id === noteId
          ? {
              ...note,
              ...nextNote,
              // 新建稿只有在出现标题之外的实际内容后才转为正式笔记；编辑器挂载时的同值回调不会误提交草稿。
              draft: note.draft
                ? isEmptyDraftContent({ ...note, ...nextNote })
                : note.draft,
            }
          : note,
      ),
    )
    if (liveBodyEdit && patch.content !== targetNote.content && activeCacheMeta) {
      const cacheId = activeCacheMeta.id
      // 编辑日志按输入顺序写来源库；切库后仍以捕获的 cacheId 完成落盘。
      liveEditWritesRef.current = liveEditWritesRef.current
        .then(() => saveVaultWorkingCopyEdit(cacheId, nextNote))
        .catch((error) => {
          liveEditWriteErrorRef.current = error
        })
    }
    if (touchesDocument && targetNote.source === "webdav") {
      setSaveStates((current) => ({
        ...current,
        [targetNote.id]: targetNote.syncStatus === "conflict"
          ? { status: "conflict" }
          : { status: "pending" },
      }))
    }
    if (typeof patch.content === "string") scheduleLocalSave(targetNote, patch.content)
  }
  const updateActiveNote = (patch: Partial<Note>) => updateNoteById(activeNoteId, patch)

  const scheduleLocalSave = (note: Note, content: string) => {
    // WebDAV 正文先落入 IndexedDB 工作副本，只有显式同步动作才允许写入坚果云。
    if (note.source === "webdav") return
    const adapter = vaultSession
    const path = note.remotePath
    const writeTextFile = adapter?.writeTextFile
    if (!path || note.readOnly || !writeTextFile) return

    const previousTimer = saveTimersRef.current.get(note.id)
    if (previousTimer) window.clearTimeout(previousTimer)
    const coordinator = localSaveCoordinatorRef.current
    const token = coordinator.begin(note.id)
    setSaveStates((current) => ({ ...current, [note.id]: { status: "saving" } }))

    // 同一文件的保存任务串行执行，并在真正写入前读取最新 revision，避免快速输入造成自冲突。
    localSaveErrorsRef.current.delete(note.id)
    const persist = () => {
      const timer = saveTimersRef.current.get(note.id)
      if (timer) window.clearTimeout(timer)
      saveTimersRef.current.delete(note.id)
      pendingLocalSavesRef.current.delete(note.id)
      void coordinator.enqueue(path, async () => {
        // 切库前已排队但尚未进入文件 API 的任务直接作废；在途任务只能等待原生调用自行结束。
        if (!coordinator.isContextCurrent(token)) return
        try {
          const result = await writeTextFile(
            path,
            content,
            revisionByPathRef.current.get(path),
          )
          if (!coordinator.isContextCurrent(token)) return
          // 被新输入取代的旧请求仍须推进 revision，排队中的新请求才能基于真实磁盘版本继续写。
          revisionByPathRef.current.set(path, result.revision)
          if (!coordinator.settle(token)) return
          setNotes((current) => current.map((currentNote) =>
            currentNote.id === note.id
              ? { ...currentNote, modifiedAt: Date.now(), revision: result.revision, updatedAt: "刚刚" }
              : currentNote,
          ))
          setSaveStates((current) => ({ ...current, [note.id]: { status: "saved" } }))
        } catch (error) {
          // 旧错误不能覆盖较新输入的 saving；切换 Vault 后也不能把旧会话错误带到新库。
          if (!coordinator.settle(token)) return
          const message = error instanceof Error ? error.message : "保存笔记失败"
          const status = error instanceof Error && error.name === "VaultConflictError"
            ? "conflict"
            : "error"
          setSaveStates((current) => ({ ...current, [note.id]: { message, status } }))
          localSaveErrorsRef.current.set(note.id, message)
          setVaultError(message)
        }
      })
    }
    pendingLocalSavesRef.current.set(note.id, persist)
    const timer = window.setTimeout(persist, 650)
    saveTimersRef.current.set(note.id, timer)
  }

  const renameLocalTag = async (source: string, requestedTarget: string): Promise<TagRenameReport> => {
    const targetTags = parseEditableTags(requestedTarget)
    if (targetTags.length !== 1) throw new Error("请输入一个有效的新标签名称")
    const target = targetTags[0]
    if (target === source) return { issues: [], renamed: 0 }
    const adapter = vaultSession
    const cacheId = activeCacheMeta?.id
    if (!adapter || adapter.kind === "webdav" || adapter.readOnly || !adapter.writeTextFile || !cacheId) {
      throw new Error("请先打开可写的本地笔记库")
    }
    if (isRefreshingVault || vaultMutationBarrierRef.current > 0) throw new Error("笔记库正在处理其他操作，请稍后重试")
    vaultMutationBarrierRef.current += 1
    setIsManagingNote(true)
    setVaultError(null)
    try {
      const report = await renameTagInLocalVault({
        adapter,
        hasPendingSave: (noteId) => localSaveCoordinatorRef.current.hasPending(noteId)
          || saveStates[noteId]?.status === "conflict",
        notes: notesRef.current,
        onBeforeWrite: async (note, content) => {
          await saveNoteVersion({ cacheId, content, noteId: note.id, reason: "编辑前", title: note.title })
        },
        onRenamed: (note, content, revision) => {
          if (activeCacheIdRef.current !== cacheId) return
          const nextNote: Note = {
            ...note,
            ...indexNoteContent(content),
            content,
            contentCached: true,
            contentLoaded: true,
            modifiedAt: Date.now(),
            preview: buildNotePreview(content, note.format),
            revision,
            updatedAt: "刚刚",
          }
          revisionByPathRef.current.set(note.remotePath!, revision)
          notesRef.current = notesRef.current.map((current) => current.id === note.id ? nextNote : current)
          setNotes((current) => current.map((entry) => entry.id === note.id ? nextNote : entry))
          setSaveStates((current) => ({ ...current, [note.id]: { status: "saved" } }))
        },
        shouldContinue: () => activeCacheIdRef.current === cacheId,
        source,
        target,
      })
      if (activeCacheIdRef.current === cacheId) {
        if (selectedTag === source && report.issues.length === 0) setSelectedTag(target)
        setVaultError(`已将 ${report.renamed} 篇笔记的“${source}”重命名为“${target}”${report.issues.length ? `；${report.issues.length} 篇跳过或失败：${report.issues.slice(0, 2).join("；")}` : ""}`)
      }
      return report
    } finally {
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
      if (activeCacheIdRef.current === cacheId) setIsManagingNote(false)
    }
  }

  const renameWebDavTag = async (source: string, requestedTarget: string): Promise<TagRenameReport> => {
    const targetTags = parseEditableTags(requestedTarget)
    if (targetTags.length !== 1) throw new Error("请输入一个有效的新标签名称")
    const target = targetTags[0]
    if (target === source) return { issues: [], renamed: 0 }
    const cacheId = activeCacheMeta?.id
    if (!cacheId || activeCacheMeta?.sourceKind !== "webdav") throw new Error("当前 WebDAV 工作副本不可用")
    if (isRefreshingVault || activeSyncRunRef.current || vaultMutationBarrierRef.current > 0) {
      throw new Error("笔记库正在同步或处理其他操作，请稍后重试")
    }
    vaultMutationBarrierRef.current += 1
    webDavTagRenameRef.current = true
    latestCacheSnapshotRef.current = null
    setIsManagingNote(true)
    setVaultError(null)
    try {
      // 等待既有缓存快照和编辑日志落盘，再让事务读取最终工作副本；旧防抖快照已由 ref 作废。
      await Promise.all([cacheSnapshotWritesRef.current, liveEditWritesRef.current])
      if (activeCacheIdRef.current !== cacheId) throw new Error("笔记库已切换，标签重命名未执行")
      // 用户刚编辑但尚未触发 450ms 防抖时，先把当前 UI 快照落盘，再以它作为批量事务的基线。
      await saveVaultCache({
        ...activeCacheMeta,
        activeNoteId,
        directories: vaultDirectories,
        pendingDirectories: pendingWebDavDirectories,
        pendingDirectoryMoves: pendingWebDavDirectoryMoves,
        notes: prepareNotesForCache(notesRef.current, cachePrivacyMode),
        savedAt: Date.now(),
        trash: trashEntries,
      })
      if (activeCacheIdRef.current !== cacheId) throw new Error("笔记库已切换，标签重命名未执行")
      const candidates = notesRef.current.filter((note) => note.tags?.some((tag) => tag.toLocaleLowerCase() === source.toLocaleLowerCase()))
      const documents = new Map((await listCachedNoteDocuments(cacheId)).map((document) => [document.noteId, document]))
      const eligible: Note[] = []
      const issues: string[] = []
      for (const note of candidates) {
        if (activeCacheIdRef.current !== cacheId) throw new Error("笔记库已切换，标签重命名未执行")
        if (saveStates[note.id]?.status === "error") {
          issues.push(`${note.title}：正文保存失败，已跳过`)
          continue
        }
        const document = documents.get(note.id)
        if (document && note.format !== "canvas" && note.syncStatus !== "conflict" && note.pendingOperation !== "delete") {
          try {
            await saveNoteVersion({ cacheId, content: document.content, noteId: note.id, reason: "编辑前", title: note.title })
          } catch (error) {
            issues.push(`${note.title}：无法保存修改前版本：${error instanceof Error ? error.message : "历史保存失败"}`)
            continue
          }
        }
        eligible.push(note)
      }
      if (activeCacheIdRef.current !== cacheId) throw new Error("笔记库已切换，标签重命名未执行")
      const result = await renameCachedWebDavTag({ cacheId, expectedNotes: eligible, source, target })
      const report: TagRenameReport = { issues: [...issues, ...result.issues], renamed: result.renamed }
      if (activeCacheIdRef.current === cacheId) {
        const changed = new Map(result.changedNotes.map((note) => [note.id, note]))
        notesRef.current = notesRef.current.map((note) => changed.get(note.id) ?? note)
        setNotes((current) => current.map((note) => changed.get(note.id) ?? note))
        setSaveStates((current) => ({
          ...current,
          ...Object.fromEntries(result.changedNotes.map((note) => [note.id, { status: "pending" as const }])),
        }))
        if (selectedTag === source && report.issues.length === 0) setSelectedTag(target)
        setVaultError(`已将 ${report.renamed} 篇笔记的“${source}”重命名为“${target}”，待同步${report.issues.length ? `；${report.issues.length} 篇跳过或失败：${report.issues.slice(0, 2).join("；")}` : ""}`)
      }
      return report
    } finally {
      webDavTagRenameRef.current = false
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
      if (activeCacheIdRef.current === cacheId) setIsManagingNote(false)
    }
  }

  const renameTagAcrossVault = (source: string, target: string) => activeCacheMeta?.sourceKind === "webdav"
    ? renameWebDavTag(source, target)
    : renameLocalTag(source, target)

  const toggleTask = (task: MarkdownTask, checked: boolean) => {
    if (isRefreshingVault) {
      setVaultError("正在同步当前笔记库，请等待完成后再修改待办")
      return
    }
    const note = notes.find((candidate) => candidate.id === task.noteId)
    const webDavWorkingCopy = note?.source === "webdav" && note.contentLoaded && !note.readOnly
    const writableLocalFile = Boolean(note && !note.readOnly && note.remotePath && vaultSession?.writeTextFile)
    if (!note || (!webDavWorkingCopy && !writableLocalFile)) {
      setVaultError("当前待办来自只读笔记，不能修改源文件")
      return
    }
    try {
      const content = setMarkdownTaskChecked(note.content, task.line, checked)
      if (activeCacheMeta && content !== note.content) {
        void saveNoteVersion({ cacheId: activeCacheMeta.id, content: note.content, noteId: note.id, reason: "编辑前", title: note.title })
          .catch(() => undefined)
      }
      setNotes((current) => current.map((candidate) => candidate.id === note.id
        ? {
            ...candidate,
            content,
            ...indexNoteContent(content),
            preview: buildNotePreview(content, candidate.format),
            syncStatus: candidate.source === "webdav"
              ? candidate.syncStatus === "conflict" ? "conflict" : "modified"
              : candidate.syncStatus,
            syncError: candidate.source === "webdav" ? undefined : candidate.syncError,
            updatedAt: "刚刚",
            modifiedAt: Date.now(),
          }
        : candidate))
      scheduleLocalSave(note, content)
      if (note.source === "webdav") {
        setSaveStates((current) => ({
          ...current,
          [note.id]: note.syncStatus === "conflict" ? { status: "conflict" } : { status: "pending" },
        }))
      }
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "更新待办失败")
    }
  }

  const createTask = (text: string) => {
    if (isRefreshingVault) {
      setVaultError("正在同步当前笔记库，请等待完成后再添加待办")
      return false
    }
    const target = quickTaskTarget
    if (!target) {
      setVaultError("请先打开一篇可编辑且已加载正文的 Markdown 笔记")
      return false
    }
    const separator = target.content.endsWith("\n") ? "" : "\n"
    const content = `${target.content}${separator}\n- [ ] ${text}\n`
    if (activeCacheMeta) {
      void saveNoteVersion({ cacheId: activeCacheMeta.id, content: target.content, noteId: target.id, reason: "编辑前", title: target.title })
        .catch(() => undefined)
    }
    // 快速待办仍写回 Markdown 源文件，保证其他客户端无需理解专有数据库也能读取。
    setNotes((current) => current.map((candidate) => candidate.id === target.id
      ? {
          ...candidate,
          content,
          ...indexNoteContent(content),
          preview: buildNotePreview(content, candidate.format),
          syncError: candidate.source === "webdav" ? undefined : candidate.syncError,
          syncStatus: candidate.source === "webdav"
            ? candidate.syncStatus === "conflict" ? "conflict" : "modified"
            : candidate.syncStatus,
          updatedAt: "刚刚",
          modifiedAt: Date.now(),
        }
      : candidate))
    scheduleLocalSave(target, content)
    if (target.source === "webdav") {
      setSaveStates((current) => ({ ...current, [target.id]: { status: "pending" } }))
    }
    return true
  }

  const toggleNoteStar = (noteId: string) => {
    setNotes((current) => current.map((note) => note.id === noteId
      ? { ...note, starred: !note.starred }
      : note))
  }

  const toggleNotePin = (noteId: string) => {
    // 刷新和结构变更会用快照替换 notes，等它们提交后再修改偏好，避免新置顶被旧快照覆盖。
    if (isRefreshingVault || isManagingNote || vaultMutationBarrierRef.current > 0) {
      setVaultError("正在更新笔记库，请等待完成后再修改置顶状态")
      return
    }
    // 独立标记置顶意图；不改正文、修改时间或正文同步状态，离线取消置顶同样需要上传。
    setNotes((current) => current.map((note) => note.id === noteId
      ? { ...note, pinned: !note.pinned, pinPending: note.source === "webdav" ? true : undefined }
      : note))
  }

  const createNote = async (targetFolder?: string | null, seed?: { content: string; title: string; filenamePrefix: string }) => {
    const adapter = vaultSession
    const creationCacheId = activeCacheIdRef.current
    const canCreateOfflineWebDav = !adapter && activeCacheMeta?.sourceKind === "webdav" && webDavConfigured
    if ((!adapter && !canCreateOfflineWebDav)
      || (adapter && adapter.kind !== "webdav" && (!adapter.createTextFile || adapter.readOnly))) {
      setVaultError("请先打开一个可写的本地 Vault")
      return false
    }

    if (creatingNoteRef.current || isCreatingNote || isRefreshingVault || isManagingNote || activeSyncRunRef.current || vaultMutationBarrierRef.current > 0) return false
    creatingNoteRef.current = true
    setIsCreatingNote(true)
    setVaultError(null)
    try {
      const now = new Date()
      const timestamp = formatFileTimestamp(now)
      const title = seed?.title ?? ""
      // 右键文件夹新建时目标目录由菜单指定；其余入口仍沿用当前选中的目录。
      const noteFolder = targetFolder === undefined ? effectiveFolder : targetFolder
      const directory = noteFolder?.split(/\s*\/\s*/).filter(Boolean).join("/")
      const displayPath = `${directory ? `${directory}/` : ""}${seed?.filenamePrefix ?? "新笔记"}-${timestamp}-${now.getMilliseconds().toString().padStart(3, "0")}.md`
      const config = loadWebDavConfig()
      const webDavStoragePath = `${config.remotePath.replace(/\/+$/g, "")}/${displayPath.replace(/^\/+/, "")}`
        .replace(/\/{2,}/g, "/")
      const path = adapter?.getStoragePath?.(displayPath)
        ?? (adapter?.kind === "webdav" || canCreateOfflineWebDav ? webDavStoragePath : displayPath)
      const content = seed?.content ?? ""
      if (adapter?.kind === "webdav" || canCreateOfflineWebDav) {
        const id = `webdav:${path}`
        const newNote: Note = {
          content,
          contentLoaded: true,
          draft: !seed,
          folder: deriveRemoteFolder(displayPath),
          id,
          modifiedAt: now.getTime(),
          pendingOperation: "create",
          preview: seed ? buildNotePreview(content, "markdown") : "开始记录你的想法…",
          readOnly: false,
          remotePath: path,
          source: "webdav",
          starred: false,
          syncStatus: "modified",
          title,
          updatedAt: "刚刚创建 · 待同步",
          ...indexNoteContent(content),
        }
        // 新建必须先完成本地事务，再呈现成功；旧防抖快照暂停并排空，避免随后删掉新正文。
        await cacheSnapshotWritesRef.current
        if (activeCacheIdRef.current !== creationCacheId || assetResolverContextRef.current.vaultSession !== adapter) return false
        const snapshot = latestCacheSnapshotRef.current
        if (!snapshot || snapshot.id !== creationCacheId) throw new Error("笔记库缓存尚未就绪，请稍后重试")
        const nextNotes = [newNote, ...notesRef.current]
        const nextSnapshot = { ...snapshot, notes: prepareNotesForCache(nextNotes, cachePrivacyMode), savedAt: Date.now() }
        const write = saveVaultCache(nextSnapshot, { updateLastCache: false })
        // 生命周期保存会等待该事务；错误由当前表单呈现，重试不被上一次失败的 Promise 阻塞。
        cacheSnapshotWritesRef.current = write.catch(() => undefined)
        await write
        if (activeCacheIdRef.current !== creationCacheId || assetResolverContextRef.current.vaultSession !== adapter) return false
        notesRef.current = [newNote, ...notesRef.current]
        latestCacheSnapshotRef.current = { ...nextSnapshot, notes: prepareNotesForCache(notesRef.current, cachePrivacyMode) }
        setLibraryView("all")
        setNotes((current) => [newNote, ...current])
        if (!seed) { setActiveNoteId(id); openNoteViewForEditing() }
        setSaveStates((current) => ({ ...current, [id]: { status: "pending" } }))
        setVaultNoteCount((count) => count + 1)
        if (!seed) navigate(`/notes/${encodeURIComponent(id)}`)
        return true
      }

      const result = await adapter!.createTextFile!(path, content)
      // 本地写入完成前可能切换笔记库；文件留在来源库，不能把旧结果混入当前库。
      if (activeCacheIdRef.current !== creationCacheId || assetResolverContextRef.current.vaultSession !== adapter) return false
      const id = `${adapter!.kind}:${result.path}`
      const newNote: Note = {
        content,
        contentLoaded: true,
        draft: !seed,
        folder: deriveRemoteFolder(result.path),
        id,
        modifiedAt: now.getTime(),
        preview: seed ? buildNotePreview(content, "markdown") : "开始记录你的想法…",
        readOnly: false,
        remotePath: result.path,
        revision: result.revision,
        source: "local",
        starred: false,
        title,
        updatedAt: "刚刚",
        ...indexNoteContent(content),
      }
      revisionByPathRef.current.set(result.path, result.revision)
      setLibraryView("all")
      setNotes((current) => [newNote, ...current])
      if (!seed) { setActiveNoteId(id); openNoteViewForEditing() }
      setSaveStates((current) => ({ ...current, [id]: { status: "saved" } }))
      setVaultNoteCount((count) => count + 1)
      if (!seed) navigate(`/notes/${encodeURIComponent(id)}`)
      return true
    } catch (error) {
      if (activeCacheIdRef.current === creationCacheId) setVaultError(error instanceof Error ? error.message : "新建笔记失败")
      return false
    } finally {
      creatingNoteRef.current = false
      setIsCreatingNote(false)
    }
  }

  const saveCalendarEvent = (draft: CalendarDraft | null, source?: Note) => saveCalendarDraft(draft, source, {
    busy: isRefreshingVault || isManagingNote || isCreatingNote || vaultMutationBarrierRef.current > 0,
    getNote: id => notesRef.current.find(note => note.id === id),
    canWriteLocal: Boolean(vaultSession?.writeTextFile),
    createNote: seed => createNote(null, seed),
    updateContent: (id, content) => updateNoteById(id, { content }),
  })

  const importMarkdownFiles = async (files: File[]) => {
    const adapter = vaultSession
    const canCreateOfflineWebDav = !adapter && activeCacheMeta?.sourceKind === "webdav" && webDavConfigured
    if ((!adapter && !canCreateOfflineWebDav)
      || (adapter && adapter.kind !== "webdav" && (!adapter.createTextFile || adapter.readOnly))) {
      setVaultError("请先打开一个可写的笔记库再导入 Markdown")
      return
    }
    if (files.length === 0) return

    setIsCreatingNote(true)
    setVaultError(null)
    const imported: Note[] = []
    const errors: string[] = []
    try {
      const directory = effectiveFolder?.split(/\s*\/\s*/).filter(Boolean).join("/") ?? ""
      const config = loadWebDavConfig()
      const isWebDav = adapter?.kind === "webdav" || canCreateOfflineWebDav
      const resolveStoragePath = (displayPath: string) => adapter?.getStoragePath?.(displayPath)
        ?? (isWebDav
          ? `${config.remotePath.replace(/\/+$/g, "")}/${displayPath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/")
          : displayPath)
      const reserved = new Set(notes
        .map((note) => note.remotePath?.replace(/\\/g, "/").toLocaleLowerCase())
        .filter((path): path is string => Boolean(path)))

      for (const file of files.slice(0, 100)) {
        try {
          const filename = sanitizeImportedMarkdownName(file.name)
          if (!filename) throw new Error("仅支持 .md 文件")
          if (file.size > MAX_MARKDOWN_IMPORT_BYTES) throw new Error("文件超过 5 MB")
          const content = await file.text()
          const { displayPath, storagePath } = uniqueMarkdownPath(directory, filename, resolveStoragePath, reserved)
          const indexed = indexNoteContent(content)
          const now = file.lastModified || Date.now()

          if (isWebDav) {
            imported.push({
              ...indexed,
              content,
              contentCached: true,
              contentLoaded: true,
              draft: false,
              folder: deriveRemoteFolder(displayPath),
              id: `webdav:${storagePath}`,
              modifiedAt: now,
              pendingOperation: "create",
              preview: buildNotePreview(content, "markdown"),
              readOnly: false,
              remotePath: storagePath,
              source: "webdav",
              starred: false,
              syncStatus: "modified",
              title: filename.replace(/\.md$/i, ""),
              updatedAt: "刚刚导入 · 待同步",
            })
            continue
          }

          const result = await adapter!.createTextFile!(storagePath, content)
          revisionByPathRef.current.set(result.path, result.revision)
          imported.push({
            ...indexed,
            content,
            contentCached: true,
            contentLoaded: true,
            draft: false,
            folder: deriveRemoteFolder(result.path),
            id: `${adapter!.kind}:${result.path}`,
            modifiedAt: now,
            preview: buildNotePreview(content, "markdown"),
            readOnly: false,
            remotePath: result.path,
            revision: result.revision,
            source: "local",
            starred: false,
            title: filename.replace(/\.md$/i, ""),
            updatedAt: "刚刚导入",
          })
        } catch (error) {
          errors.push(`${file.name}：${error instanceof Error ? error.message : "导入失败"}`)
        }
      }

      if (files.length > 100) errors.push(`单次最多导入 100 个文件，已忽略其余 ${files.length - 100} 个`)
      if (imported.length > 0) {
        setLibraryView("all")
        setNotes((current) => [...imported, ...current])
        setSaveStates((current) => ({
          ...current,
          ...Object.fromEntries(imported.map((note) => [note.id, { status: note.source === "webdav" ? "pending" as const : "saved" as const }])),
        }))
        setVaultNoteCount((count) => count + imported.length)
        setActiveNoteId(imported[0].id)
        navigate(`/notes/${encodeURIComponent(imported[0].id)}`)
      }
      if (errors.length > 0) setVaultError(`${imported.length > 0 ? `已导入 ${imported.length} 篇；` : ""}${errors.slice(0, 3).join("；")}${errors.length > 3 ? `；另有 ${errors.length - 3} 项失败` : ""}`)
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "导入 Markdown 失败")
    } finally {
      setIsCreatingNote(false)
    }
  }

  const formatActiveNote = (syntax: string) => {
    if (!activeNote || !syntax || activeNote.readOnly) return
    const content = `${activeNote.content}${syntax}`
    updateActiveNote({
      content,
      preview: buildNotePreview(content, activeNote.format),
    })
  }

  const formatNoteById = (noteId: string, syntax: string, mode: "append" | "replace" = "append") => {
    const note = notesRef.current.find((candidate) => candidate.id === noteId)
    if (!note || (mode === "append" && !syntax) || note.readOnly) return
    // 追加的是块级内容（图片/附件 Markdown）：与既有正文之间补空行，
    // 避免粘进末行段落或被末尾表格吞并。
    const content = mode === "replace" ? syntax : appendBlockMarkdown(note.content, syntax)
    // 与编辑器写回共用即时正文快照，连续降级处理不能覆盖同一事件内已接受的修改。
    notesRef.current = notesRef.current.map((candidate) => candidate.id === noteId ? { ...candidate, content } : candidate)
    if (activeCacheMeta) {
      void saveNoteVersion({ cacheId: activeCacheMeta.id, content: note.content, noteId, reason: "编辑前", title: note.title })
        .catch(() => undefined)
    }
    setNotes((current) => current.map((candidate) => candidate.id === noteId
      ? {
          ...candidate,
          content,
          ...indexNoteContent(content),
          modifiedAt: Date.now(),
          preview: buildNotePreview(content, candidate.format),
          syncError: candidate.source === "webdav" ? undefined : candidate.syncError,
          syncStatus: candidate.source === "webdav"
            ? candidate.syncStatus === "conflict" ? "conflict" : "modified"
            : candidate.syncStatus,
          updatedAt: "刚刚",
        }
      : candidate))
    if (note.source === "webdav") {
      setSaveStates((current) => ({
        ...current,
        [noteId]: note.syncStatus === "conflict" ? { status: "conflict" } : { status: "pending" },
      }))
    } else {
      scheduleLocalSave(note, content)
    }
  }

  /**
   * 附件插入队列。挂在 App 而不是编辑区里：编辑区会随切笔记、切阅读态、窄屏路由卸掉，
   * 队列状态一旦跟着走就会「写了一半的批次突然消失」，用户既看不到进度也没法重试。
   *
   * 队列本身不碰正文，只负责「按发起顺序串行写入 + 把引用交给发起时那篇笔记的落点」。
   *
   * 两个回调都经 ref 转手：队列实例只在首帧创建一次，直接闭包捕获会把首帧的
   * activeCacheMeta / notes 永久带进来（首帧它们多半还是空的）。
   */
  const attachmentFallbackRef = useRef<(target: AttachmentQueueTarget, markdown: string, leftover: readonly string[]) => AttachmentQueueFallbackResult>(() => ({ placed: false, notice: "" }))
  attachmentFallbackRef.current = (target, markdown, leftover) => {
    // 落点失效时的显式降级：把引用追加到**原笔记**末尾，判断与说明见 resolveAttachmentFallback。
    const { activeCacheMeta } = assetResolverContextRef.current
    try {
      // 追加位置随批次显示在「附件记录」，切走后的成功写入也不应触发全局错误横幅。
      return resolveAttachmentFallback({
        activeCacheId: activeCacheMeta?.id ?? null,
        content: (noteId) => notesRef.current.find((candidate) => candidate.id === noteId)?.content ?? "",
        leftover,
        markdown,
        notes: notesRef.current,
        target,
        replaceContent: (noteId, content) => formatNoteById(noteId, content, "replace"),
      })
    } catch (error) {
      // 写入失败本身也要如实汇报：这时附件同样已经落在磁盘/远端了。
      return { placed: false, notice: error instanceof Error ? error.message : "附件已写入，但正文引用插入失败" }
    }
  }
  const attachmentWriteRef = useRef(writeAttachmentsForTarget)
  attachmentWriteRef.current = writeAttachmentsForTarget
  const attachmentQueueRef = useRef<ReturnType<typeof createAttachmentQueue> | null>(null)
  if (!attachmentQueueRef.current) {
    attachmentQueueRef.current = createAttachmentQueue({
      fallback: (target, markdown, leftover) => attachmentFallbackRef.current(target, markdown, leftover),
      write: (target, files) => attachmentWriteRef.current(target, files),
    })
  }
  const attachmentQueue = attachmentQueueRef.current

  const startVaultIndex = (adapter: VaultAdapter, files: VaultFileEntry[]) => {
    const generation = ++indexGenerationRef.current
    if (files.length === 0) {
      setIndexProgress(null)
      return
    }
    setIndexProgress({ indexed: 0, total: files.length })
    void createVaultCacheId(adapter.cacheIdentity)
      .then(async (cacheId) => {
        await clearNativeSearchIndex(cacheId)
        await indexVaultFiles(
          adapter,
          files,
          async (batch, indexed, total) => {
        // 正文直接写入独立 Store，React 列表只保留元数据；打开笔记时再按 noteId 读取。
        await cacheVaultNoteDocuments(cacheId, batch.map((item) => ({
          baseContent: item.content,
          content: item.content,
          frontmatter: item.frontmatter,
          id: `${adapter.kind}:${item.path}`,
          outgoingLinks: item.outgoingLinks,
          remotePath: item.path,
          tags: item.tags,
          title: item.path.split("/").pop()?.replace(/\.(?:canvas|md)$/i, "") ?? item.path,
        })))
        if (generation !== indexGenerationRef.current) return
        // 进入聚合页时只读到了先前的批次。后续正文随索引到达，避免每批重读整个库。
        const aggregate = ["/todos", "/calendar"].includes(locationRef.current.pathname)
        const indexedByPath = new Map(batch.map((item) => [normalizeVaultPathIdentity(item.path), item]))
        setNotes((current) => current.map((note) => {
          const indexedNote = note.remotePath ? indexedByPath.get(normalizeVaultPathIdentity(note.remotePath)) : undefined
          const hasLocalChanges = note.syncStatus === "modified" || note.syncStatus === "conflict"
          return indexedNote
            && !hasLocalChanges
            ? {
                ...note,
                ...(aggregate && !note.contentLoaded ? {
                  baseContent: indexedNote.content,
                  content: indexedNote.content,
                  contentLoaded: true,
                  searchText: indexedNote.searchText,
                } : {}),
                contentCached: true,
                outgoingLinks: indexedNote.outgoingLinks,
                frontmatter: indexedNote.frontmatter,
                // 建索引前列表只有文件路径可显示；读到正文后同步补上真正的摘要。
                preview: buildNotePreview(indexedNote.content, note.format),
                readOnly: note.format === "canvas" || (note.source === "webdav" ? !aggregate && !note.contentLoaded : note.readOnly),
                revision: indexedNote.revision ?? note.revision,
                tags: indexedNote.tags,
                syncStatus: note.source === "webdav" ? note.syncStatus ?? "synced" : note.syncStatus,
              }
            : note
        }))
        setIndexProgress({ indexed, total })
            await upsertNativeSearchIndex(cacheId, batch.map(toNativeSearchEntry))
          },
          () => generation !== indexGenerationRef.current,
          adapter.kind === "webdav"
            ? { batchSize: 2, delayMs: 350 }
            : { batchSize: 24 },
        )
      })
      .catch((error) => setVaultError(error instanceof Error ? error.message : "建立搜索索引失败"))
  }

  const pushPendingWebDavDirectories = async (
    adapter: VaultAdapter,
    snapshot: VaultCacheSnapshot,
    scope: VaultSyncScope,
    run?: SyncRun,
  ) => {
    let previousCount = (snapshot.pendingDirectories?.length ?? 0) + (snapshot.pendingDirectoryMoves?.length ?? 0)
    return syncWebDavDirectoryQueue({
      adapter,
      adapterIdentity: scope.adapterIdentity,
      cacheId: scope.cacheId,
      isCancelled: () => Boolean(run?.cancelled),
      isScopeCurrent: scope.isCurrent,
      onLabel: (currentLabel) => {
        if (scope.isCurrent()) setSyncProgress((current) => current ? { ...current, currentLabel } : current)
      },
      onSnapshot: (nextSnapshot) => {
        if (activeCacheIdRef.current !== scope.cacheId) return
        const nextCount = (nextSnapshot.pendingDirectories?.length ?? 0) + (nextSnapshot.pendingDirectoryMoves?.length ?? 0)
        if (nextCount < previousCount) {
          setSyncProgress((current) => current ? { ...current, completed: Math.min(current.total, current.completed + previousCount - nextCount) } : current)
        }
        previousCount = nextCount
        latestCacheSnapshotRef.current = nextSnapshot
        setNotes(nextSnapshot.notes)
        setPendingWebDavDirectories(nextSnapshot.pendingDirectories ?? [])
        setPendingWebDavDirectoryMoves(nextSnapshot.pendingDirectoryMoves ?? [])
        setTrashEntries(nextSnapshot.trash ?? [])
      },
      snapshot,
    })
  }

  // 排序同步与笔记同步共用同一条按库串行协调链；allowUpload=false 时是只读拉取，不写云端。
  // run 传入时透传取消状态：协调器在后续异步边界与写入前检查，已发出的 PUT 仍按 attempted 机制确认。
  const runFolderOrderSync = async (
    adapter: VaultAdapter,
    allowUpload: boolean,
    options: { rootVerified?: boolean; run?: SyncRun; structureUploadBlocked?: boolean } = {},
  ) => {
    if (adapter.kind !== "webdav" || !adapter.folderOrderStore) return null
    const cacheId = await createVaultCacheId(adapter.cacheIdentity)
    return syncFolderOrder({
      adapter,
      allowUpload,
      cacheId,
      isCancelled: options.run ? () => options.run!.cancelled : undefined,
      rootVerified: options.rootVerified,
      structureUploadBlocked: options.structureUploadBlocked,
    })
  }

  // 结构阻断的一致规则：同步后仍未完成的目录 MKCOL 或笔记 create/move/delete
  // （包括失败、冲突和部分重试后仍挂起的）都暂停排序上传；
  // 普通正文失败（无 pendingOperation）不应无条件阻断排序。
  const hasPendingStructureOperations = (list: Note[]) =>
    list.some((note) => note.source === "webdav" && Boolean(note.pendingOperation))

  // 排序冲突/失败不能让整轮看起来全部同步成功：把 loadVault 提前推进的“最近同步”时间退回。
  const revertLastSyncedAt = (cacheId: string, previous: number | undefined) => {
    setActiveCacheMeta((current) => current && current.id === cacheId ? { ...current, lastSyncedAt: previous } : current)
  }

  const connectWebDav = async (config: WebDavConfig, password: string) => {
    if (conflictResolutionBusyRef.current) throw new Error("正在处理笔记冲突，请等待完成后再连接")
    if (batchOrganizeRef.current) throw new Error("正在批量整理，请等待完成")
    // 设置页与快捷连接也可能在旧列表仍可操作时同步；同样挡住置顶编辑，避免晚到快照覆盖新意图。
    vaultMutationBarrierRef.current += 1
    try {
      return await connectWebDavSession(config, password)
    } finally {
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
    }
  }

  const connectWebDavSession = async (config: WebDavConfig, password: string) => {
    setSyncFailure(null)
    setFolderOrderConflictDismissed((current) => nextFolderOrderConflictDismissed(current, "explicit"))
    const adapter = createWebDavVaultAdapter(config, password)
    const cacheId = await createVaultCacheId(adapter.cacheIdentity)
    const scopeToken = ++syncScopeSequenceRef.current
    const scope: VaultSyncScope = {
      adapterIdentity: adapter.cacheIdentity,
      cacheId,
      isCurrent: () => syncScopeSequenceRef.current === scopeToken,
    }
    const persistedTarget = await loadVaultCache(cacheId, { hydrate: "all" })
    if (!scope.isCurrent()) return 0
    const restoreWorkingCopy = Boolean(persistedTarget)
    const previousLastSyncedAt = persistedTarget?.lastSyncedAt
    const seedSnapshot: VaultCacheSnapshot = persistedTarget ?? {
      activeNoteId: "",
      directories: [],
      id: cacheId,
      label: adapter.cacheLabel,
      notes: [],
      pendingDirectories: [],
      pendingDirectoryMoves: [],
      savedAt: Date.now(),
      sourceKind: "webdav",
      trash: [],
    }
    // 连接只执行目标 cacheId 自己的结构队列；当前界面即使仍显示另一库，也不会借新 adapter 处理旧库动作。
    const directoryResult = await pushPendingWebDavDirectories(adapter, seedSnapshot, scope)
    if (directoryResult.interrupted) return 0
    const mergedNotes = await loadVault(
      adapter,
      restoreWorkingCopy,
      directoryResult.snapshot.notes,
      { scope, structureSnapshot: directoryResult.snapshot },
    )
    if (!scope.isCurrent()) return 0
    const hasPendingChanges = mergedNotes.some((note) =>
      note.source === "webdav" && note.syncStatus === "modified",
    )
    const attachmentResult = await pushPendingWebDavAttachments(adapter, cacheId, mergedNotes, scope)
    if (!scope.isCurrent() || attachmentResult.cancelled) return 0
    if (!hasPendingChanges) {
      // 没有待上传笔记也要完成排序阶段：读取远端排序并上传本机排序意图。
      const folderOrderResult = await runFolderOrderSync(adapter, true, {
        rootVerified: true,
        structureUploadBlocked: directoryResult.remainingCount > 0 || hasPendingStructureOperations(mergedNotes),
      })
      if (!scope.isCurrent()) return 0
      if (folderOrderResult?.outcome === "conflict" || folderOrderResult?.outcome === "error") {
        revertLastSyncedAt(cacheId, previousLastSyncedAt)
      }
      const earlyError = attachmentResult.errorMessage
        ?? (folderOrderResult?.outcome === "error" ? folderOrderResult.message ?? "文件夹排序同步失败" : null)
      if (earlyError) showSyncFailure(earlyError)
      return mergedNotes.length
    }

    // “连接并同步”先拉取版本并完成冲突判断，再上传本地稿，避免重连后直接覆盖其他设备的修改。
    const eligibleNoteIds = attachmentResult.failedNoteIds.size > 0
      ? new Set(mergedNotes.filter((note) => !attachmentResult.failedNoteIds.has(note.id)).map((note) => note.id))
      : undefined
    const syncResult = await pushPendingWebDavNotes(adapter, cacheId, mergedNotes, scope, eligibleNoteIds)
    if (!scope.isCurrent() || syncResult.cancelled) return 0
    const postSyncSnapshot = { ...directoryResult.snapshot, notes: syncResult.notes }
    const refreshedNotes = await loadVault(adapter, true, syncResult.notes, { scope, structureSnapshot: postSyncSnapshot })
    if (!scope.isCurrent()) return 0
    const folderOrderResult = await runFolderOrderSync(adapter, true, {
      rootVerified: true,
      structureUploadBlocked: directoryResult.remainingCount > 0 || hasPendingStructureOperations(refreshedNotes),
    })
    if (!scope.isCurrent()) return 0
    if (folderOrderResult?.outcome === "conflict" || folderOrderResult?.outcome === "error") {
      revertLastSyncedAt(cacheId, previousLastSyncedAt)
    }
    const syncErrorMessage = attachmentResult.errorMessage ?? syncResult.errorMessage
      ?? (folderOrderResult?.outcome === "error" ? folderOrderResult.message ?? "文件夹排序同步失败" : null)
    if (syncErrorMessage) showSyncFailure(syncErrorMessage)
    return refreshedNotes.length
  }

  const loadVault = async (
    adapter: VaultAdapter,
    preserveContext = false,
    contextNotes: Note[] = notes,
    options: { scope?: VaultSyncScope; structureSnapshot?: VaultCacheSnapshot; run?: SyncRun } = {},
  ) => {
    const [files, directories] = await Promise.all([
      adapter.listMarkdownFiles(),
      adapter.listDirectories?.() ?? Promise.resolve([]),
    ])
    if (options.scope && !options.scope.isCurrent()) return contextNotes
    if (files.length === 0 && directories.length === 0 && adapter.kind === "webdav") {
      throw new Error(`${adapter.displayName} 中没有找到 Markdown 文件`)
    }
    const displayDirectories = directories.map((path) => deriveDirectoryPath(
      adapter.getDisplayPath?.(path) ?? path,
    ))

    const previousNotesByPath = preserveContext
      ? new Map(contextNotes.filter((note) => note.remotePath).map((note) => [
          normalizeVaultPathIdentity(note.previousRemotePath ?? note.remotePath!),
          note,
        ]))
      : new Map<string, Note>()
    const preferredPathIdentity = activeNote?.remotePath
      ? normalizeVaultPathIdentity(activeNote.remotePath)
      : ""
    const preferredRemoteFile = preserveContext && preferredPathIdentity
      ? files.find((file) => normalizeVaultPathIdentity(file.path) === preferredPathIdentity)
      : undefined
    const preferredPath = preferredRemoteFile
      ? preferredRemoteFile.path
      : files[0]?.path ?? ""
    const pathsToRead = files
      .filter((file) => shouldReadVaultDocument({
        filePath: file.path,
        preferredPath,
        preserveContext,
        previousNote: previousNotesByPath.get(normalizeVaultPathIdentity(file.path)),
        remoteRevision: file.revision,
      }))
      .map((file) => file.path)
    const loadedDocuments = await readVaultDocuments(
      adapter,
      pathsToRead,
      () => Boolean(options.scope && !options.scope.isCurrent()),
    )
    if (options.scope && !options.scope.isCurrent()) return contextNotes
    const remoteNotes: Note[] = files.map((file) => {
      const isCanvas = /\.canvas$/i.test(file.path)
      const previousNote = previousNotesByPath.get(normalizeVaultPathIdentity(file.path))
      const loadedDocument = loadedDocuments.get(file.path)
      const workingCopy = previousNote && isWebDavWorkingCopy(previousNote) ? previousNote : undefined
      const preserveWorkingCopy = Boolean(workingCopy)
      const reuseCachedContent = canReuseCachedContent(previousNote, file.revision)
      const cachedContentMatchesRemote = Boolean(
        previousNote?.contentCached
        && previousNote.revision
        && file.revision
        && previousNote.revision === file.revision,
      )
      // 本地工作副本必须基于同一远端版本才能继续上传；版本变化时只标记冲突，不覆盖正文。
      const remoteChangedWhileEditing = Boolean(
        previousNote && remoteChangedFromBase(previousNote, file.revision),
      )
      const content = preserveWorkingCopy
        ? workingCopy!.content
        : loadedDocument?.content ?? (reuseCachedContent ? previousNote!.content : "正在从笔记库读取…")
      const contentLoaded = preserveWorkingCopy || Boolean(loadedDocument) || reuseCachedContent
      const contentIndex = contentLoaded ? indexNoteContent(content) : undefined

      return {
        id: preserveWorkingCopy
          ? workingCopy!.id
          : resolveStableVaultNoteId({
              adapterKind: adapter.kind,
              filePath: file.path,
              previousNoteId: previousNote?.id,
            }),
        title: preserveWorkingCopy ? workingCopy!.title : file.name.replace(/\.(?:canvas|md)$/i, ""),
        preview: preserveWorkingCopy
          ? workingCopy!.preview
          : reuseCachedContent
            ? previousNote!.preview
            : loadedDocument
              ? buildNotePreview(loadedDocument.content, isCanvas ? "canvas" : "markdown")
              : adapter.getDisplayPath?.(file.path) ?? file.path,
        content,
        updatedAt: formatRemoteDate(file.updatedAt),
        modifiedAt: parseRemoteTimestamp(file.updatedAt),
        starred: previousNote?.starred ?? false,
        pinned: previousNote?.pinned ?? false,
        pinPending: previousNote?.pinPending,
        pinSynced: previousNote?.pinSynced,
        folder: preserveWorkingCopy
          ? workingCopy!.folder
          : deriveRemoteFolder(adapter.getDisplayPath?.(file.path) ?? file.path),
        source: adapter.kind === "webdav" ? "webdav" : "local",
        remotePath: preserveWorkingCopy ? workingCopy!.remotePath : file.path,
        readOnly: isCanvas || (adapter.kind === "webdav" ? !contentLoaded : adapter.readOnly),
        format: isCanvas ? "canvas" : "markdown",
        baseContent: preserveWorkingCopy
          ? workingCopy!.baseContent
          : loadedDocument?.content ?? (reuseCachedContent ? previousNote!.baseContent ?? previousNote!.content : undefined),
        revision: preserveWorkingCopy
          ? workingCopy!.revision
          : loadedDocument?.revision ?? file.revision,
        searchText: reuseCachedContent
          ? previousNote!.searchText
          : contentIndex?.searchText,
        outgoingLinks: reuseCachedContent
          ? previousNote!.outgoingLinks
          : contentIndex?.outgoingLinks,
        frontmatter: reuseCachedContent ? previousNote!.frontmatter ?? contentIndex?.frontmatter : contentIndex?.frontmatter,
        tags: reuseCachedContent ? previousNote!.tags ?? contentIndex?.tags : contentIndex?.tags,
        contentLoaded,
        contentCached: preserveWorkingCopy || Boolean(loadedDocument) || reuseCachedContent || cachedContentMatchesRemote,
        pendingOperation: workingCopy?.pendingOperation,
        operationBeforeDelete: workingCopy?.operationBeforeDelete,
        writeContentAfterMove: workingCopy?.writeContentAfterMove,
        previousRemotePath: workingCopy?.previousRemotePath,
        syncError: preserveWorkingCopy ? workingCopy!.syncError : undefined,
        syncStatus: adapter.kind === "webdav"
          ? preserveWorkingCopy
            ? remoteChangedWhileEditing ? "conflict" : workingCopy!.syncStatus
            : contentLoaded ? "synced" : undefined
          : undefined,
      }
    })
    const remotePaths = new Set(files.map((file) => normalizeVaultPathIdentity(file.path)))
    // 远端删除不能顺带删除尚未上传的本地正文；保留为冲突项，交给用户显式处理。
    const orphanedWorkingCopies = Array.from(new Set(previousNotesByPath.values()))
      .filter((note) => note.source === "webdav"
        && note.remotePath
        && !remotePaths.has(normalizeVaultPathIdentity(note.previousRemotePath ?? note.remotePath))
        && (note.syncStatus === "modified" || note.syncStatus === "conflict"))
      .map((note): Note => ({
        ...note,
        syncStatus: note.pendingOperation === "create" ? "modified" : "conflict",
      }))
    let mergedNotes = [...remoteNotes, ...orphanedWorkingCopies]
    const availableNoteIds = mergedNotes
      .filter((note) => note.pendingOperation !== "delete")
      .map((note) => note.id)
    const nextActiveNoteId = resolveRefreshedActiveNoteId({
      activeNoteId,
      availableIds: availableNoteIds,
      preserveContext,
      routeNoteId: noteRouteMatch?.params.noteId,
    })

    const cacheId = await createVaultCacheId(adapter.cacheIdentity)
    if (options.scope && !options.scope.isCurrent()) return contextNotes
    const persistedCache = activeCacheMeta?.id === cacheId ? null : await loadVaultCache(cacheId, { hydrate: "active" })
    if (options.scope && !options.scope.isCurrent()) return contextNotes
    if (!preserveContext) {
      // 重新选择本地目录会全量扫描文件，但置顶属于库内偏好；只从同一 cacheId 恢复，避免同名路径跨库串用。
      const cachedNotes = activeCacheMeta?.id === cacheId ? notesRef.current : persistedCache?.notes ?? []
      const pinnedByPath = new Map(cachedNotes.filter((note) => note.remotePath).map((note) => [
        normalizeVaultPathIdentity(note.remotePath!), Boolean(note.pinned),
      ]))
      mergedNotes = mergedNotes.map((note) => ({
        ...note,
        pinned: note.remotePath ? pinnedByPath.get(normalizeVaultPathIdentity(note.remotePath)) ?? false : false,
      }))
    }
    const nextTrashEntries = options.structureSnapshot?.trash ?? (activeCacheMeta?.id === cacheId
      ? trashEntries
      : persistedCache?.trash ?? []
    )
    const hasUnresolvedSync = mergedNotes.some((note) => note.source === "webdav"
      && (note.syncStatus === "modified" || note.syncStatus === "conflict" || Boolean(note.syncError)))
    const cacheMeta: ActiveCacheMeta = {
      id: cacheId,
      label: adapter.cacheLabel,
      // 只有远端读取成功且没有上传失败或冲突时，才推进“最近同步”时间。
      lastSyncedAt: adapter.kind === "webdav" && !hasUnresolvedSync
        ? Date.now()
        : activeCacheMeta?.id === cacheId ? activeCacheMeta.lastSyncedAt : undefined,
      sourceKind: adapter.kind,
    }
    const preservedPendingDirectories = adapter.kind === "webdav"
      ? options.structureSnapshot?.pendingDirectories
        ?? (preserveContext ? pendingWebDavDirectories : persistedCache?.pendingDirectories ?? [])
      : []
    const preservedPendingDirectoryMoves = adapter.kind === "webdav"
      ? options.structureSnapshot?.pendingDirectoryMoves
        ?? (preserveContext ? pendingWebDavDirectoryMoves : persistedCache?.pendingDirectoryMoves ?? [])
      : []
    const mergedDirectories = [...new Set([...displayDirectories, ...preservedPendingDirectories])]
    let pinSyncError: unknown = null
    try {
      // 置顶跟随现有整库同步屏障运行；结构尚未提交时只拉取，避免先发布不存在的目标路径。
      mergedNotes = await syncNotePins({
        adapter,
        notes: mergedNotes,
        allowUpload: preservedPendingDirectories.length === 0 && preservedPendingDirectoryMoves.length === 0
          && !hasPendingStructureOperations(mergedNotes),
        isCancelled: () => Boolean(options.run?.cancelled || (options.scope && !options.scope.isCurrent())),
      })
    } catch (error) {
      // 配置失败不丢本轮读取的笔记和待上传意图；先保存快照，再交给统一同步错误入口提示。
      pinSyncError = error
    }
    if (pinSyncError || mergedNotes.some(hasPendingNotePin)) {
      cacheMeta.lastSyncedAt = activeCacheMeta?.id === cacheId ? activeCacheMeta.lastSyncedAt : undefined
    }
    const snapshot: VaultCacheSnapshot = {
      ...cacheMeta,
      activeNoteId: nextActiveNoteId,
      directories: mergedDirectories,
      notes: mergedNotes,
      pendingDirectories: preservedPendingDirectories,
      pendingDirectoryMoves: preservedPendingDirectoryMoves,
      savedAt: Date.now(),
      trash: nextTrashEntries,
    }
    // 首次读取成功就立刻落盘，避免用户在延迟保存触发前刷新导致这次远程列表丢失。
    if (options.scope && !options.scope.isCurrent()) return contextNotes
    await saveVaultCache(snapshot, { updateLastCache: !options.scope })
    if (options.scope && !options.scope.isCurrent()) return mergedNotes

    const cacheSummaries = await listVaultCaches()
    if (options.scope && !options.scope.isCurrent()) return mergedNotes
    // 首次连接显示成功前记住当前库，不能等待 450ms 防抖，否则快速重载会恢复空列表。
    await rememberVaultCache(cacheId, () => !options.scope || options.scope.isCurrent())
    if (options.scope && !options.scope.isCurrent()) return mergedNotes
    // 适配器只保存在运行时；浏览器目录句柄和 WebDAV 密码都不会写入本地存储。
    if (activeCacheMeta?.id !== cacheId) invalidateLocalSaveContext()
    revisionByPathRef.current.clear()
    for (const note of mergedNotes) {
      if (note.remotePath) revisionByPathRef.current.set(note.remotePath, note.revision)
    }
    activeCacheIdRef.current = cacheId
    setVaultSession(adapter)
    setActiveCacheMeta(cacheMeta)
    setVaultCaches(cacheSummaries)
    setSelectedFolder((current) => preserveContext && current
      && (mergedNotes.some((note) => noteBelongsToFolder(note, current))
        || mergedDirectories.includes(current))
      ? current
      : null)
    setNotes(mergedNotes)
    setVaultDirectories(mergedDirectories)
    setPendingWebDavDirectories(preservedPendingDirectories)
    setPendingWebDavDirectoryMoves(preservedPendingDirectoryMoves)
    setTrashEntries(nextTrashEntries)
    setActiveNoteId(nextActiveNoteId)
    // 远端列表已成功刷新，允许之前读取失败的正文再自动尝试一次；同一轮失败仍由路由守卫阻止循环重试。
    setNoteLoadErrors({})
    setVaultNoteCount(mergedNotes.filter((note) => note.pendingOperation !== "delete").length)
    setSaveStates(Object.fromEntries(mergedNotes.map((note) => [note.id, getNoteSaveState(note)])))
    setVaultError(null)
    const refreshedIndexEntries = mergedNotes
      .filter((note) => note.contentLoaded && note.remotePath && loadedDocuments.has(note.remotePath))
      .map((note) => ({
        content: note.content,
        noteId: note.remotePath!,
        path: note.remotePath!,
        tags: note.tags?.join(" ") ?? "",
        title: note.title,
      }))
    await upsertNativeSearchIndex(cacheId, refreshedIndexEntries)
    if (options.scope && !options.scope.isCurrent()) return mergedNotes
    // WebDAV 也建立全文索引，但降低并发并在批次间让出时间，避免触发坚果云频率限制。
    const filesToIndex = files.filter((file) => !mergedNotes.find((note) =>
      note.remotePath === file.path && typeof note.searchText === "string",
    ))
    startVaultIndex(adapter, filesToIndex)
    if (pinSyncError) throw pinSyncError
    return mergedNotes
  }

  const pushPendingWebDavNotes = async (
    adapter: VaultAdapter,
    cacheId: string,
    currentNotes: Note[],
    scope: VaultSyncScope,
    noteIds?: ReadonlySet<string>,
    run?: SyncRun,
  ) => {
    const result = await syncWebDavNoteQueue({
      adapter,
      isCancelled: () => Boolean(run?.cancelled) || !scope.isCurrent(),
      isFatalError: (error) => error instanceof WebDavAuthenticationError,
      noteIds,
      notes: currentNotes,
      onCheckpoint: async (checkpoint) => {
        await liveEditWritesRef.current
        if (liveEditWriteErrorRef.current) throw liveEditWriteErrorRef.current
        // 不可逆的文件 MOVE/PUT/DELETE 直接写回来源 cacheId；切库后也不依赖旧 UI setter 才能恢复。
        const persisted = await saveVaultNoteQueueCheckpoint(cacheId, checkpoint)
        if (scope.isCurrent() && activeCacheIdRef.current === cacheId) latestCacheSnapshotRef.current = persisted
        return persisted.notes
      },
      onEvent: (event) => {
        if (!scope.isCurrent() || activeCacheIdRef.current !== cacheId) return
        if (event.type === "start") {
          setSyncProgress((current) => current ? { ...current, currentLabel: event.note.title, phase: "notes" } : current)
          setSaveStates((current) => ({ ...current, [event.note.id]: { status: "saving" } }))
        } else if (event.type === "synced") {
          revisionByPathRef.current.set(event.note.remotePath!, event.revision)
          setSaveStates((current) => ({ ...current, [event.note.id]: { status: "saved" } }))
        } else if (event.type === "moved") {
          revisionByPathRef.current.set(event.note.remotePath!, event.revision)
          // MOVE 检查点已由固定 cacheId 原子持久化；最终 result 会携带合并后的最新正文，事件本身不覆盖 UI。
        } else if (event.type === "deleted") {
          setSaveStates((current) => {
            const next = { ...current }
            delete next[event.note.id]
            return next
          })
        } else if (event.type === "failed") {
          setSaveStates((current) => ({
            ...current,
            [event.note.id]: { message: event.message, status: event.conflict ? "conflict" : "error" },
          }))
          setVaultError(event.message)
        } else if (event.type === "complete") {
          setSyncProgress((current) => current ? { ...current, completed: Math.min(current.total, current.completed + 1) } : current)
        }
      },
    })

    // 认证失败前可能已有文件成功上传，先保存这部分状态，再由统一入口清理失效凭据。
    if (result.fatalError) throw result.fatalError
    return result
  }

  const pushPendingWebDavAttachments = async (
    adapter: VaultAdapter,
    cacheId: string,
    currentNotes: Note[],
    scope: VaultSyncScope,
    noteIds?: ReadonlySet<string>,
    run?: SyncRun,
  ) => {
    const failedNoteIds = new Set<string>()
    if (adapter.kind !== "webdav" || !adapter.createBinaryFile) {
      return { errorMessage: null as string | null, failedNoteIds }
    }
    const deletedNoteIds = new Set(currentNotes
      .filter((note) => note.pendingOperation === "delete")
      .map((note) => note.id))
    const entries = (await listPendingVaultAttachments(cacheId))
      .filter((entry) => !deletedNoteIds.has(entry.noteId) && (!noteIds || noteIds.has(entry.noteId)))
    let errorMessage: string | null = null
    const ensuredDirectories = new Set<string>()

    // 二进制先于 Markdown 正文上传，保证其他设备读到引用时附件已经存在。
    for (const entry of entries) {
      if (run?.cancelled || !scope.isCurrent()) break
      if (activeCacheIdRef.current === cacheId) setSyncProgress((current) => current ? {
        ...current,
        currentLabel: entry.path.split("/").pop() ?? entry.path,
        phase: "attachments",
      } : current)
      try {
        const directory = entry.path.split("/").slice(0, -1).join("/")
        if (directory && !ensuredDirectories.has(directory)) {
          if (!scope.isCurrent()) break
          await adapter.ensureDirectory?.(directory)
          if (!scope.isCurrent()) break
          ensuredDirectories.add(directory)
        }
        if (!scope.isCurrent()) break
        await adapter.createBinaryFile(entry.path, new Uint8Array(entry.data), entry.mimeType)
        if (!scope.isCurrent()) break
        await updateVaultAttachmentStatus(entry, "synced")
      } catch (error) {
        // 密码失效不是单个附件失败，保留当前队列状态并终止本轮同步，避免重复发出无效请求。
        if (error instanceof WebDavAuthenticationError) throw error
        if (error instanceof VaultConflictError && adapter.readBinaryFile) {
          try {
            const remote = await adapter.readBinaryFile(entry.path)
            if (equalBytes(new Uint8Array(entry.data), remote.data)) {
              // PUT 成功后若应用在落状态前退出，重试会遇到 412；内容一致即可安全恢复为已同步。
              await updateVaultAttachmentStatus(entry, "synced")
              continue
            }
          } catch {
            // 远端校验失败时保留原始冲突，等待用户下次重试。
          }
        }
        const message = error instanceof Error ? error.message : "附件同步失败"
        failedNoteIds.add(entry.noteId)
        errorMessage = message
        await updateVaultAttachmentStatus(entry, "failed", message)
      } finally {
        if (scope.isCurrent() && activeCacheIdRef.current === cacheId) {
          setSyncProgress((current) => current ? { ...current, completed: Math.min(current.total, current.completed + 1) } : current)
        }
      }
    }
    const remainingEntries = await listPendingVaultAttachments(cacheId)
    if (scope.isCurrent() && activeCacheIdRef.current === cacheId) {
      setPendingAttachmentCount(remainingEntries.length)
      setFailedAttachmentCount(remainingEntries.filter((entry) => entry.status === "failed").length)
    }
    return { cancelled: Boolean(run?.cancelled) || !scope.isCurrent(), errorMessage, failedNoteIds }
  }

  const flushActiveWebDavWorkingCopy = async (cacheId: string) => {
    const latest = latestCacheSnapshotRef.current
    if (!latest || latest.id !== cacheId || activeCacheIdRef.current !== cacheId) {
      throw new Error("当前笔记库工作副本已失效")
    }
    const snapshot: VaultCacheSnapshot = {
      ...latest,
      activeNoteId,
      directories: vaultDirectories,
      notes: prepareNotesForCache(notesRef.current, cachePrivacyMode),
      pendingDirectories: pendingWebDavDirectories,
      pendingDirectoryMoves: pendingWebDavDirectoryMoves,
      savedAt: Date.now(),
      trash: trashEntries,
    }
    // 同步必须先越过 450ms 防抖窗口，把当前内存正文变成来源库的持久化工作副本。
    latestCacheSnapshotRef.current = snapshot
    await saveVaultCache(snapshot)
    return snapshot
  }

  const refreshVault = async (noteIds?: ReadonlySet<string>, options: { automatic?: boolean } = {}) => {
    // 新建本地事务尚未发布到内存时，同步不能用旧列表覆盖其缓存。
    if (creatingNoteRef.current || conflictResolutionBusyRef.current) return
    if (batchOrganizeRef.current) { setVaultError("正在批量整理，请等待完成"); return }
    // 新一轮重试先收起旧错误；若仍失败会立即用本轮原因替换，成功则不会残留过期提示。
    setSyncFailure(null)
    setFolderOrderConflictDismissed((current) =>
      nextFolderOrderConflictDismissed(current, options.automatic ? "automatic" : "explicit"))
    if (!vaultSession) {
      if (activeCacheMeta?.sourceKind === "webdav" && webDavConfigured) {
        if (!isOnline) {
          showSyncFailure("当前设备离线，本地修改已保留；恢复网络后再同步")
          return
        }
        const config = loadWebDavConfig()
        setIsRefreshingVault(true)
        vaultMutationBarrierRef.current += 1
        setVaultError(null)
        try {
          if (activeCacheMeta) await flushActiveWebDavWorkingCopy(activeCacheMeta.id)
          let storedPassword: string | null
          try {
            storedPassword = await loadWebDavPassword(config)
          } catch {
            showSyncFailure("无法读取系统安全存储，请重新输入；本地修改仍安全保留")
            setQuickConnectOpen(true)
            return
          }
          if (!storedPassword) {
            setQuickConnectOpen(true)
            return
          }
          // 用户仍需主动点击同步；这里只省略重复输密码，不会在应用启动时自动写云端。
          await connectWebDav(config, storedPassword)
          return
        } catch (error) {
          if (error instanceof WebDavAuthenticationError) {
            await handleWebDavAuthenticationFailure("坚果云应用密码已失效，请输入新密码；本地修改仍安全保留")
          } else {
            // 网络、限流等错误不代表密码失效，保留系统凭据并等待用户重试。
            showSyncFailure(error instanceof Error ? error.message : "连接坚果云失败，请稍后重试")
          }
        } finally {
          vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
          setIsRefreshingVault(false)
        }
        return
      }
      navigate("/settings/webdav")
      return
    }
    if (vaultSession.kind === "webdav" && !isOnline) {
      showSyncFailure("当前设备离线，本地修改已保留；恢复网络后再同步")
      return
    }
    // React 状态更新存在一个渲染间隔，使用运行令牌阻止手动与自动同步在同一时刻重复启动。
    if (activeSyncRunRef.current) return

    // 手动同步和自动同步共用防重标记；同一份失败队列不能在后台无限重试并反复刷新当前页面。
    attemptedAutoSyncQueueRef.current = autoSyncQueueKeyRef.current
    setIsRefreshingVault(true)
    vaultMutationBarrierRef.current += 1
    setVaultError(null)
    const run: SyncRun = { cancelled: false }
    activeSyncRunRef.current = run
    liveEditWriteErrorRef.current = null
    const syncCacheId = activeCacheMeta?.id
    const scopeToken = ++syncScopeSequenceRef.current
    const scope: VaultSyncScope | null = syncCacheId ? {
      adapterIdentity: vaultSession.cacheIdentity,
      cacheId: syncCacheId,
      isCurrent: () => syncScopeSequenceRef.current === scopeToken
        && activeSyncRunRef.current === run
        && activeCacheIdRef.current === syncCacheId,
    } : null
    try {
      if (!scope) throw new Error("当前笔记库缺少同步身份")
      await flushActiveWebDavWorkingCopy(scope.cacheId)
      if (!scope.isCurrent()) return
      const persistedSnapshot = await loadVaultCache(scope.cacheId, { hydrate: "all" })
      if (!persistedSnapshot || !scope.isCurrent()) throw new Error("当前笔记库同步上下文已失效")
      const pendingAttachments = activeCacheMeta?.sourceKind === "webdav"
        ? (await listPendingVaultAttachments(scope.cacheId))
          .filter((entry) => !noteIds || noteIds.has(entry.noteId)).length
        : 0
      const pendingNotes = persistedSnapshot.notes.filter((note) => note.source === "webdav"
        && note.syncStatus === "modified"
        && (!noteIds || noteIds.has(note.id))).length
      const pendingDirectories = (persistedSnapshot.pendingDirectories?.length ?? 0)
        + (persistedSnapshot.pendingDirectoryMoves?.length ?? 0)
      setSyncProgress({
        automatic: Boolean(options.automatic),
        completed: 0,
        currentLabel: "准备同步",
        phase: "attachments",
        total: pendingDirectories + pendingAttachments + pendingNotes,
      })
      // 所有手动/自动同步都汇入同一条带版本校验的写入链路，避免不同入口产生覆盖差异。
      // 定向重试也必须先完成全库目录检查点；否则附件/正文会抢先在目标路径建文件，令随后 MOVE 永久冲突。
      const directoryResult = await pushPendingWebDavDirectories(vaultSession, persistedSnapshot, scope, run)
      if (run.cancelled || directoryResult.interrupted) {
        if (scope.isCurrent()) setSyncLogs(appendSyncLog({ message: "同步已取消，未处理文件夹仍保留在本机队列", status: "error" }))
        return
      }
      const queueNotes = directoryResult.snapshot.notes
      if (!scope.isCurrent()) return
      let attachmentResult: Awaited<ReturnType<typeof pushPendingWebDavAttachments>>
      let syncResult: Awaited<ReturnType<typeof pushPendingWebDavNotes>>
      let postQueueSnapshot: VaultCacheSnapshot | null = null
      // 目录检查点已完成，附件只更新二进制状态，不回写正文；与正文上传共用编辑日志。
      // 本轮上传仍用 queueNotes 固定快照，新输入留在工作副本供下轮同步，取消/失败也必须排空日志。
      syncEditableCacheIdRef.current = scope.cacheId
      flushSync(() => setSyncEditableCacheId(scope.cacheId))
      try {
        attachmentResult = await pushPendingWebDavAttachments(vaultSession, scope.cacheId, queueNotes, scope, noteIds, run)
        if (run.cancelled || attachmentResult.cancelled) {
          if (scope.isCurrent()) setSyncLogs(appendSyncLog({ message: "同步已取消，未处理项目仍保留在本机队列", status: "error" }))
          return
        }
        const eligibleNoteIds = attachmentResult.failedNoteIds.size > 0
          ? new Set(queueNotes
              .filter((note) => (!noteIds || noteIds.has(note.id)) && !attachmentResult.failedNoteIds.has(note.id))
              .map((note) => note.id))
          : noteIds
        syncResult = await pushPendingWebDavNotes(vaultSession, scope.cacheId, queueNotes, scope, eligibleNoteIds, run)
      } finally {
        // 先让编辑器同步转只读，再排空输入日志；刷新远端列表不得越过最后一次输入。
        syncEditableCacheIdRef.current = null
        flushSync(() => setSyncEditableCacheId(null))
        await liveEditWritesRef.current
        if (liveEditWriteErrorRef.current) throw liveEditWriteErrorRef.current
        postQueueSnapshot = await loadVaultCache(scope.cacheId, { hydrate: "all" })
        if (postQueueSnapshot && scope.isCurrent()) {
          notesRef.current = postQueueSnapshot.notes
          latestCacheSnapshotRef.current = postQueueSnapshot
          setNotes(postQueueSnapshot.notes)
          setSaveStates(Object.fromEntries(postQueueSnapshot.notes.map((note) => [note.id, getNoteSaveState(note)])))
        }
      }
      if (run.cancelled || syncResult.cancelled) {
        if (scope.isCurrent()) setSyncLogs(appendSyncLog({ message: "同步已取消，已完成项目状态已保存", status: "error" }))
        return
      }
      if (!scope.isCurrent()) return
      setSyncProgress((current) => current ? { ...current, currentLabel: "刷新远端列表", phase: "refreshing" } : current)
      const previousLastSyncedAt = activeCacheMeta?.lastSyncedAt
      if (!postQueueSnapshot || !scope.isCurrent()) return
      const postSyncSnapshot = { ...directoryResult.snapshot, notes: postQueueSnapshot.notes }
      const refreshedNotes = await loadVault(vaultSession, true, postQueueSnapshot.notes, { scope, structureSnapshot: postSyncSnapshot, run })
      if (!scope.isCurrent()) return
      // 排序阶段：即使仅排序改变也完成三方判定与条件上传；结构操作未成功时暂停上传但允许拉取。
      setSyncProgress((current) => current ? { ...current, currentLabel: "同步文件夹排序", phase: "refreshing" } : current)
      const folderOrderResult = await runFolderOrderSync(vaultSession, true, {
        rootVerified: true,
        run,
        structureUploadBlocked: directoryResult.remainingCount > 0 || hasPendingStructureOperations(refreshedNotes),
      })
      if (!scope.isCurrent()) return
      const folderOrderFailed = folderOrderResult?.outcome === "error"
      const folderOrderConflicts = folderOrderResult?.outcome === "conflict"
      // 未解决的排序冲突/失败不能让整轮看起来全部同步成功。
      if (activeCacheMeta && (folderOrderFailed || folderOrderConflicts)) {
        revertLastSyncedAt(activeCacheMeta.id, previousLastSyncedAt)
      }
      const combinedError = attachmentResult.errorMessage ?? syncResult.errorMessage
        ?? (folderOrderFailed ? folderOrderResult.message ?? "文件夹排序同步失败" : null)
      if (combinedError) {
        showSyncFailure(combinedError)
        setSyncLogs(appendSyncLog({ message: `同步完成，但部分内容失败：${combinedError}`, status: "error" }))
      } else if (folderOrderConflicts) {
        setSyncLogs(appendSyncLog({ message: "笔记同步完成；文件夹排序存在冲突，待在提示中选择保留哪一份", status: "error" }))
      } else {
        const remainingAttachments = scope.cacheId ? (await listPendingVaultAttachments(scope.cacheId)).length : 0
        if (!scope.isCurrent()) return
        setSyncLogs(appendSyncLog({
          message: syncCompletionMessage(notesRef.current, remainingAttachments, directoryResult.remainingCount),
          status: "success",
        }))
      }
    } catch (error) {
      if (scope && !scope.isCurrent()) return
      const authenticationFailed = error instanceof WebDavAuthenticationError
      const message = authenticationFailed
        ? "坚果云应用密码已失效，请输入新密码；未同步修改仍保留在本机"
        : error instanceof Error ? error.message : "刷新笔记库失败"
      if (authenticationFailed) {
        await handleWebDavAuthenticationFailure(message)
      }
      showSyncFailure(message)
      setSyncLogs(appendSyncLog({ message: `同步失败：${message}`, status: "error" }))
    } finally {
      syncEditableCacheIdRef.current = null
      setSyncEditableCacheId(null)
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
      if (activeSyncRunRef.current === run) {
        activeSyncRunRef.current = null
        setSyncProgress(null)
        setIsRefreshingVault(false)
      }
    }
  }

  const cancelSync = () => {
    if (!activeSyncRunRef.current) return
    activeSyncRunRef.current.cancelled = true
    setSyncProgress((current) => current ? { ...current, currentLabel: "正在安全停止…" } : current)
  }

  const retryFailedSync = async () => {
    const failedNoteIds = new Set(notes
      .filter((note) => note.source === "webdav" && Boolean(note.syncError))
      .map((note) => note.id))
    if (activeCacheMeta?.sourceKind === "webdav") {
      const attachments = await listPendingVaultAttachments(activeCacheMeta.id)
      for (const entry of attachments) {
        if (entry.status === "failed") failedNoteIds.add(entry.noteId)
      }
    }
    if (failedNoteIds.size > 0) await refreshVault(failedNoteIds)
    else if (pinPendingCount > 0 || (folderOrderSync && (folderOrderSync.status === "error" || folderOrderSync.status === "pending"))) {
      // 只有排序失败/待上传时也能重试：完整同步的排序阶段会重新处理该库配置。
      await refreshVault()
    }
  }

  refreshVaultRef.current = refreshVault

  useEffect(() => {
    if (autoSyncMode === "manual" || !isOnline || vaultSession?.kind !== "webdav" || !activeCacheMeta) return
    const cacheId = activeCacheMeta.id
    let disposed = false
    const checkRemote = () => {
      if (document.visibilityState === "hidden" || activeSyncRunRef.current || batchOrganizeRef.current) return
      const now = Date.now()
      const key = `notes:${cacheId}`
      if (now - (folderOrderForegroundPullAtRef.current.get(key) ?? 0) < 30_000) return
      folderOrderForegroundPullAtRef.current.set(key, now)
      // 无本机待上传项目也要检查另一台设备的修改；沿用完整同步的合并与会话隔离保护。
      void flushLifecycleSave("background").then(() => {
        if (!disposed && activeCacheIdRef.current === cacheId) return refreshVaultRef.current(undefined, { automatic: true })
      }).catch((error) => setVaultError(error instanceof Error ? error.message : "检查远端更新失败"))
    }
    const timer = window.setTimeout(checkRemote, 600)
    document.addEventListener("visibilitychange", checkRemote)
    return () => { disposed = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", checkRemote) }
  }, [activeCacheMeta?.id, autoSyncMode, isOnline, vaultSession])

  useEffect(() => {
    const justReconnected = !previousOnlineRef.current && isOnline
    previousOnlineRef.current = isOnline
    if (!isOnline) {
      // 网络重新连通属于新的外部条件，允许原队列再自动尝试一次。
      attemptedAutoSyncQueueRef.current = null
      return
    }
    const shouldSync = autoSyncMode === "background"
      || (autoSyncMode === "reconnect" && justReconnected)
    if (!shouldSync || !isOnline || isRefreshingVault || pendingSyncCount === 0 || vaultSession?.kind !== "webdav") return
    if (attemptedAutoSyncQueueRef.current === autoSyncQueueKey) return

    // 队列签名包含正文内容，因此连续输入会持续重置计时；失败后签名不变，不会形成四秒一次的重试风暴。
    const timer = window.setTimeout(() => {
      attemptedAutoSyncQueueRef.current = autoSyncQueueKey
      void refreshVaultRef.current(undefined, { automatic: true })
    }, autoSyncMode === "background" ? 4_000 : 600)
    return () => window.clearTimeout(timer)
  }, [autoSyncMode, autoSyncQueueKey, isOnline, isRefreshingVault, pendingSyncCount, vaultSession])

  const changeAutoSyncMode = (mode: AutoSyncMode) => {
    setAutoSyncMode(mode)
    saveSyncPreferences({ autoSyncMode: mode })
  }

  const clearLocalSyncLogs = () => {
    clearSyncLog()
    setSyncLogs([])
  }

  const rebuildSearchIndex = async () => {
    if (!activeCacheMeta || !supportsNativeSearchIndex()) return
    await rebuildNativeSearchIndex()
    const documents = await listCachedNoteDocuments(activeCacheMeta.id)
    const entries = documents
      .filter((document) => document.path)
      .map((document) => ({
        content: document.content,
        noteId: document.path!,
        path: document.path!,
        tags: document.tags?.join(" ") ?? "",
        title: document.title,
      }))
    // 清空后立刻从当前离线快照回填，用户不需要重新连接坚果云才能恢复搜索。
    await upsertNativeSearchIndex(activeCacheMeta.id, entries)
  }

  useEffect(() => {
    if (!vaultSession?.watchChanges) return
    let disposed = false
    let refreshTimer: number | undefined
    let stopWatching: (() => void) | undefined
    void vaultSession.watchChanges(() => {
      window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => {
        if (disposed || activeSyncRunRef.current || batchOrganizeRef.current) return
        // 外部编辑只重新读取本地 Vault；保留当前路由、滚动位置和仍在编辑的工作副本。
        void loadVault(vaultSession, true, notesRef.current).catch((error) => {
          if (!disposed) setVaultError(error instanceof Error ? error.message : "刷新本地笔记库失败")
        })
      }, 500)
    }).then((unwatch) => {
      if (disposed) unwatch()
      else stopWatching = unwatch
    }).catch(() => undefined)
    return () => {
      disposed = true
      window.clearTimeout(refreshTimer)
      stopWatching?.()
    }
  }, [vaultSession])

  const selectVaultCache = async (cacheId: string) => {
    if (creatingNoteRef.current || conflictResolutionBusyRef.current) return
    if (batchOrganizeRef.current) { setVaultError("正在批量整理，请等待完成"); return }
    // 同库重新选择会把读取时的旧快照整库写回，可能抹去正在上传的检查点。
    if (activeSyncRunRef.current && cacheId === activeCacheIdRef.current) return
    const selectionToken = ++syncScopeSequenceRef.current
    try {
      const snapshot = await loadVaultCache(cacheId, { hydrate: "active" })
      if (selectionToken !== syncScopeSequenceRef.current) return
      if (!snapshot) throw new Error("缓存不存在，可能已被浏览器清理")
      // 重新保存一次只用于记录“最后使用的缓存”，快照内容不会发生改变。
      await saveVaultCache(snapshot)
      if (selectionToken !== syncScopeSequenceRef.current) return
      applyCachedSnapshot(snapshot)
      setVaultCaches(await listVaultCaches())
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "切换缓存失败")
    }
  }

  const removeVaultCache = async (cacheId: string) => {
    if (cacheId === activeCacheMeta?.id) {
      setVaultError("当前正在使用的缓存不能删除，请先切换到其他笔记库")
      return
    }
    try {
      clearPersistedBlockDrafts(cacheId)
      await deleteVaultCache(cacheId)
      setVaultCaches(await listVaultCaches())
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "删除缓存失败")
    }
  }

  const clearActiveVaultCache = async () => {
    if (batchOrganizeRef.current) { setVaultError("正在批量整理，请等待完成"); return }
    const target = activeCacheMeta
    if (!target) return
    if (activeSyncRunRef.current) {
      setVaultError("同步仍在进行，请结束后再清除当前缓存")
      return
    }
    syncScopeSequenceRef.current += 1

    // 顺序不能调换：必须先切断所有写回通道再删库。
    // latestCacheSnapshotRef 同时服务于 450ms 防抖写入和 visibilitychange 立即 flush，
    // 置空后两者都会跳过；activeCacheMeta 变为 null 后，缓存写入 effect 也会提前返回。
    latestCacheSnapshotRef.current = null
    invalidateLocalSaveContext()
    loadingNoteIdsRef.current.clear()
    revisionByPathRef.current.clear()
    // 递增代际让仍在运行的后台索引批次自行退出，不再往已清空的列表里回填正文。
    indexGenerationRef.current += 1

    setActiveCacheMeta(null)
    // 适配器闭包持有 WebDAV 应用密码，断开会话即释放；Web 端密码本就不落任何存储。
    setVaultSession(null)
    setNotes([])
    setVaultDirectories([])
    setPendingWebDavDirectories([])
    setPendingWebDavDirectoryMoves([])
    setTrashEntries([])
    setActiveNoteId("")
    setVaultNoteCount(0)
    setSelectedFolder(null)
    setQuery("")
    setIndexProgress(null)
    setSaveStates({})
    setVaultError(null)

    try {
      clearPersistedBlockDrafts(target.id)
      await deleteVaultCache(target.id)
      await clearNativeSearchIndex(target.id).catch(() => undefined)
      setVaultCaches(await listVaultCaches())
      navigate("/notes")
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "清除缓存失败")
    }
  }

  const openLocalVault = async () => {
    if (batchOrganizeRef.current) { setVaultError("正在批量整理，请等待完成"); return }
    setIsOpeningVault(true)
    setVaultError(null)
    try {
      const adapter = await selectLocalVaultAdapter()
      if (adapter) await loadVault(adapter)
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "读取本地笔记库失败")
    } finally {
      setIsOpeningVault(false)
    }
  }

  const loadNoteDocument = useCallback(async (note: Note) => {
    if (note.contentLoaded || !note.remotePath || loadingNoteIdsRef.current.has(note.id)) return

    // 详情、路由恢复和嵌入预览共用同一读取入口，集合去重避免对坚果云产生重复 GET。
    loadingNoteIdsRef.current.add(note.id)
    setLoadingNoteIds((current) => new Set(current).add(note.id))
    setNoteLoadErrors((current) => {
      if (!current[note.id]) return current
      const next = { ...current }
      delete next[note.id]
      return next
    })

    try {
      const cachedDocument = !vaultSession && activeCacheMeta
        ? await loadCachedNoteDocument(activeCacheMeta.id, note.id)
        : null
      if (!vaultSession && !cachedDocument) throw new Error("正文尚未缓存，请重新连接原笔记库")
      const remotePath = resolveWebDavPhysicalPath(note.remotePath, pendingDirectoryMovesRef.current, vaultSession)
      const remoteDocument = cachedDocument ? null : await vaultSession!.readTextFile(remotePath)
      const document = cachedDocument ?? remoteDocument!
      const contentIndex = cachedDocument
        ? {
            frontmatter: cachedDocument.frontmatter,
            outgoingLinks: cachedDocument.outgoingLinks,
            searchText: `${cachedDocument.content} ${(cachedDocument.tags ?? []).join(" ")}`.toLocaleLowerCase(),
            tags: cachedDocument.tags,
          }
        : indexNoteContent(document.content)
      if (remoteDocument) revisionByPathRef.current.set(note.remotePath, remoteDocument.revision)
      setNotes((current) =>
        current.map((currentNote) =>
          currentNote.id === note.id
            ? {
                ...currentNote,
                baseContent: cachedDocument?.baseContent ?? document.content,
                content: document.content,
                ...contentIndex,
                contentCached: Boolean(cachedDocument || currentNote.contentCached),
                revision: remoteDocument?.revision ?? currentNote.revision,
                contentLoaded: true,
                readOnly: currentNote.format === "canvas" || (currentNote.source === "webdav" ? false : currentNote.readOnly),
                syncStatus: currentNote.source === "webdav" ? "synced" : currentNote.syncStatus,
              }
            : currentNote,
        ),
      )
      if (note.source === "webdav") {
        setSaveStates((current) => ({ ...current, [note.id]: { status: "saved" } }))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取笔记失败"
      if (error instanceof WebDavAuthenticationError) {
        await handleWebDavAuthenticationFailure("坚果云应用密码已失效，请输入新密码后重新读取正文")
      }
      // 读取失败是视图状态，不写入 Markdown 正文，也不伪装成已加载完成，重试仍可读取原文。
      setNoteLoadErrors((current) => ({ ...current, [note.id]: message }))
    } finally {
      loadingNoteIdsRef.current.delete(note.id)
      setLoadingNoteIds((current) => {
        const next = new Set(current)
        next.delete(note.id)
        return next
      })
    }
  }, [activeCacheMeta, handleWebDavAuthenticationFailure, vaultSession])

  const selectNote = async (note: Note) => {
    setActiveNoteId(note.id)
    await loadNoteDocument(note)
  }

  const openNote = (note: Note) => {
    // 路由状态记录来源列表，刷新详情后依然能返回原目录，而不是退回一个含旧筛选的伪 `/notes`。
    // 用 effectiveFolder 而不是 selectedFolder：从跟随态进入另一篇笔记时，
    // 返回目标应是当前实际显示的目录，而不是详情路由留下来的空值。
    // 日历详情返回原日期和视图，继续打开笔记链接时沿用该来源。
    const returnTo = location.pathname === "/calendar" ? `${location.pathname}${location.search}` : noteRouteMatch
      ? getNoteReturnRoute(location.state, libraryView, effectiveFolder)
      : getNotesListRoute(libraryView, effectiveFolder)
    navigate(`/notes/${encodeURIComponent(note.id)}`, { state: { returnTo } })
    void selectNote(note)
  }

  // 侧栏菜单与空态引导共用一个实现：切换视图时一并清掉目录、关键词和标签，
  // 否则新视图会带着与它无关的旧筛选渲染。
  const selectLibraryView = useCallback((view: LibraryView) => {
    setQuery("")
    setLibraryView(view)
    setSelectedFolder(null)
    navigate(getNotesListRoute(view, null), {
      replace: hasMobileNavigationOverlay(locationRef.current.state),
      state: hasMobileNavigationOverlay(locationRef.current.state) ? { mobileOverlayTarget: true } : undefined,
    })
  }, [navigate])

  const revealSearchResult = (note: Note) => {
    const targetFolder = note.folder && note.folder !== "根目录" ? note.folder : null
    // 全局搜索是一条原子导航意图：先清掉会隐藏目标的旧筛选，再把目录、返回路径和详情一次提交。
    // 普通列表仍走 openNote，保留原有 recent/starred/目录返回语义。
    setQuery("")
    setSelectedTag(null)
    setLibraryView("all")
    setSelectedFolder(targetFolder)
    setNestedFolderNotesPath(null)
    navigate(`/notes/${encodeURIComponent(note.id)}`, {
      state: { returnTo: getNotesListRoute("all", targetFolder) },
    })
    void selectNote(note)
  }

  useEffect(() => {
    const routeNoteId = noteRouteMatch?.params.noteId
    if (!routeNoteId || !cacheReady) return
    // 手机端直达失效链接也必须进入详情层，才能展示恢复入口；否则会无提示地停在笔记库首页。
    const decodedNoteId = resolveRouteNoteId(routeNoteId, notes.map((note) => note.id))
    // 重命名的笔记状态先于路由 transition 提交；这几帧保留同一编辑器，避免清空详情并丢失焦点。
    const moving = pendingNoteRouteMove.current
    if (moving && moving.from === decodedNoteId && notes.some((note) => note.id === moving.to)) return
    if (moving?.to === decodedNoteId) pendingNoteRouteMove.current = null
    const routeNote = notes.find((note) => note.id === decodedNoteId)
    if (!routeNote) {
      // 详情不存在或缓存尚未包含目标时绝不能继续展示上一篇笔记，避免地址与正文错位。
      if (activeNoteId) setActiveNoteId("")
      return
    }
    if (routeNote.id !== activeNoteId) setActiveNoteId(routeNote.id)
    if (shouldAutoLoadRouteNote({
      contentLoaded: Boolean(routeNote.contentLoaded),
      hasLoadError: Boolean(noteLoadErrors[routeNote.id]),
      isLoading: loadingNoteIdsRef.current.has(routeNote.id),
    })) {
      void loadNoteDocument(routeNote)
    }
  }, [activeNoteId, cacheReady, loadNoteDocument, noteLoadErrors, noteRouteMatch?.params.noteId, notes])

  const reloadActiveNote = async () => {
    if (!activeNote) return
    if (activeNote.syncStatus === "modified" || activeNote.syncStatus === "conflict") {
      setVaultError("当前笔记有尚未同步的本地修改，不能直接用远端正文覆盖")
      return
    }
    const path = activeNote.remotePath
    if (!path || !vaultSession) return

    if (localSaveCoordinatorRef.current.hasPending(activeNote.id)) {
      setVaultError("笔记仍在保存，请稍后再重新加载")
      return
    }

    const pendingTimer = saveTimersRef.current.get(activeNote.id)
    if (pendingTimer) {
      window.clearTimeout(pendingTimer)
      saveTimersRef.current.delete(activeNote.id)
      pendingLocalSavesRef.current.delete(activeNote.id)
    }
    setSaveStates((current) => ({ ...current, [activeNote.id]: { status: "saving" } }))

    try {
      const physicalPath = resolveWebDavPhysicalPath(path, pendingDirectoryMovesRef.current, vaultSession)
      const document = await vaultSession.readTextFile(physicalPath)
      revisionByPathRef.current.set(path, document.revision)
      setNotes((current) => current.map((note) =>
        note.id === activeNote.id
          ? {
              ...note,
              baseContent: document.content,
              content: document.content,
              preview: buildNotePreview(document.content, note.format),
              ...indexNoteContent(document.content),
              revision: document.revision,
              updatedAt: "刚刚重新加载",
            }
          : note,
      ))
      setSaveStates((current) => ({
        ...current,
        [activeNote.id]: { status: "saved" },
      }))
      setVaultError(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : "重新加载笔记失败"
      setSaveStates((current) => ({
        ...current,
        [activeNote.id]: { message, status: "error" },
      }))
      setVaultError(message)
    }
  }

  const resolveActiveConflict = async (strategy: "local" | "merge" | "remote", selectedFile?: VaultFileEntry) => {
    const note = activeNote
    const path = note?.previousRemotePath ?? note?.remotePath
    if (!note || note.syncStatus !== "conflict" || !path || !vaultSession) return
    if (strategy === "remote" && !selectedFile && !window.confirm("采用云端版本会放弃这篇笔记尚未同步的本地修改，是否继续？")) {
      return
    }

    const cacheId = activeCacheMeta?.id
    if (!cacheId || activeSyncRunRef.current || conflictResolutionBusyRef.current || isManagingNote || vaultMutationBarrierRef.current > 0) return
    conflictResolutionBusyRef.current = true
    let finishResolution!: () => void
    conflictResolutionDoneRef.current = new Promise<void>((resolve) => { finishResolution = resolve })
    vaultMutationBarrierRef.current += 1
    setIsManagingNote(true)
    setIsResolvingConflict(true)
    setRemoteConflictChoice(null)
    const isCurrent = () => activeCacheIdRef.current === cacheId
      && notesRef.current.some((current) => current.id === note.id && current.content === note.content
        && current.localEditSequence === note.localEditSequence
        && current.remotePath === note.remotePath && current.syncStatus === "conflict")
    setSaveStates((current) => ({ ...current, [note.id]: { status: "saving" } }))
    setVaultError(null)
    try {
      // 三种选择都先读取最新远端版本：后续上传会基于新的 ETag，避免冲突处理期间再次覆盖他人修改。
      const physicalPath = selectedFile?.path ?? resolveWebDavPhysicalPath(path, pendingDirectoryMovesRef.current, vaultSession)
      let remoteDocument
      try {
        remoteDocument = await vaultSession.readTextFile(physicalPath)
      } catch (error) {
        if (strategy !== "remote" || selectedFile || !(error instanceof WebDavHttpError) || error.status !== 404) throw error
        const candidates = await findRemoteConflictCandidates(vaultSession, physicalPath)
        if (!isCurrent()) return
        if (candidates.length === 0) throw new Error(`云端原文件已不存在，未找到同名文件：${physicalPath}。本地正文已保留，请确认文件是否被重命名或删除。`)
        setRemoteConflictChoice({ cacheId, noteId: note.id, sourcePath: physicalPath, candidates })
        setSaveStates((current) => ({ ...current, [note.id]: { status: "conflict", message: `云端原文件已不存在：${physicalPath}。请确认要采用的同名文件。` } }))
        return
      }
      if (!isCurrent()) return
      if (strategy === "remote") {
        const file = selectedFile ?? { path, name: path.split("/").pop()! }
        // 先保存被放弃的本地正文；备份失败就停止采用，避免修复路径时丢掉唯一的工作副本。
        adoptRemoteConflictDocument(notesRef.current, note.id, file, remoteDocument)
        const protectedVersion = await saveNoteVersion({ cacheId, noteId: `webdav:${file.path}`, content: note.content, title: note.title, reason: "恢复前" })
        if (!protectedVersion) throw new Error("无法保存本地保护版本，采用云端已取消")
        if (!isCurrent()) return
        const nextNotes = adoptRemoteConflictDocument(notesRef.current, note.id, file, remoteDocument, vaultSession.getDisplayPath?.(file.path) ?? file.path)
        const restoredId = `webdav:${file.path}`
        const latest = latestCacheSnapshotRef.current
        if (!latest || latest.id !== cacheId) throw new Error("当前笔记库已变化，请重试")
        const snapshot = { ...latest, activeNoteId: restoredId, notes: prepareNotesForCache(nextNotes, cachePrivacyMode), savedAt: Date.now() }
        latestCacheSnapshotRef.current = snapshot
        try {
          await saveVaultCache(snapshot, { updateLastCache: false })
        } catch (error) {
          // 写入失败后生命周期保存仍应使用旧身份，不能留下“新路由 + 旧正文列表”的半完成快照。
          if (latestCacheSnapshotRef.current === snapshot) latestCacheSnapshotRef.current = latest
          throw error
        }
        if (!isCurrent()) return
        notesRef.current = nextNotes
        setNotes(nextNotes)
        revisionByPathRef.current.delete(note.remotePath!)
        revisionByPathRef.current.set(file.path, remoteDocument.revision)
        setSaveStates((current) => {
          const next = { ...current }
          delete next[note.id]
          next[restoredId] = { status: "saved" }
          return next
        })
        setActiveNoteId(restoredId)
        navigate(`/notes/${encodeURIComponent(restoredId)}`, { replace: true })
        return
      }
      const mergeResult = strategy === "merge"
        ? mergeMarkdownVersions(note.baseContent, note.content, remoteDocument.content)
        : null
      revisionByPathRef.current.set(path, remoteDocument.revision)
      setNotes((current) => current.map((candidate) => {
        if (candidate.id !== note.id) return candidate
        if (strategy === "local") {
          return {
            ...candidate,
            baseContent: remoteDocument.content,
            mergeConflictCount: undefined,
            revision: remoteDocument.revision,
            syncError: undefined,
            syncStatus: "modified",
          }
        }
        if (strategy === "merge" && mergeResult) {
          return {
            ...candidate,
            ...indexNoteContent(mergeResult.content),
            baseContent: remoteDocument.content,
            content: mergeResult.content,
            mergeConflictCount: mergeResult.conflictCount || undefined,
            preview: buildNotePreview(mergeResult.content, candidate.format),
            revision: remoteDocument.revision,
            syncError: undefined,
            syncStatus: mergeResult.conflictCount > 0 ? "conflict" : "modified",
            updatedAt: mergeResult.conflictCount > 0 ? "合并后仍有重叠修改" : "刚刚自动合并",
          }
        }
        return candidate
      }))
      setSaveStates((current) => ({
        ...current,
        [note.id]: mergeResult && mergeResult.conflictCount > 0
          ? { message: `仍有 ${mergeResult.conflictCount} 处重叠修改`, status: "conflict" }
          : { status: "pending" },
      }))
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : "读取云端冲突版本失败"
      setSaveStates((current) => ({ ...current, [note.id]: { message, status: "conflict" } }))
      setVaultError(message)
    } finally {
      conflictResolutionBusyRef.current = false
      conflictResolutionDoneRef.current = null
      finishResolution()
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
      if (activeCacheIdRef.current === cacheId) setIsManagingNote(false)
      setIsResolvingConflict(false)
    }
  }

  const { confirmRepairs, repairDialog } = useLinkRepairDialog(activeCacheMeta?.id, vaultSession, location.key)
  const prepareMarkdownLinkRepairs = async (move: MarkdownPathMove, action: "移动" | "重命名") => {
    const moves = [move]
    const isCurrent = () => activeCacheIdRef.current === (activeCacheMeta?.id ?? null)
      && assetResolverContextRef.current.vaultSession === vaultSession
    const currentNotes = notesRef.current.filter((note) =>
      note.pendingOperation !== "delete" && note.remotePath && /\.md$/i.test(note.remotePath),
    )
    const cachedById = new Map<string, Awaited<ReturnType<typeof listCachedNoteDocuments>>[number]>()
    const cachedByPath = new Map<string, Awaited<ReturnType<typeof listCachedNoteDocuments>>[number]>()
    if (activeCacheMeta) {
      try {
        for (const document of await listCachedNoteDocuments(activeCacheMeta.id)) {
          cachedById.set(document.noteId, document)
          if (document.path) cachedByPath.set(document.path, document)
        }
      } catch {
        // IndexedDB 不可用时继续尝试从已加载正文或当前 Vault 读取，移动操作本身不应被缓存故障阻断。
      }
    }

    const repairs: MarkdownLinkRepair[] = []
    let unavailableCount = 0
    for (const note of currentNotes) {
      const oldPath = note.remotePath!
      let content = note.contentLoaded ? note.content : undefined
      if (content === undefined) content = cachedById.get(note.id)?.content ?? cachedByPath.get(oldPath)?.content
      if (content === undefined && vaultSession?.readTextFile) {
        try {
          const physicalPath = resolveWebDavPhysicalPath(oldPath, pendingDirectoryMovesRef.current, vaultSession)
          content = (await vaultSession.readTextFile(physicalPath)).content
        } catch {
          unavailableCount += 1
          continue
        }
      }
      if (content === undefined) {
        unavailableCount += 1
        continue
      }

      const result = rewriteMarkdownLinksForMoves(content, oldPath, moves)
      if (result.changedCount > 0) {
        repairs.push({
          changedCount: result.changedCount,
          content: result.content,
          newPath: resolveMarkdownMovedPath(oldPath, moves),
          noteId: note.id,
          oldPath,
        })
      }
    }
    if (!isCurrent()) return null
    if (!repairs.length) return { linkRepairs: repairs, unavailableCount }

    const choice = await confirmRepairs({ action, move, repairs, unavailableCount })
    if (choice === "cancel" || !isCurrent()) return null
    if (choice === "skip") return { linkRepairs: [], unavailableCount }

    // 自定义弹窗不会暂停后台同步；确认后不能用预览时的正文覆盖更新。
    const latest = new Map(notesRef.current.map((note) => [note.id, note]))
    const affected = new Set(repairs.map((repair) => repair.noteId))
    if (currentNotes.some((note) => {
      if (!affected.has(note.id)) return false
      const current = latest.get(note.id)
      return !current || current.pendingOperation === "delete" || current.remotePath !== note.remotePath
        || current.revision !== note.revision || current.content !== note.content
    })) {
      setVaultError("受影响的笔记已变化，请重新操作以检查链接")
      return null
    }
    return { linkRepairs: repairs, unavailableCount }
  }

  const applyWebDavLinkRepairs = (
    candidate: Note,
    repairs: ReadonlyMap<string, MarkdownLinkRepair>,
  ): Note => {
    const repair = repairs.get(candidate.id)
    if (!repair) return candidate
    return {
      ...candidate,
      content: repair.content,
      contentCached: true,
      contentLoaded: true,
      ...indexNoteContent(repair.content),
      modifiedAt: Date.now(),
      preview: buildNotePreview(repair.content, candidate.format),
      readOnly: false,
      syncError: undefined,
      syncStatus: candidate.syncStatus === "conflict" ? "conflict" : "modified",
      updatedAt: `已修复 ${repair.changedCount} 个相对链接 · 待同步`,
      writeContentAfterMove: candidate.pendingOperation === "move" ? true : candidate.writeContentAfterMove,
    }
  }

  const moveNote = async (
    noteId: string,
    folderPath: string | null,
    requestedTitle?: string,
    navigateAfter = true,
  ) => {
    const note = notes.find((candidate) => candidate.id === noteId)
    const adapter = vaultSession
    const isWebDavNote = note?.source === "webdav"
    if (!note?.remotePath || note.readOnly || (!adapter && !isWebDavNote)) {
      setVaultError("当前笔记不能移动，请打开一个可写的本地 Vault")
      return
    }
    if (saveStates[note.id]?.status === "saving" || localSaveCoordinatorRef.current.hasPending(note.id)) {
      setVaultError("笔记仍在保存，请稍后再移动")
      return
    }
    const origin = { cacheId: activeCacheMeta?.id ?? null, session: adapter }
    const isCurrent = () => isNoteMoveScopeCurrent(origin, {
      cacheId: activeCacheIdRef.current,
      session: assetResolverContextRef.current.vaultSession,
    })
    const pathSegments = note.remotePath.split("/").filter(Boolean)
    const normalizedTitle = requestedTitle?.trim().replace(/[\\/:*?"<>|]/g, "-")
    const filename = normalizedTitle ? `${normalizedTitle}.md` : pathSegments[pathSegments.length - 1]
    if (!filename) return
    const directory = folderPath?.split(/\s*\/\s*/).filter(Boolean).join("/") ?? ""
    const targetPath = directory ? `${directory}/${filename}` : filename
    const webDavConfig = loadWebDavConfig()
    const offlineWebDavTarget = `${webDavConfig.remotePath.replace(/\/+$/g, "")}/${targetPath.replace(/^\/+/, "")}`
      .replace(/\/{2,}/g, "/")
    const storageTargetPath = adapter?.getStoragePath?.(targetPath)
      ?? (isWebDavNote ? offlineWebDavTarget : targetPath)
    if (storageTargetPath === note.remotePath) return
    const targetIdentity = normalizeVaultPathIdentity(storageTargetPath)
    // 云端改名和移动先在本机换 ID。待删除的条目及尚未移走的原路径也不能被复用。
    const targetOccupied = () => isWebDavNote && notesRef.current.some((candidate) =>
      candidate.id !== note.id && (
        candidate.id === `webdav:${storageTargetPath}`
        || (candidate.remotePath && normalizeVaultPathIdentity(candidate.remotePath) === targetIdentity)
        || (candidate.previousRemotePath && normalizeVaultPathIdentity(candidate.previousRemotePath) === targetIdentity)
      ),
    )
    if (targetOccupied()) {
      setVaultError(`目标目录已存在同名笔记：${filename}`)
      return
    }
    const prepared = await prepareMarkdownLinkRepairs(
      { fromPath: note.remotePath, toPath: storageTargetPath },
      normalizedTitle ? "重命名" : "移动",
    )
    // 链接检测与弹窗确认期间可能切库或出现同名笔记，写入前重新核对来源和目标。
    if (!prepared || !isCurrent() || !notesRef.current.some((current) => current.id === note.id)) return
    const { linkRepairs, unavailableCount } = prepared
    if (targetOccupied()) {
      setVaultError(`目标目录已存在同名笔记：${filename}`)
      return
    }
    setVaultError(null)
    const repairsByNoteId = new Map(linkRepairs.map((repair) => [repair.noteId, repair]))
    const prepareRouteMove = (nextId: string) => {
      const currentLocation = locationRef.current
      const syncRoute = shouldSyncMovedNoteRoute({
        availableIds: notesRef.current.map((current) => current.id),
        movedNoteId: note.id,
        navigateAfter,
        routeNoteId: noteRouteMatchRef.current?.params.noteId,
        sameLocation: currentLocation.key === location.key,
      })
      if (syncRoute) pendingNoteRouteMove.current = { from: note.id, to: nextId }
      return () => {
        setActiveNoteId((current) => (syncRoute || current === note.id ? nextId : current))
        if (syncRoute) navigate(`/notes/${encodeURIComponent(nextId)}`, { replace: true, state: currentLocation.state })
      }
    }

    if (note.pendingOperation === "create") {
      const nextId = `webdav:${storageTargetPath}`
      // 尚未上传的新笔记移动时只改本地目标路径，不会产生任何远端 MOVE 请求。
      const finishRouteMove = prepareRouteMove(nextId)
      setNotes((current) => current.map((candidate) => {
        const repaired = applyWebDavLinkRepairs(candidate, repairsByNoteId)
        return candidate.id === note.id
          ? {
            ...repaired,
            editorSessionKey: repaired.editorSessionKey ?? repaired.id,
            folder: deriveRemoteFolder(targetPath),
            id: nextId,
            remotePath: storageTargetPath,
            title: normalizedTitle || repaired.title,
            draft: normalizedTitle ? false : repaired.draft,
            updatedAt: normalizedTitle ? "刚刚重命名 · 待同步" : "刚刚移动 · 待同步",
          }
          : repaired
      }))
      setSaveStates((current) => {
        const next = { ...current }
        delete next[note.id]
        next[nextId] = { status: "pending" }
        for (const repair of linkRepairs) {
          if (repair.noteId !== note.id) next[repair.noteId] = { status: "pending" }
        }
        return next
      })
      if (activeCacheMeta?.sourceKind === "webdav") {
        void remapVaultAttachmentNoteId(activeCacheMeta.id, note.id, nextId)
      }
      if (activeCacheMeta) void remapNoteVersions(activeCacheMeta.id, note.id, nextId)
      if (unavailableCount > 0) setVaultError(`已移动；另有 ${unavailableCount} 篇未缓存正文，暂无法检查其中的相对链接`)
      finishRouteMove()
      return
    }

    if (isWebDavNote) {
      const nextId = `webdav:${storageTargetPath}`
      // 已存在的云端笔记先记录原路径；真正 MOVE 仅由显式同步触发并携带 ETag 条件。
      const finishRouteMove = prepareRouteMove(nextId)
      setNotes((current) => current.map((candidate) => {
        const repaired = applyWebDavLinkRepairs(candidate, repairsByNoteId)
        return candidate.id === note.id
          ? {
            ...repaired,
            editorSessionKey: repaired.editorSessionKey ?? repaired.id,
            folder: deriveRemoteFolder(targetPath),
            id: nextId,
            pendingOperation: "move",
            previousRemotePath: repaired.previousRemotePath ?? repaired.remotePath,
            remotePath: storageTargetPath,
            syncError: undefined,
            syncStatus: "modified",
            writeContentAfterMove: true,
            title: normalizedTitle || repaired.title,
            draft: normalizedTitle ? false : repaired.draft,
            updatedAt: normalizedTitle ? "刚刚重命名 · 待同步" : "刚刚移动 · 待同步",
          }
          : repaired
      }))
      setSaveStates((current) => {
        const next = { ...current }
        delete next[note.id]
        next[nextId] = { status: "pending" }
        for (const repair of linkRepairs) {
          if (repair.noteId !== note.id) next[repair.noteId] = { status: "pending" }
        }
        return next
      })
      if (activeCacheMeta?.sourceKind === "webdav") {
        void remapVaultAttachmentNoteId(activeCacheMeta.id, note.id, nextId)
      }
      if (activeCacheMeta) void remapNoteVersions(activeCacheMeta.id, note.id, nextId)
      if (unavailableCount > 0) setVaultError(`已移动；另有 ${unavailableCount} 篇未缓存正文，暂无法检查其中的相对链接`)
      finishRouteMove()
      return
    }

    if (!adapter?.moveTextFile) {
      setVaultError("当前笔记库不支持移动文件")
      return
    }

    setIsManagingNote(true)
    setVaultError(null)
    try {
      const result = await adapter.moveTextFile(note.remotePath, storageTargetPath)
      if (!isCurrent()) return
      const nextId = `${adapter.kind}:${result.path}`
      revisionByPathRef.current.delete(note.remotePath)
      revisionByPathRef.current.set(result.path, result.revision)
      localSaveCoordinatorRef.current.forgetPath(note.remotePath)
      const writtenRepairs = new Map<string, { content: string; revision?: string }>()
      for (const repair of linkRepairs) {
        try {
          const expectedRevision = repair.noteId === note.id
            ? result.revision
            : revisionByPathRef.current.get(repair.oldPath)
          const writeResult = await adapter.writeTextFile?.(repair.newPath, repair.content, expectedRevision)
          if (!isCurrent()) return
          if (!writeResult) continue
          revisionByPathRef.current.delete(repair.oldPath)
          revisionByPathRef.current.set(repair.newPath, writeResult.revision)
          writtenRepairs.set(repair.noteId, { content: repair.content, revision: writeResult.revision })
        } catch (error) {
          if (!isCurrent()) return
          setVaultError(error instanceof Error
            ? `笔记已移动，但修复相对链接时失败：${error.message}`
            : "笔记已移动，但部分相对链接修复失败")
        }
      }
      const finishRouteMove = prepareRouteMove(nextId)
      setNotes((current) => current.map((candidate) => {
        const written = writtenRepairs.get(candidate.id)
        const repaired = written
          ? {
              ...candidate,
              content: written.content,
              contentCached: true,
              contentLoaded: true,
              ...indexNoteContent(written.content),
              preview: buildNotePreview(written.content, candidate.format),
              revision: written.revision,
            }
          : candidate
        return candidate.id === note.id
          ? {
            ...repaired,
            editorSessionKey: repaired.editorSessionKey ?? repaired.id,
            folder: deriveRemoteFolder(result.path),
            id: nextId,
            remotePath: result.path,
            revision: written?.revision ?? result.revision,
            title: normalizedTitle || repaired.title,
            draft: normalizedTitle ? false : repaired.draft,
            updatedAt: normalizedTitle ? "刚刚重命名" : "刚刚移动",
            modifiedAt: Date.now(),
          }
          : repaired
      }))
      setSaveStates((current) => {
        const next = { ...current }
        delete next[note.id]
        next[nextId] = { status: "saved" }
        return next
      })
      if (activeCacheMeta) void remapNoteVersions(activeCacheMeta.id, note.id, nextId)
      if (unavailableCount > 0) setVaultError(`已移动；另有 ${unavailableCount} 篇正文不可读取，暂无法检查其中的相对链接`)
      finishRouteMove()
    } catch (error) {
      if (isCurrent()) setVaultError(error instanceof Error ? error.message : "移动笔记失败")
    } finally {
      setIsManagingNote(false)
    }
  }

  const moveActiveNote = (folderPath: string | null, requestedTitle?: string) =>
    moveNote(activeNoteId, folderPath, requestedTitle)

  const restoreActiveNoteVersion = async (content: string) => {
    if (!activeNote || content === activeNote.content) return
    if (restoringVersionRef.current) throw new Error("正在恢复历史版本，请等待本次操作完成")
    const cacheId = activeCacheMeta?.id
    if (!cacheId) throw new Error("当前笔记库不可用，无法保存恢复前版本")
    const { id, content: original, format, title } = activeNote
    const generation = restoreScopeRef.current.generation
    const revisionKey = `${cacheId}\u0000${id}`
    const contentRevision = noteContentRevisionRef.current.get(revisionKey) ?? 0
    restoringVersionRef.current = true
    try {
      // 保护版本必须先完成 IndexedDB 事务；等待期间笔记、库或正文变化时，放弃覆盖。
      const protectedVersion = await saveNoteVersion({ cacheId, content: original, noteId: id, reason: "恢复前", title })
      if (!protectedVersion) throw new Error("无法保存恢复前版本，正文未修改")
      if (restoreScopeRef.current.generation !== generation || (noteContentRevisionRef.current.get(revisionKey) ?? 0) !== contentRevision
        || activeCacheIdRef.current !== cacheId
        || notesRef.current.find((note) => note.id === id)?.content !== original) {
        throw new Error("笔记或正文已变化，恢复已取消；请重新选择历史版本")
      }
      if (isRefreshingVault || vaultMutationBarrierRef.current > 0) {
        throw new Error("笔记库正在更新，恢复已取消；请稍后重试")
      }
      updateNoteById(id, { content, preview: buildNotePreview(content, format) })
    } finally {
      restoringVersionRef.current = false
    }
  }

  const restoreActiveNoteVersionAsCopy = async (content: string, createdAt: number, expectedNoteId: string, expectedCacheId: string) => {
    const source = activeNote
    const cacheId = activeCacheMeta?.id
    if (!source?.remotePath || !cacheId || source.id !== expectedNoteId || cacheId !== expectedCacheId) {
      throw new Error("笔记已切换，请重新打开历史版本")
    }
    if (creatingHistoryCopyRef.current) throw new Error("正在创建历史副本，请等待完成")
    if (isRefreshingVault || vaultMutationBarrierRef.current > 0) throw new Error("笔记库正在更新，请稍后再创建副本")
    const adapter = vaultSession
    const isWebDav = activeCacheMeta?.sourceKind === "webdav"
    if ((!adapter && (!isWebDav || !webDavConfigured))
      || (adapter && !isWebDav && (!adapter.createTextFile || adapter.readOnly))) {
      throw new Error("请先打开可写的笔记库再创建历史副本")
    }

    const generation = restoreScopeRef.current.generation
    const displaySourcePath = toBackupDisplayPath(source.remotePath)
    const sourceTitle = source.title.trim() || source.remotePath.split("/").pop()?.replace(/\.(?:canvas|md)$/i, "") || "笔记"
    const timestamp = Number.isFinite(createdAt) ? createdAt : Date.now()
    const config = loadWebDavConfig()
    const resolveStoragePath = (displayPath: string) => adapter?.getStoragePath?.(displayPath)
      ?? (isWebDav
        ? `${config.remotePath.replace(/\/+$/g, "")}/${displayPath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/")
        : displayPath)
    const reserved = new Set(notesRef.current.map((note) => note.remotePath?.replace(/\\/g, "/").toLocaleLowerCase())
      .filter((path): path is string => Boolean(path)))
    const { displayPath, filename, storagePath } = uniqueHistoryCopyPath({
      displaySourcePath,
      reservedStoragePaths: reserved,
      resolveStoragePath,
      sourceTitle,
      timestamp: formatFileTimestamp(new Date(timestamp)),
    })
    const now = Date.now()
    creatingHistoryCopyRef.current = true
    try {
      // 本地 Vault 先由适配器确认文件创建成功；WebDAV 只创建待同步工作副本，绝不隐式上传。
      const result = isWebDav ? null : await adapter!.createTextFile!(storagePath, content)
      if (restoreScopeRef.current.generation !== generation || activeCacheIdRef.current !== cacheId) {
        throw new Error(result ? `副本已写入原笔记库：${result.path}；当前已切换笔记库，请返回原库查看` : "笔记库已切换，创建副本已取消")
      }
      const path = result?.path ?? storagePath
      const id = `${isWebDav ? "webdav" : adapter!.kind}:${path}`
      const copy: Note = {
        ...indexNoteContent(content),
        content,
        contentCached: true,
        contentLoaded: true,
        draft: false,
        format: source.format,
        folder: deriveRemoteFolder(displayPath),
        id,
        modifiedAt: now,
        pendingOperation: isWebDav ? "create" : undefined,
        preview: buildNotePreview(content, source.format),
        readOnly: false,
        remotePath: path,
        revision: result?.revision,
        source: isWebDav ? "webdav" : "local",
        starred: false,
        syncStatus: isWebDav ? "modified" : undefined,
        title: filename.replace(/\.(?:canvas|md)$/i, ""),
        updatedAt: isWebDav ? "刚刚创建 · 待同步" : "刚刚创建",
      }
      if (result) revisionByPathRef.current.set(path, result.revision)
      setNotes((current) => [copy, ...current])
      setSaveStates((current) => ({ ...current, [id]: { status: isWebDav ? "pending" : "saved" } }))
      setVaultNoteCount((count) => count + 1)
      setLibraryView("all")
      setActiveNoteId(id)
      navigate(`/notes/${encodeURIComponent(id)}`)
    } finally {
      creatingHistoryCopyRef.current = false
    }
  }

  const createLocalFolder = async (requestedName: string, parentFolder: string | null) => {
    const adapter = vaultSession
    const isWebDavWorkspace = adapter?.kind === "webdav" || activeCacheMeta?.sourceKind === "webdav"
    const isWritableLocalVault = Boolean(
      adapter?.createDirectory && (adapter.kind === "browser" || adapter.kind === "tauri"),
    )
    if (!isWebDavWorkspace && !isWritableLocalVault) {
      setVaultError("请先打开可写的笔记库")
      return
    }
    const name = sanitizeFolderName(requestedName)
    if (!name) {
      setVaultError("文件夹名称无效，请换一个名称")
      return
    }
    const folderPath = parentFolder ? `${parentFolder} / ${name}` : name
    if (folders.some((folder) => folder.path === folderPath)) {
      setVaultError(`文件夹已存在：${folderPath}`)
      return
    }

    setIsManagingNote(true)
    setVaultError(null)
    try {
      if (isWebDavWorkspace) {
        // 坚果云目录先进入本机工作副本，只有用户点击同步时才执行远端 MKCOL。
        setPendingWebDavDirectories((current) => [...new Set([...current, folderPath])])
      } else {
        await adapter!.createDirectory!(toStorageDirectoryPath(folderPath))
      }
      setVaultDirectories((current) => [...new Set([...current, folderPath])])
      setLibraryView("all")
      setSelectedFolder(folderPath)
      navigate(getNotesListRoute("all", folderPath))
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "新建文件夹失败")
    } finally {
      setIsManagingNote(false)
    }
  }

  const renameLocalFolder = async (folderPath: string, requestedName: string) => {
    // 发起重命名这一刻的排序库身份：异步完成时即使已经切库，迁移也只写发起库。
    const folderOrderOrigin = { key: folderOrderKey, syncCacheId: folderOrderSyncCacheId }
    const adapter = vaultSession
    if (!adapter?.moveDirectory || (adapter.kind !== "browser" && adapter.kind !== "tauri")) {
      setVaultError("当前本地 Vault 不支持文件夹重命名")
      return
    }
    const name = sanitizeFolderName(requestedName)
    const segments = folderPath.split(/\s*\/\s*/).filter(Boolean)
    if (!name || segments.length === 0) {
      setVaultError("文件夹名称无效，请换一个名称")
      return
    }
    const targetFolder = [...segments.slice(0, -1), name].join(" / ")
    if (targetFolder === folderPath) return
    if (folders.some((folder) => folder.path === targetFolder)) {
      setVaultError(`目标文件夹已存在：${targetFolder}`)
      return
    }
    const candidates = notes.filter((note) => note.source === "local" && noteBelongsToFolder(note, folderPath))
    if (candidates.some((note) => saveStates[note.id]?.status === "saving")) {
      setVaultError("该目录仍有笔记正在保存，请稍后再重命名")
      return
    }

    const sourceStorageDirectory = toStorageDirectoryPath(folderPath)
    const targetStorageDirectory = toStorageDirectoryPath(targetFolder)
    const prepared = await prepareMarkdownLinkRepairs({
      fromPath: sourceStorageDirectory,
      kind: "directory",
      toPath: targetStorageDirectory,
    }, "重命名")
    if (!prepared) return
    const { linkRepairs, unavailableCount } = prepared

    setIsManagingNote(true)
    setVaultError(null)
    try {
      const copied = await adapter.moveDirectory(sourceStorageDirectory, targetStorageDirectory)
      // 浏览器复制会改变修改时间。只有源版本仍一致时，才把后续写入的校验基准迁到新文件。
      const movedRevision = (path: string, previous?: string) => {
        const pair = copied?.get(path)
        return pair && (!previous || previous === pair.source) ? pair.target : previous
      }
      const plans = new Map(candidates.flatMap((note) => {
        const filename = note.remotePath?.split("/").pop()
        const target = filename
          ? getFolderRenameTarget(note.folder, folderPath, name, filename)
          : null
        return target ? [[note.id, {
          folder: target.folder,
          id: `${adapter.kind}:${target.relativePath}`,
          remotePath: target.relativePath,
          revision: movedRevision(target.relativePath, revisionByPathRef.current.get(note.remotePath ?? "") ?? note.revision),
        }] as const] : []
      }))
      const writtenRepairs = new Map<string, { content: string; revision?: string }>()
      for (const repair of linkRepairs) {
        try {
          const writeResult = await adapter.writeTextFile?.(
            repair.newPath,
            repair.content,
            movedRevision(repair.newPath, revisionByPathRef.current.get(repair.oldPath)),
          )
          if (!writeResult) continue
          revisionByPathRef.current.delete(repair.oldPath)
          revisionByPathRef.current.set(repair.newPath, writeResult.revision)
          writtenRepairs.set(repair.noteId, { content: repair.content, revision: writeResult.revision })
        } catch (error) {
          setVaultError(error instanceof Error
            ? `文件夹已重命名，但修复相对链接时失败：${error.message}`
            : "文件夹已重命名，但部分相对链接修复失败")
        }
      }
      // 目录级移动已经由适配器原子完成；用户确认后，再把受影响正文写入它们的新路径。
      setNotes((current) => current.map((note) => {
        const plan = plans.get(note.id)
        const written = writtenRepairs.get(note.id)
        const repaired = written
          ? {
              ...note,
              content: written.content,
              contentCached: true,
              contentLoaded: true,
              ...indexNoteContent(written.content),
              preview: buildNotePreview(written.content, note.format),
              revision: written.revision,
            }
          : note
        return plan ? { ...repaired, ...plan, revision: written?.revision ?? plan.revision, modifiedAt: Date.now(), updatedAt: "刚刚移动" } : repaired
      }))
      setSaveStates((current) => {
        const next = { ...current }
        for (const [previousId, plan] of plans) {
          const state = next[previousId]
          delete next[previousId]
          next[plan.id] = state ?? { status: "saved" }
        }
        return next
      })
      for (const note of candidates) {
        const plan = plans.get(note.id)
        if (!plan || !note.remotePath) continue
        revisionByPathRef.current.delete(note.remotePath)
        revisionByPathRef.current.set(plan.remotePath, writtenRepairs.get(note.id)?.revision ?? plan.revision)
        if (activeCacheMeta) void remapNoteVersions(activeCacheMeta.id, note.id, plan.id)
      }
      setVaultDirectories((current) => current.map((path) =>
        replaceFolderPrefix(path, folderPath, targetFolder),
      ))
      const activePlan = plans.get(activeNoteId)
      if (activePlan) setActiveNoteId(activePlan.id)
      // 只有 moveDirectory 成功才会走到这里；排序偏好随之迁移到新路径，失败时保持原顺序不动。
      migrateFolderOrderPath(folderPath, targetFolder, folderOrderOrigin)
      setSelectedFolder(targetFolder)
      setLibraryView("all")
      navigate(getNotesListRoute("all", targetFolder), { replace: true })
      if (unavailableCount > 0) setVaultError(`已重命名；另有 ${unavailableCount} 篇正文不可读取，暂无法检查其中的相对链接`)
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "重命名文件夹失败")
    } finally {
      setIsManagingNote(false)
    }
  }

  const deleteLocalFolder = async (folderPath: string) => {
    const adapter = vaultSession
    if (!adapter?.moveDirectory || (adapter.kind !== "browser" && adapter.kind !== "tauri")) {
      setVaultError("当前本地 Vault 不支持删除文件夹")
      return
    }
    const candidates = notes.filter((note) => note.source === "local" && noteBelongsToFolder(note, folderPath))
    if (candidates.some((note) => saveStates[note.id]?.status === "saving")) {
      setVaultError("该目录仍有笔记正在保存，请稍后再删除")
      return
    }

    setIsManagingNote(true)
    setVaultError(null)
    try {
      const trashId = createTrashId()
      const originalPath = toStorageDirectoryPath(folderPath)
      const trashedPath = buildLocalTrashPath(trashId, originalPath)
      await adapter.moveDirectory(originalPath, trashedPath)
      const candidateIds = new Set(candidates.map((note) => note.id))
      const remainingNotes = notes.filter((note) => !candidateIds.has(note.id))
      setNotes(remainingNotes)
      setVaultDirectories((current) => current.filter((path) =>
        path !== folderPath && !path.startsWith(`${folderPath} / `),
      ))
      setSaveStates((current) => {
        const next = { ...current }
        for (const noteId of candidateIds) delete next[noteId]
        return next
      })
      setVaultNoteCount((count) => Math.max(0, count - candidateIds.size))
      setTrashEntries((current) => [{
        deletedAt: Date.now(),
        folderPath,
        id: trashId,
        kind: "folder",
        notes: candidates,
        originalPath,
        source: "local",
        trashedPath,
      }, ...current])
      if (candidateIds.has(activeNoteId)) setActiveNoteId(remainingNotes[0]?.id ?? "")
      setSelectedFolder(null)
      setLibraryView("all")
      navigate("/notes", { replace: true })
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "删除文件夹失败")
    } finally {
      setIsManagingNote(false)
    }
  }

  const renameWebDavFolder = async (folderPath: string, requestedName: string) => {
    // 发起重命名这一刻的排序库身份：异步完成时即使已经切库，迁移也只写发起库。
    const folderOrderOrigin = { key: folderOrderKey, syncCacheId: folderOrderSyncCacheId }
    if (isRefreshingVault || isManagingNote) {
      setVaultError("正在处理笔记库，请稍后再重命名文件夹")
      return
    }
    if (activeCacheMeta?.sourceKind !== "webdav") {
      setVaultError("当前版本先支持坚果云文件夹批量重命名")
      return
    }
    const directoryPlan = createFolderRenamePlan({
      directories: [...new Set([...vaultDirectories, ...folders.map((folder) => folder.path)])],
      pendingDirectories: pendingWebDavDirectories,
      requestedName,
      sourceFolder: folderPath,
    })
    if (!directoryPlan) {
      setVaultError("文件夹名称无效或目标文件夹已存在，请换一个名称")
      return
    }
    if (directoryPlan.targetFolder === folderPath) return
    // 路径迁移覆盖整棵子树，包括界面隐藏的 delete tombstone；是否修链接与是否迁移物理路径分开判断。
    const initialCandidates = notes.filter((note) => note.source === "webdav" && noteBelongsToFolder(note, folderPath))
    if (initialCandidates.some((note) => !note.remotePath
      || (note.pendingOperation !== "create" && !note.revision))) {
      setVaultError("该目录仍有远端版本信息尚未读取，请重新连接后再重命名")
      return
    }

    const originCacheId = activeCacheMeta.id
    const webDavConfig = loadWebDavConfig()
    const sourceStorageDirectory = vaultSession?.getStoragePath?.(toStorageDirectoryPath(folderPath))
      ?? `${webDavConfig.remotePath.replace(/\/+$/g, "")}/${toStorageDirectoryPath(folderPath)}`.replace(/\/{2,}/g, "/")
    const targetStorageDirectory = vaultSession?.getStoragePath?.(toStorageDirectoryPath(directoryPlan.targetFolder))
      ?? `${webDavConfig.remotePath.replace(/\/+$/g, "")}/${toStorageDirectoryPath(directoryPlan.targetFolder)}`.replace(/\/{2,}/g, "/")
    const pathMove: MarkdownPathMove = {
      fromPath: sourceStorageDirectory,
      kind: "directory",
      toPath: targetStorageDirectory,
    }
    const prepared = await prepareMarkdownLinkRepairs(pathMove, "重命名")
    if (!prepared) return
    const { linkRepairs, unavailableCount } = prepared
    const selectedRepairIds = new Set(linkRepairs.map((repair) => repair.noteId))

    setIsManagingNote(true)
    vaultMutationBarrierRef.current += 1
    setVaultError(null)
    try {
      if (activeCacheIdRef.current !== originCacheId) return
      const latestSnapshot = latestCacheSnapshotRef.current
      if (!latestSnapshot || latestSnapshot.id !== originCacheId) throw new Error("笔记库工作副本已变化，请重试重命名")
      const currentNotes = notesRef.current
      const currentDirectoryPlan = createFolderRenamePlan({
        directories: latestSnapshot.directories ?? vaultDirectories,
        pendingDirectories: latestSnapshot.pendingDirectories ?? [],
        requestedName,
        sourceFolder: folderPath,
      })
      if (!currentDirectoryPlan || currentDirectoryPlan.targetFolder !== directoryPlan.targetFolder) {
        throw new Error("文件夹结构已变化，请重试重命名")
      }
      const candidates = currentNotes.filter((note) => note.source === "webdav" && noteBelongsToFolder(note, folderPath))
      if (candidates.some((note) => !note.remotePath || (note.pendingOperation !== "create" && !note.revision))) {
        throw new Error("该目录的笔记状态已变化，请重新连接后再重命名")
      }
      const candidateIds = new Set(candidates.map((note) => note.id))
      const occupiedPaths = new Set(currentNotes
        .filter((note) => !candidateIds.has(note.id) && note.pendingOperation !== "delete")
        .map((note) => note.remotePath)
        .filter((path): path is string => Boolean(path)))
      const plans = new Map<string, { folder: string; id: string; remotePath: string }>()
      for (const note of candidates) {
        const pathSegments = note.remotePath!.split("/").filter(Boolean)
        const filename = pathSegments[pathSegments.length - 1]
        const target = filename
          ? getFolderRenameTarget(note.folder, folderPath, currentDirectoryPlan.targetFolder.split(" / ").slice(-1)[0] ?? requestedName, filename)
          : null
        if (!target) throw new Error("文件夹名称无效，请换一个名称")
        const remotePath = vaultSession?.getStoragePath?.(target.relativePath)
          ?? `${webDavConfig.remotePath.replace(/\/+$/g, "")}/${target.relativePath}`.replace(/\/{2,}/g, "/")
        if (occupiedPaths.has(remotePath)) throw new Error(`目标目录已存在同名笔记：${filename}`)
        plans.set(note.id, { folder: target.folder, id: `webdav:${remotePath}`, remotePath })
      }
      // 链接检查可能等待了 IndexedDB/远端读取；先把此刻最新正文落盘，再基于它计算路径迁移。
      const currentSnapshot: VaultCacheSnapshot = {
        ...latestSnapshot,
        notes: prepareNotesForCache(currentNotes, cachePrivacyMode),
        savedAt: Date.now(),
      }
      latestCacheSnapshotRef.current = currentSnapshot
      await saveVaultCache(currentSnapshot, { updateLastCache: false })
      if (activeCacheIdRef.current !== originCacheId) return
      const moveRemoteDirectory = !isPendingDirectoryTree(folderPath, latestSnapshot.pendingDirectories ?? [])
      const noteIdMap = new Map([...plans].map(([previousNoteId, plan]) => [previousNoteId, plan.id]))
      const remapOptions = {
        moveRemoteDirectory,
        sourceDirectory: sourceStorageDirectory,
        sourceFolder: folderPath,
        targetDirectory: targetStorageDirectory,
        targetFolder: currentDirectoryPlan.targetFolder,
      }
      const nextDirectoryMoves = moveRemoteDirectory
        ? [...(latestSnapshot.pendingDirectoryMoves ?? []), {
          id: globalThis.crypto?.randomUUID?.() ?? `move-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          sourceFolder: folderPath,
          targetFolder: currentDirectoryPlan.targetFolder,
        }]
        : latestSnapshot.pendingDirectoryMoves ?? []
      const nextNotes: Note[] = currentNotes.map((note) => {
        let repaired = note
        if (selectedRepairIds.has(note.id) && note.remotePath) {
          const freshRepair = rewriteMarkdownLinksForMoves(note.content, note.remotePath, [pathMove])
          if (freshRepair.changedCount > 0) {
            repaired = applyWebDavLinkRepairs(note, new Map([[note.id, {
              changedCount: freshRepair.changedCount,
              content: freshRepair.content,
              newPath: resolveMarkdownMovedPath(note.remotePath, [pathMove]),
              noteId: note.id,
              oldPath: note.remotePath,
            }]]))
          }
        }
        const remapped = remapWebDavNoteForDirectory(repaired, remapOptions)
        if (remapped === repaired) return repaired
        return {
          ...remapped,
          syncError: undefined,
          // 目录级 MOVE 自己携带已同步文件；只有正文修复或原本未同步的笔记需要进入文件写入队列。
          syncStatus: selectedRepairIds.has(note.id) || note.syncStatus === "modified" ? "modified" as const : note.syncStatus,
          updatedAt: "文件夹已在本机重命名 · 待同步",
        }
      })
      const nextTrashEntries = remapWebDavTrashForDirectory(latestSnapshot.trash ?? [], remapOptions)
      const nextActiveNoteId = noteIdMap.get(latestSnapshot.activeNoteId) ?? latestSnapshot.activeNoteId
      const snapshot: VaultCacheSnapshot = {
        ...activeCacheMeta,
        activeNoteId: nextActiveNoteId,
        directories: currentDirectoryPlan.directories,
        notes: prepareNotesForCache(nextNotes, cachePrivacyMode),
        pendingDirectories: currentDirectoryPlan.pendingDirectories,
        pendingDirectoryMoves: nextDirectoryMoves,
        savedAt: Date.now(),
        trash: nextTrashEntries,
      }
      // vault 元数据、正文、附件和结构队列在一个事务中改键；崩溃时不可能只剩孤立的新正文 key。
      await commitVaultDirectoryRename({
        expectedDocuments: new Map(currentNotes
          .filter((note) => note.contentLoaded)
          .map((note) => [note.id, note.content])),
        noteIds: noteIdMap,
        snapshot,
        sourceDirectory: sourceStorageDirectory,
        targetDirectory: targetStorageDirectory,
      })
      if (activeCacheIdRef.current !== originCacheId) return

      latestCacheSnapshotRef.current = snapshot
      setVaultDirectories(currentDirectoryPlan.directories)
      setPendingWebDavDirectories(currentDirectoryPlan.pendingDirectories)
      setPendingWebDavDirectoryMoves(nextDirectoryMoves)
      setNotes(nextNotes)
      setTrashEntries(nextTrashEntries)
      setSaveStates((current) => {
        const next = { ...current }
        for (const [oldId, plan] of plans) {
          const previous = next[oldId]
          delete next[oldId]
          next[plan.id] = selectedRepairIds.has(oldId) || previous?.status === "pending"
            ? { status: "pending" }
            : previous ?? { status: "saved" }
        }
        for (const repair of linkRepairs) if (!plans.has(repair.noteId)) next[repair.noteId] = { status: "pending" }
        return next
      })
      if (nextActiveNoteId !== activeNoteId) setActiveNoteId(nextActiveNoteId)
      for (const [previousNoteId, plan] of plans) {
        void remapNoteVersions(originCacheId, previousNoteId, plan.id)
        const previous = candidates.find((note) => note.id === previousNoteId)
        if (previous?.remotePath) {
          revisionByPathRef.current.delete(previous.remotePath)
          revisionByPathRef.current.set(plan.remotePath, previous.revision)
        }
      }
      migrateFolderOrderPath(folderPath, currentDirectoryPlan.targetFolder, folderOrderOrigin)
      setSelectedFolder(currentDirectoryPlan.targetFolder)
      setLibraryView("all")
      navigate(getNotesListRoute("all", currentDirectoryPlan.targetFolder), { replace: true })
      if (unavailableCount > 0) setVaultError(`已重命名；另有 ${unavailableCount} 篇未缓存正文，暂无法检查其中的相对链接`)
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "重命名文件夹失败")
    } finally {
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
      if (activeCacheIdRef.current === originCacheId) setIsManagingNote(false)
    }
  }

  const deleteWebDavFolder = async (folderPath: string) => {
    if (activeCacheMeta?.sourceKind !== "webdav" || isRefreshingVault || isManagingNote || activeSyncRunRef.current || vaultMutationBarrierRef.current) {
      setVaultError("当前状态不能删除该文件夹")
      return
    }
    const cacheId = activeCacheMeta.id
    const candidates = notes.filter((note) => note.source === "webdav" && note.pendingOperation !== "delete" && noteBelongsToFolder(note, folderPath))
    if (!candidates.length) return
    // 目录列表里可能只有摘要。远端删除成功会清除正文缓存，必须先给回收站留一份可恢复的正文。
    const snapshots = new Map<string, Note>()
    setIsManagingNote(true)
    setVaultError(null)
    try {
      for (const note of candidates) {
        if (activeCacheIdRef.current !== cacheId) return
        if (note.contentLoaded) {
          snapshots.set(note.id, note)
          continue
        }
        const cached = note.contentCached ? await loadCachedNoteDocument(cacheId, note.id) : null
        if (cached) {
          snapshots.set(note.id, { ...hydrateNoteFromCachedDocument(note, cached), readOnly: note.format === "canvas" })
          continue
        }
        if (!vaultSession || !note.remotePath || note.pendingOperation === "create" || note.syncStatus === "modified") {
          throw new Error(`《${note.title}》缺少可恢复的正文，请先重新连接并打开笔记`)
        }
        const path = resolveWebDavPhysicalPath(note.remotePath, pendingDirectoryMovesRef.current, vaultSession)
        const document = await vaultSession.readTextFile(path)
        if (note.revision && document.revision !== note.revision) throw new Error(`《${note.title}》远端版本已变更，请先同步`)
        snapshots.set(note.id, {
          ...note, ...indexNoteContent(document.content), baseContent: document.content, content: document.content,
          contentCached: true, contentLoaded: true, readOnly: note.format === "canvas", revision: document.revision,
          preview: buildNotePreview(document.content, note.format),
        })
      }
      if (activeCacheIdRef.current !== cacheId) return
      // 等待读取时若笔记已改动或开始同步，不能把旧快照当作最新正文删除。
      const latest = new Map(notesRef.current.map((note) => [note.id, note]))
      if (activeSyncRunRef.current || candidates.some((note) => {
        const current = latest.get(note.id)
        return !current || current.pendingOperation !== note.pendingOperation || current.localEditSequence !== note.localEditSequence
          || (current.contentLoaded && current.content !== snapshots.get(note.id)?.content)
      })) throw new Error("文件夹内容已变化，请重新确认")
    } catch (error) {
      if (activeCacheIdRef.current === cacheId) setVaultError(error instanceof Error ? error.message : "未能读取完整正文，文件夹未删除")
      return
    } finally {
      if (activeCacheIdRef.current === cacheId) setIsManagingNote(false)
    }
    const candidateIds = new Set(snapshots.keys())
    const createdIds = new Set(notes
      .filter((note) => candidateIds.has(note.id) && note.pendingOperation === "create")
      .map((note) => note.id))
    // 已上传文件进入可撤销墓碑；从未上传的新文件直接撤销创建，因此不会产生远端 DELETE。
    setNotes((current) => current
      .filter((note) => !createdIds.has(note.id))
      .map((note) => candidateIds.has(note.id)
        ? {
            ...snapshots.get(note.id)!,
            operationBeforeDelete: note.pendingOperation === "move" ? "move" as const : undefined,
            pendingOperation: "delete" as const,
            previousRemotePath: note.previousRemotePath ?? note.remotePath,
            syncError: undefined,
            syncStatus: "modified" as const,
            updatedAt: "文件夹已在本机删除 · 待同步",
          }
        : note))
    setSaveStates((current) => {
      const next = { ...current }
      for (const noteId of candidateIds) {
        if (createdIds.has(noteId)) delete next[noteId]
        else next[noteId] = { status: "pending" }
      }
      return next
    })
    setVaultNoteCount((count) => Math.max(0, count - candidateIds.size))
    setTrashEntries((current) => [{
      deletedAt: Date.now(),
      folderPath,
      id: createTrashId(),
      kind: "folder",
      notes: [...snapshots.values()],
      originalPath: folderPath,
      source: "webdav",
    }, ...current])
    if (candidateIds.has(activeNoteId)) {
      const fallback = availableNotes.find((note) => !candidateIds.has(note.id))
      setActiveNoteId(fallback?.id ?? "")
    }
    setSelectedFolder(null)
    setLibraryView("all")
    navigate("/notes", { replace: true })
  }

  const renameFolder = (folderPath: string, requestedName: string) => {
    if (vaultSession?.kind === "browser" || vaultSession?.kind === "tauri") {
      void renameLocalFolder(folderPath, requestedName)
      return
    }
    void renameWebDavFolder(folderPath, requestedName)
  }

  const deleteFolder = (folderPath: string) => {
    if (vaultSession?.kind === "browser" || vaultSession?.kind === "tauri") {
      void deleteLocalFolder(folderPath)
      return
    }
    void deleteWebDavFolder(folderPath)
  }

  const discardEmptyDraft = async (note: Note) => {
    if (!isDiscardableEmptyDraft(note)) return false
    if (discardingDraftIdsRef.current.has(note.id)) return false
    discardingDraftIdsRef.current.add(note.id)
    const draftCacheId = activeCacheMeta?.id ?? null

    const coordinator = localSaveCoordinatorRef.current
    const pendingTimer = saveTimersRef.current.get(note.id)
    if (pendingTimer) {
      window.clearTimeout(pendingTimer)
      saveTimersRef.current.delete(note.id)
      pendingLocalSavesRef.current.delete(note.id)
      coordinator.cancelNote(note.id)
    } else if (coordinator.hasPending(note.id)) {
      // 已进入文件 API 的写入不能撤销；先保留草稿，避免删除后旧写入又把文件创建回来。
      setVaultError("笔记仍在保存，请稍后再离开空白草稿")
      discardingDraftIdsRef.current.delete(note.id)
      return false
    }

    try {
      if (note.source === "local" && note.remotePath) {
        if (!vaultSession?.deleteTextFile) throw new Error("当前本地笔记库不支持撤销空白草稿")
        await vaultSession.deleteTextFile(note.remotePath, note.revision)
        revisionByPathRef.current.delete(note.remotePath)
      }
      if (note.source === "webdav" && activeCacheMeta?.sourceKind === "webdav") {
        // WebDAV 新稿尚未上传，直接清理工作副本及其附件队列，避免撤销动作产生远端写入或回收站记录。
        await discardPendingVaultAttachments(activeCacheMeta.id, new Set([note.id]))
        setPendingAttachmentCount((await listPendingVaultAttachments(activeCacheMeta.id)).length)
      }

      // 删除文件期间用户可能已经切换笔记库；旧请求只能清理旧文件，不能再改写新库状态。
      if ((assetResolverContextRef.current.activeCacheMeta?.id ?? null) !== draftCacheId) return false
      const currentNotes = notesRef.current
      const remainingNotes = currentNotes.filter((candidate) => candidate.id !== note.id)
      setNotes((current) => current.filter((candidate) => candidate.id !== note.id))
      setSaveStates((current) => {
        const next = { ...current }
        delete next[note.id]
        return next
      })
      setVaultNoteCount((count) => Math.max(0, count - 1))
      setActiveNoteId((current) => current === note.id
        ? remainingNotes.find((candidate) => candidate.pendingOperation !== "delete")?.id ?? ""
        : current)
      return true
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "撤销空白草稿失败")
      return false
    } finally {
      discardingDraftIdsRef.current.delete(note.id)
    }
  }

  const deleteNote = async (noteId: string, navigateAfter = true) => {
    const note = notes.find((candidate) => candidate.id === noteId)
    const adapter = vaultSession
    const isWebDavNote = note?.source === "webdav"
    if (!note?.remotePath || note.readOnly || (!adapter && !isWebDavNote)) {
      setVaultError("当前笔记不能删除，请打开一个可写的本地 Vault")
      return
    }
    if (saveStates[note.id]?.status === "saving" || localSaveCoordinatorRef.current.hasPending(note.id)) {
      setVaultError("笔记仍在保存，请稍后再删除")
      return
    }
    const notePath = note.remotePath
    if (note.pendingOperation === "create") {
      const currentIndex = notes.findIndex((candidate) => candidate.id === note.id)
      const remainingNotes = notes.filter((candidate) => candidate.id !== note.id)
      const nextNote = remainingNotes[Math.min(Math.max(currentIndex, 0), remainingNotes.length - 1)] ?? null
      // 未同步的新笔记只存在于本机，删除它等价于撤销创建，不涉及远端数据。
      setNotes(remainingNotes)
      setSaveStates((current) => {
        const next = { ...current }
        delete next[note.id]
        return next
      })
      setVaultNoteCount((count) => Math.max(0, count - 1))
      setTrashEntries((current) => [{
        deletedAt: Date.now(),
        id: createTrashId(),
        kind: "note",
        notes: [note],
        originalPath: notePath,
        source: "webdav",
      }, ...current])
      if (activeNoteId === note.id) setActiveNoteId(nextNote?.id ?? "")
      if (navigateAfter) {
        navigate(nextNote ? `/notes/${encodeURIComponent(nextNote.id)}` : "/notes", { replace: true })
      }
      return
    }

    if (isWebDavNote) {
      const currentIndex = availableNotes.findIndex((candidate) => candidate.id === note.id)
      const nextVisibleNotes = availableNotes.filter((candidate) => candidate.id !== note.id)
      const nextNote = nextVisibleNotes[Math.min(Math.max(currentIndex, 0), nextVisibleNotes.length - 1)] ?? null
      // 删除先写入本地墓碑并从界面隐藏，远端 DELETE 仍需用户点击同步才会执行。
      setNotes((current) => current.map((candidate) => candidate.id === note.id
        ? {
            ...candidate,
            operationBeforeDelete: candidate.pendingOperation === "move" ? "move" : undefined,
            pendingOperation: "delete",
            previousRemotePath: candidate.previousRemotePath ?? candidate.remotePath,
            syncError: undefined,
            syncStatus: "modified",
            updatedAt: "已在本机删除 · 待同步",
          }
        : candidate))
      setSaveStates((current) => ({ ...current, [note.id]: { status: "pending" } }))
      setVaultNoteCount((count) => Math.max(0, count - 1))
      setTrashEntries((current) => [{
        deletedAt: Date.now(),
        id: createTrashId(),
        kind: "note",
        notes: [note],
        originalPath: notePath,
        source: "webdav",
      }, ...current])
      if (activeNoteId === note.id) setActiveNoteId(nextNote?.id ?? "")
      if (navigateAfter) {
        navigate(nextNote ? `/notes/${encodeURIComponent(nextNote.id)}` : "/notes", { replace: true })
      }
      return
    }

    if (!adapter?.moveTextFile) {
      setVaultError("当前笔记库不支持删除文件")
      return
    }

    setIsManagingNote(true)
    setVaultError(null)
    try {
      const trashId = createTrashId()
      const trashedPath = buildLocalTrashPath(trashId, notePath)
      await adapter.moveTextFile(notePath, trashedPath)
      const currentIndex = notes.findIndex((candidate) => candidate.id === note.id)
      const remainingNotes = notes.filter((candidate) => candidate.id !== note.id)
      const nextNote = remainingNotes[Math.min(Math.max(currentIndex, 0), remainingNotes.length - 1)] ?? null

      revisionByPathRef.current.delete(note.remotePath)
      localSaveCoordinatorRef.current.forgetPath(note.remotePath)
      setNotes(remainingNotes)
      setSaveStates((current) => {
        const next = { ...current }
        delete next[note.id]
        return next
      })
      setVaultNoteCount((count) => Math.max(0, count - 1))
      setTrashEntries((current) => [{
        deletedAt: Date.now(),
        id: trashId,
        kind: "note",
        notes: [note],
        originalPath: notePath,
        source: "local",
        trashedPath,
      }, ...current])
      if (activeNoteId === note.id) setActiveNoteId(nextNote?.id ?? "")
      if (navigateAfter) {
        navigate(nextNote ? `/notes/${encodeURIComponent(nextNote.id)}` : "/notes", { replace: true })
      }
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "删除笔记失败")
    } finally {
      setIsManagingNote(false)
    }
  }

  const organizeSelectedNotes = async (ids: string[], action: BatchOrganizeAction, progress: (completed: number, total: number) => void) => {
    const meta = activeCacheMeta
    const adapter = vaultSession
    if (!meta || isOpeningVault || isManagingNote || activeSyncRunRef.current || isRefreshingVault || vaultMutationBarrierRef.current > 0 || loadingNoteIdsRef.current.size) {
      throw new Error("笔记库正在读取、保存或同步，请稍后重试")
    }
    if (attachmentQueue.getSnapshot().some((batch) => batch.status === "queued" || batch.status === "writing" || batch.retrying || batch.reinserting)) {
      throw new Error("附件仍在插入，请等待完成后再批量整理")
    }
    const webdav = meta.sourceKind === "webdav"
    if (!webdav && (!adapter || adapter.readOnly)) throw new Error("请先连接可写的本地笔记库")
    batchOrganizeRef.current = true
    vaultMutationBarrierRef.current += 1
    latestCacheSnapshotRef.current = null
    setIsManagingNote(true)
    setVaultError(null)
    let previous: BatchOrganizeState = { notes: notesRef.current, trash: trashEntries, activeNoteId }
    const current = () => activeCacheIdRef.current === meta.id
    try {
      // 等旧防抖快照落盘后再持有工作副本写权，避免批量修改被先前渲染覆盖。
      await Promise.all([cacheSnapshotWritesRef.current, liveEditWritesRef.current])
      if (!current()) throw new Error("笔记库已切换")
      const result = await organizeNotes({
        action, ids, initial: previous, adapter, webdav, isCurrent: current,
        resolvePath: (path) => adapter?.getStoragePath?.(path)
          ?? (webdav ? batchWebDavPath(notesRef.current, path) : path),
        blocked: (note) => localSaveCoordinatorRef.current.hasPending(note.id)
          || ["saving", "error", "conflict"].includes(saveStates[note.id]?.status ?? "")
          || Boolean(attachmentQueueRef.current?.getSnapshot().some((batch) => batch.target.noteId === note.id && (batch.status === "queued" || batch.status === "writing" || batch.retrying || batch.reinserting))),
        loadDocument: async (note) => (await loadCachedNoteDocument(meta.id, note.id)) ?? undefined,
        beforeWrite: async (note, content) => { await saveNoteVersion({ cacheId: meta.id, noteId: note.id, title: note.title, content, reason: "编辑前" }) },
        progress,
        commit: async (state) => {
          if (!current()) throw new Error("笔记库已切换")
          // 未参与本次修改的笔记沿用最新内存对象，保留在途自动保存完成后的版本号与索引。
          state.notes = state.notes.map((note) => previous.notes.find((old) => old.id === note.id) === note
            ? notesRef.current.find((latest) => latest.id === note.id) ?? note : note)
          const snapshot = { ...meta, ...state, directories: vaultDirectories,
            pendingDirectories: pendingWebDavDirectories, pendingDirectoryMoves: pendingWebDavDirectoryMoves,
            notes: prepareNotesForCache(state.notes, cachePrivacyMode), savedAt: Date.now() }
          try {
            await saveVaultCache(snapshot)
          } finally {
            // 原生文件操作已经完成时，即使缓存报错也必须展示实际状态；工作副本错误则留在内存供重试。
            if (current()) {
              notesRef.current = state.notes
              setNotes(state.notes); setTrashEntries(state.trash); setActiveNoteId(state.activeNoteId)
              setVaultNoteCount(state.notes.filter((note) => note.pendingOperation !== "delete").length)
              for (const note of state.notes) if (note.remotePath) revisionByPathRef.current.set(note.remotePath, note.revision)
              const changedStatuses = Object.fromEntries(state.notes
                .filter((note) => previous.notes.find((old) => old.id === note.id) !== note)
                .map((note) => [note.id, { status: webdav ? "pending" as const : "saved" as const }]))
              setSaveStates((states) => ({ ...states, ...changedStatuses }))
              if (noteRouteMatch && previous.activeNoteId !== state.activeNoteId) {
                navigate(state.activeNoteId ? `/notes/${encodeURIComponent(state.activeNoteId)}` : "/notes", { replace: true })
              }
            }
          }
          for (const old of previous.notes) {
            if (state.notes.some((note) => note.id === old.id)) continue
            const moved = state.notes.find((note) => note.editorSessionKey === (old.editorSessionKey ?? old.id))
            if (moved) {
              await remapNoteVersions(meta.id, old.id, moved.id)
              if (webdav) await remapVaultAttachmentNoteId(meta.id, old.id, moved.id)
            }
          }
          previous = state
        },
      })
      setVaultError(result.issues.length ? `批量整理完成 ${result.succeededIds.length} 篇，详情见结果清单` : null)
      return result
    } finally {
      batchOrganizeRef.current = false
      vaultMutationBarrierRef.current = Math.max(0, vaultMutationBarrierRef.current - 1)
      if (current()) setIsManagingNote(false)
    }
  }

  const deleteActiveNote = () => deleteNote(activeNoteId)

  const restoreTrashEntries = async (entryIds: ReadonlySet<string>) => {
    const entries = trashEntries.filter((entry) => entryIds.has(entry.id))
    if (entries.length === 0) return
    setIsManagingNote(true)
    setVaultError(null)
    const restoredEntryIds = new Set<string>()
    const workingNotes = [...notesRef.current]
    let restoredNoteCount = 0

    for (const entry of entries) {
      try {
        if (entry.source === "local") {
          const adapter = vaultSession
          if (!adapter || (adapter.kind !== "browser" && adapter.kind !== "tauri") || !entry.trashedPath) {
            throw new Error("请重新打开原本地 Vault 后再恢复")
          }
          if (entry.kind === "folder") {
            if (!adapter.moveDirectory) throw new Error("当前客户端不支持恢复文件夹")
            await adapter.moveDirectory(entry.trashedPath, entry.originalPath)
          } else {
            if (!adapter.moveTextFile) throw new Error("当前客户端不支持恢复文件")
            await adapter.moveTextFile(entry.trashedPath, entry.originalPath)
          }
          const restoredNotes = await Promise.all(entry.notes.map(async (note) => {
            if (!note.remotePath) return { ...note, updatedAt: "刚刚恢复" }
            const document = await adapter.readTextFile(note.remotePath)
            revisionByPathRef.current.set(note.remotePath, document.revision)
            return { ...note, revision: document.revision, updatedAt: "刚刚恢复" }
          }))
          setNotes((current) => [...restoredNotes, ...current])
          setSaveStates((current) => ({
            ...current,
            ...Object.fromEntries(entry.notes.map((note) => [note.id, { status: "saved" as const }])),
          }))
          if (adapter.listDirectories) {
            const directories = await adapter.listDirectories()
            setVaultDirectories(directories.map(deriveDirectoryPath))
          }
        } else {
          const restored = entry.notes.map((snapshot) => {
            const path = snapshot.remotePath ?? entry.originalPath
            const existing = workingNotes.find((note) => note.id === snapshot.id)
            if ((existing && existing.pendingOperation !== "delete") || workingNotes.some((note) =>
              note !== existing && note.remotePath && normalizeVaultPathIdentity(note.remotePath) === normalizeVaultPathIdentity(path),
            )) throw new Error(`目标目录已存在同名笔记：${path}`)
            return restoreWebDavNote(snapshot, existing, path)
          })
          for (const note of restored) {
            const index = workingNotes.findIndex((candidate) => candidate.id === note.id)
            if (index < 0) workingNotes.unshift(note)
            else workingNotes[index] = note
          }
          setNotes([...workingNotes])
          setSaveStates((current) => ({
            ...current,
            ...Object.fromEntries(restored.map((note) => [note.id, getNoteSaveState(note)])),
          }))
        }
        restoredNoteCount += entry.notes.length
        restoredEntryIds.add(entry.id)
      } catch (error) {
        setVaultError(error instanceof Error ? error.message : "恢复回收站项目失败")
      }
    }

    if (restoredEntryIds.size > 0) {
      setTrashEntries((current) => current.filter((entry) => !restoredEntryIds.has(entry.id)))
      setVaultNoteCount((count) => count + restoredNoteCount)
    }
    setIsManagingNote(false)
  }

  const purgeTrashEntries = async (entryIds: ReadonlySet<string>) => {
    const entries = trashEntries.filter((entry) => entryIds.has(entry.id))
    if (activeCacheMeta?.sourceKind === "webdav") {
      try {
        // 手动永久删除和到期清理共用此入口，仍在使用的附件必须保留。
        await purgeTrashAttachments(activeCacheMeta.id, { notes: notesRef.current, trash: trashEntries }, entryIds)
        if (activeCacheIdRef.current !== activeCacheMeta.id) return
      } catch (error) {
        setVaultError(error instanceof Error ? error.message : "清理回收站附件失败")
        return
      }
    }
    const purgedIds = new Set<string>()
    for (const entry of entries) {
      try {
        if (entry.source === "local") {
          const adapter = vaultSession
          if (!adapter || (adapter.kind !== "browser" && adapter.kind !== "tauri") || !entry.trashedPath) continue
          if (entry.kind === "folder") {
            if (!adapter.deleteDirectory) continue
            await adapter.deleteDirectory(entry.trashedPath)
          } else {
            if (!adapter.deleteTextFile) continue
            await adapter.deleteTextFile(entry.trashedPath)
          }
        }
        purgedIds.add(entry.id)
      } catch (error) {
        setVaultError(error instanceof Error ? error.message : "清理回收站失败")
      }
    }
    if (purgedIds.size > 0) setTrashEntries((current) => current.filter((entry) => !purgedIds.has(entry.id)))
  }

  const restoreDeletedNote = (noteId: string) => {
    const entry = trashEntries.find((candidate) => candidate.notes.some((note) => note.id === noteId))
    if (!entry) return
    if (entry.notes.length === 1) {
      void restoreTrashEntries(new Set([entry.id]))
      return
    }
    const note = notes.find((candidate) => candidate.id === noteId && candidate.pendingOperation === "delete")
    const snapshot = entry.notes.find((candidate) => candidate.id === noteId)
    if (!note || !snapshot) return
    const restored = restoreWebDavNote(snapshot, note)
    setNotes((current) => current.map((candidate) => candidate.id === noteId ? restored : candidate))
    setTrashEntries((current) => current.map((candidate) => candidate.id === entry.id
      ? { ...candidate, notes: candidate.notes.filter((item) => item.id !== noteId) }
      : candidate))
    setSaveStates((current) => ({
      ...current,
      [noteId]: getNoteSaveState(restored),
    }))
    setVaultNoteCount((count) => count + 1)
  }

  const changeTrashRetention = (retention: TrashRetentionDays) => {
    saveTrashRetention(retention)
    setTrashRetention(retention)
  }

  useEffect(() => {
    const expiredIds = new Set(trashEntries
      .filter((entry) => isTrashEntryExpired(entry, trashRetention))
      .map((entry) => entry.id))
    if (expiredIds.size > 0) void purgeTrashEntries(expiredIds)
    // 保留期限变化或重新连接本地 Vault 时再次尝试，未连接的本地回收项不会只删元数据而遗留孤儿文件。
  }, [trashEntries, trashRetention, vaultSession])

  const findWikiNote = useCallback((target: string, sourceNotes: Note[] = notes) => {
    const { noteTarget } = splitWikiTarget(target)
    const normalizedTarget = normalizeNoteTarget(noteTarget)
    // 空笔记目标表示同文档锚点；标准 Markdown 与旧双链都回退到当前打开的笔记。
    if (!normalizedTarget) return activeNote ?? null
    const markdownHref = parseMarkdownNoteHref(noteTarget)
    const resolvedPath = markdownHref && activeNote?.remotePath
      ? resolveVaultAssetPath(activeNote.remotePath, markdownHref)
      : null
    if (resolvedPath) {
      const normalizedPath = resolvedPath.replace(/^\/+/, "").toLocaleLowerCase()
      const exactNote = sourceNotes.find((note) => note.remotePath?.replace(/^\/+/, "").toLocaleLowerCase() === normalizedPath)
      if (exactNote) return exactNote
    }
    return sourceNotes.find((note) =>
      normalizeNoteTarget(note.title) === normalizedTarget
      || (note.remotePath && normalizeNoteTarget(note.remotePath) === normalizedTarget),
    )
  }, [activeNote, notes])

  const resolveWikiNote = useCallback((target: string) => {
    const linkedNote = findWikiNote(target)
    if (!linkedNote) return { status: "missing" as const }
    return linkedNote.contentLoaded
      ? { note: { content: linkedNote.content, title: linkedNote.title }, status: "ready" as const }
      : { status: "loading" as const }
  }, [findWikiNote])

  const loadWikiNote = useCallback((target: string) => {
    const linkedNote = findWikiNote(target, notesRef.current)
    if (linkedNote) void loadNoteDocument(linkedNote)
  }, [findWikiNote, loadNoteDocument])

  const openWikiLink = (target: string) => {
    const { anchor, noteTarget } = splitWikiTarget(target)
    const normalizedTarget = normalizeNoteTarget(noteTarget)
    // 标准 Markdown 优先按相对文件路径精确匹配；旧双链再按标题兼容匹配。
    const markdownHref = parseMarkdownNoteHref(noteTarget)
    const resolvedPath = markdownHref && activeNote?.remotePath
      ? resolveVaultAssetPath(activeNote.remotePath, markdownHref)
      : null
    const normalizedPath = resolvedPath?.replace(/^\/+/, "").toLocaleLowerCase()
    const linkedNote = normalizedPath
      ? notes.find((note) => note.remotePath?.replace(/^\/+/, "").toLocaleLowerCase() === normalizedPath)
      : normalizedTarget ? notes.find((note) =>
          normalizeNoteTarget(note.title) === normalizedTarget
          || (note.remotePath && normalizeNoteTarget(note.remotePath) === normalizedTarget),
        )
      : activeNote

    if (linkedNote) {
      setVaultError(null)
      pendingWikiAnchorRef.current = anchor
      openNote(linkedNote)
      return
    }

    setVaultError(`找不到链接笔记：${target}`)
  }

  const openActiveSourceFile = async () => {
    if (!activeNote?.remotePath) return
    try {
      if (vaultSession?.openSourceFile) {
        await vaultSession.openSourceFile(activeNote.remotePath)
        return
      }
      // Web 与 WebDAV 不能调用本机默认应用，显式下载原始文本是可恢复且不修改云端的降级路径。
      const url = URL.createObjectURL(new Blob([activeNote.content], { type: "text/markdown;charset=utf-8" }))
      const anchor = document.createElement("a")
      anchor.download = activeNote.remotePath.split("/").pop() ?? `${activeNote.title}.excalidraw.md`
      anchor.href = url
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "无法打开原始文件")
    }
  }

  const exportActiveNote = async () => {
    if (!activeNote?.contentLoaded) {
      setVaultError("正文尚未加载，暂时不能导出")
      return
    }
    if (!activeNote.remotePath || !activeCacheMeta) {
      setVaultError("当前笔记没有可导出的 Vault 路径")
      return
    }
    const note = activeNote
    const remotePath = activeNote.remotePath
    const cacheId = activeCacheMeta.id
    const notePath = toBackupDisplayPath(remotePath)
    setIsManagingNote(true)
    try {
      setVaultError(null)
      const result = await createNoteExportBundle({
        content: note.content,
        notePath,
        readAsset: (displayPath) => resolveNoteAsset(note.id, buildAttachmentHref(notePath, displayPath)),
      })
      if (activeCacheIdRef.current !== cacheId) throw new Error("笔记库已切换，导出已取消，请重新操作")
      const exported = await exportNoteBundle(result.archive, remotePath.split("/").pop() ?? note.title)
      if (exported && result.missingAttachments.length) {
        setVaultError(`导出包已生成，但有 ${result.missingAttachments.length} 个附件未包含；详情见包内“${result.reportPath}”`)
      }
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "导出笔记与附件包失败")
    } finally {
      setIsManagingNote(false)
    }
  }

  const toBackupDisplayPath = (storagePath: string) => {
    if (vaultSession?.getDisplayPath) return vaultSession.getDisplayPath(storagePath).replace(/^\/+/, "")
    if (activeCacheMeta?.sourceKind === "webdav") {
      const root = loadWebDavConfig().remotePath.replace(/^\/+|\/+$/g, "")
      const normalized = storagePath.replace(/^\/+/, "")
      return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized
    }
    return storagePath.replace(/^\/+/, "")
  }

  const exportVaultBackup = async (allowMissingAttachments = false): Promise<{ ok: boolean; cancelled?: boolean; issues: BackupIssue[] }> => {
    if (!activeCacheMeta) {
      setVaultError("请先打开一个笔记库")
      return { ok: false, issues: [{ kind: "note", path: "笔记库", reason: "请先打开一个笔记库" }] }
    }
    setIsManagingNote(true)
    setVaultError(null)
    try {
      const cachedDocuments = await listCachedNoteDocuments(activeCacheMeta.id)
      const cachedById = new Map(cachedDocuments.map((document) => [document.noteId, document.content]))
      const backupReadTextFile = vaultSession?.readTextFile?.bind(vaultSession)
      const backupReadBinaryFile = vaultSession?.readBinaryFile?.bind(vaultSession)
      const inventory = await collectBackupInventory({
        notes: notesRef.current.filter((note) => note.pendingOperation !== "delete").map((note) => ({
          content: note.contentLoaded ? note.content : cachedById.get(note.id),
          id: note.id,
          path: note.remotePath ? toBackupDisplayPath(note.remotePath) : note.title,
          requiresLocalContent: note.syncStatus === "modified" || note.syncStatus === "conflict" || note.pendingOperation === "create" || note.writeContentAfterMove,
          storagePath: note.remotePath ?? "",
        })),
        cachedAttachments: (await listWorkingCopyAttachments(activeCacheMeta.id, { notes: notesRef.current, trash: trashEntries })).map((entry) => ({
          data: new Uint8Array(entry.data),
          mimeType: entry.mimeType,
          path: toBackupDisplayPath(entry.path),
          storagePath: entry.path,
        })),
        // 同步中的移动目录仍需从实际物理路径读取；备份中的路径则使用用户当前看到的逻辑路径。
        loadNote: backupReadTextFile ? async (note) => {
          const physicalPath = resolveWebDavPhysicalPath(note.storagePath, pendingDirectoryMovesRef.current, vaultSession)
          return (await backupReadTextFile(physicalPath)).content
        } : undefined,
        loadAttachment: backupReadBinaryFile ? async (path) => {
          const physicalPath = resolveWebDavPhysicalPath(path, pendingDirectoryMovesRef.current, vaultSession)
          return backupReadBinaryFile(physicalPath)
        } : undefined,
        toBackupPath: toBackupDisplayPath,
        toStoragePath: (displayPath) => vaultSession?.getStoragePath?.(displayPath)
          ?? (activeCacheMeta.sourceKind === "webdav"
            ? `${loadWebDavConfig().remotePath.replace(/\/+$/g, "")}/${displayPath.replace(/^\/+/, "")}`
            : displayPath),
      })
      const missingAttachments = inventory.issues.filter((issue) => issue.kind === "attachment")
      // 正文缺失时不能生成救援备份；附件缺失只能在用户显式选择后写入清单。
      if (inventory.issues.length > 0 && (!allowMissingAttachments || missingAttachments.length !== inventory.issues.length)) {
        setVaultError(`备份未生成：${inventory.issues.length} 项内容不可读取`)
        return { ok: false, issues: inventory.issues }
      }
      const data = createVaultBackup({
        attachments: inventory.attachments,
        label: activeCacheMeta.label,
        missingAttachments: missingAttachments.map((issue) => issue.path),
        notes: inventory.notes,
      })
      const filename = missingAttachments.length > 0
        ? backupFilename(activeCacheMeta.label).replace(/\.swell\.zip$/, ".incomplete.swell.zip")
        : backupFilename(activeCacheMeta.label)
      if (!await exportZipArchive(data, filename)) return { ok: false, cancelled: true, issues: inventory.issues }
      return { ok: true, issues: inventory.issues }
    } catch (error) {
      const message = error instanceof Error ? error.message : "整库备份失败"
      setVaultError(message)
      return { ok: false, issues: [{ kind: "note", path: "备份", reason: message }] }
    } finally {
      setIsManagingNote(false)
    }
  }

  const getBackupRestoreDestination = () => {
    const adapter = vaultSession
    const canRestoreOfflineWebDav = !adapter && activeCacheMeta?.sourceKind === "webdav" && webDavConfigured
    if ((!adapter && !canRestoreOfflineWebDav)
      || (adapter && adapter.kind !== "webdav" && (!adapter.createTextFile || !adapter.createBinaryFile || adapter.readOnly))) {
      throw new Error("请先打开一个可写的笔记库再恢复备份")
    }
    if (!activeCacheMeta) throw new Error("当前笔记库不可用")
    const isWebDav = adapter?.kind === "webdav" || canRestoreOfflineWebDav
    const config = isWebDav ? loadWebDavConfig() : null
    const resolveStoragePath = (displayPath: string) => adapter?.getStoragePath?.(displayPath)
      ?? (isWebDav
        ? `${config!.remotePath.replace(/\/+$/g, "")}/${displayPath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/")
        : displayPath)
    return { adapter, cacheId: activeCacheMeta.id, isWebDav, resolveStoragePath, sourceKind: isWebDav ? "webdav" as const : "local" as const }
  }

  const inspectVaultBackup = async (file: File): Promise<VaultRestorePreview> => {
    const destination = getBackupRestoreDestination()
    const backup = parseVaultBackup(new Uint8Array(await file.arrayBuffer()))
    if (activeCacheIdRef.current !== destination.cacheId) throw new Error("笔记库已切换，请重新选择备份文件")
    return inspectVaultRestore({
      backup,
      cacheId: destination.cacheId,
      existingPaths: notesRef.current.flatMap((note) => note.remotePath ? [note.remotePath] : []),
      fileName: file.name,
      resolveStoragePath: destination.resolveStoragePath,
      sourceKind: destination.sourceKind,
    })
  }

  const restoreVaultBackup = async (preview: VaultRestorePreview): Promise<VaultRestoreResult> => {
    setIsManagingNote(true)
    setVaultError(null)
    const imported: Note[] = []
    const errors: string[] = []
    let restoredAttachmentCount = 0
    let restoredNoteCount = 0
    try {
      const { adapter, cacheId, isWebDav, resolveStoragePath, sourceKind } = getBackupRestoreDestination()
      // 预览期间可能切换笔记库；执行前必须再次核对目标，不能把已解析的 ZIP 写入另一库。
      if (preview.cacheId !== cacheId || preview.sourceKind !== sourceKind) throw new Error("笔记库已切换，请重新选择备份文件")
      const backup = preview.backup
      const reserved = new Set(notesRef.current
        .map((note) => note.remotePath?.replace(/\\/g, "/").toLocaleLowerCase())
        .filter((path): path is string => Boolean(path)))
      const directoryPaths = [...new Set([...backup.notes, ...backup.attachments]
        .flatMap((entry) => {
          const segments = entry.path.split("/").slice(0, -1)
          return segments.map((_, index) => segments.slice(0, index + 1).join("/"))
        }))].sort((left, right) => left.split("/").length - right.split("/").length)
      if (isWebDav) {
        setPendingWebDavDirectories((current) => [...new Set([
          ...current,
          ...directoryPaths.map((path) => deriveDirectoryPath(path)),
        ])])
      } else if (adapter?.createDirectory) {
        const knownDirectories = new Set(vaultDirectories.map(toStorageDirectoryPath))
        for (const directory of directoryPaths) {
          if (knownDirectories.has(directory)) continue
          try {
            await adapter.createDirectory(directory)
            knownDirectories.add(directory)
          } catch {
            // 目录可能已存在但未进入当前索引；真正写文件时仍会再次验证，避免把恢复整体中止。
          }
        }
      }

      for (const entry of backup.notes) {
        const storagePath = resolveStoragePath(entry.path)
        if (reserved.has(storagePath.toLocaleLowerCase())) {
          errors.push(`${entry.path}：已存在，已跳过`)
          continue
        }
        try {
          const indexed = indexNoteContent(entry.content)
          const format = entry.path.toLocaleLowerCase().endsWith(".canvas") ? "canvas" as const : "markdown" as const
          if (isWebDav) {
            imported.push({
              ...indexed,
              content: entry.content,
              contentCached: true,
              contentLoaded: true,
              draft: false,
              folder: deriveRemoteFolder(entry.path),
              format,
              id: `webdav:${storagePath}`,
              modifiedAt: Date.now(),
              pendingOperation: "create",
              preview: buildNotePreview(entry.content, format),
              readOnly: format === "canvas",
              remotePath: storagePath,
              source: "webdav",
              starred: false,
              syncStatus: "modified",
              title: entry.path.split("/").pop()?.replace(/\.(?:canvas|md)$/i, "") ?? "未命名笔记",
              updatedAt: "从备份恢复 · 待同步",
            })
          } else {
            const result = await adapter!.createTextFile!(storagePath, entry.content)
            revisionByPathRef.current.set(result.path, result.revision)
            imported.push({
              ...indexed,
              content: entry.content,
              contentCached: true,
              contentLoaded: true,
              draft: false,
              folder: deriveRemoteFolder(result.path),
              format,
              id: `${adapter!.kind}:${result.path}`,
              modifiedAt: Date.now(),
              preview: buildNotePreview(entry.content, format),
              readOnly: format === "canvas",
              remotePath: result.path,
              revision: result.revision,
              source: "local",
              starred: false,
              title: entry.path.split("/").pop()?.replace(/\.(?:canvas|md)$/i, "") ?? "未命名笔记",
              updatedAt: "从备份恢复",
            })
            restoredNoteCount += 1
          }
          reserved.add(storagePath.toLocaleLowerCase())
        } catch (error) {
          // Tauri IPC 拒绝可能直接返回字符串；保留原因才能定位本地目录权限等恢复故障。
          errors.push(`${entry.path}：${error instanceof Error ? error.message : typeof error === "string" ? error : "恢复失败"}`)
        }
      }

      for (const entry of backup.attachments) {
        const storagePath = resolveStoragePath(entry.path)
        try {
          if (isWebDav) {
            if (!activeCacheMeta) throw new Error("缺少离线工作副本")
            await queueVaultAttachment({
              cacheId: activeCacheMeta.id,
              data: entry.data.slice().buffer,
              mimeType: entry.mimeType,
              noteId: imported[0]?.id ?? `backup:${preview.fileName}`,
              path: storagePath,
            })
          } else {
            await adapter!.createBinaryFile!(storagePath, entry.data, entry.mimeType)
          }
          restoredAttachmentCount += 1
        } catch (error) {
          errors.push(`${entry.path}：${error instanceof Error ? error.message : typeof error === "string" ? error : "附件恢复失败"}`)
        }
      }

      if (imported.length > 0) {
        setNotes((current) => [...imported, ...current])
        if (isWebDav) restoredNoteCount = imported.length
        setSaveStates((current) => ({
          ...current,
          ...Object.fromEntries(imported.map((note) => [note.id, { status: note.source === "webdav" ? "pending" as const : "saved" as const }])),
        }))
        setVaultNoteCount((count) => count + imported.length)
        setVaultDirectories((current) => [...new Set([
          ...current,
          ...directoryPaths.map(deriveDirectoryPath),
        ])])
      }
      if (isWebDav && activeCacheMeta) {
        setPendingAttachmentCount((await listPendingVaultAttachments(activeCacheMeta.id)).length)
      }
      setVaultError(`已恢复 ${restoredNoteCount} 篇笔记、${restoredAttachmentCount} 个附件${errors.length ? `；${errors.length} 项跳过或失败` : ""}`)
      return { interrupted: false, issues: errors, restoredAttachments: restoredAttachmentCount, restoredNotes: restoredNoteCount }
    } catch (error) {
      const message = error instanceof Error ? error.message : "恢复整库备份失败"
      setVaultError(`恢复中断：${message}；已写入 ${restoredNoteCount} 篇笔记、${restoredAttachmentCount} 个附件`)
      return { interrupted: true, issues: [...errors, message], restoredAttachments: restoredAttachmentCount, restoredNotes: restoredNoteCount }
    } finally {
      setIsManagingNote(false)
    }
  }

  useEffect(() => {
    const anchor = pendingWikiAnchorRef.current
    if (!anchor || !activeNote?.contentLoaded) return
    const id = obsidianAnchorId(anchor)
    let attempts = 0
    let frame = 0
    let cancelled = false
    // 预览模块按需加载，短暂逐帧等待目标出现，避免路由完成但标题 DOM 尚未挂载导致定位失效。
    const scrollWhenReady = () => {
      if (cancelled) return
      const element = Array.from(document.querySelectorAll<HTMLElement>(`[id="${CSS.escape(id)}"]`))
        // 保活页即使 visibility:hidden 仍有布局矩形；锚点只能在当前非 inert 路由层命中。
        .find((candidate) => !candidate.closest("[inert]") && candidate.getClientRects().length > 0)
      if (element) {
        element.scrollIntoView({ behavior: "smooth", block: "start" })
        pendingWikiAnchorRef.current = ""
        return
      }
      attempts += 1
      if (attempts < 20) frame = window.requestAnimationFrame(scrollWhenReady)
      else pendingWikiAnchorRef.current = ""
    }
    frame = window.requestAnimationFrame(scrollWhenReady)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [activeNote?.contentLoaded, activeNote?.id])

  const navigateMobileBack = async (fallback: string, canGoBack: boolean) => {
    const originLocationKey = location.key
    if (noteRouteMatch && activeNote && isDiscardableEmptyDraft(activeNote)) {
      const discarded = await discardEmptyDraft(activeNote)
      if (!discarded) return false
      // 文件删除可能跨过系统 back/forward 或菜单跳转；只清数据，不让旧回调从新页面再退一次。
      if (locationRef.current.key !== originLocationKey) return false
    }
    if (canGoBack) navigate(-1)
    else {
      // 日历不在移动笔记页栈中；首次打开或刷新后优先恢复明确的日历来源。
      const returnRoute = getNoteReturnRoute(location.state, libraryView, effectiveFolder)
      navigate(noteRouteMatch && returnRoute.startsWith("/calendar") ? returnRoute : fallback, { replace: true })
    }
    return true
  }

  if (!cacheReady) return <AppInitializationState />

  if (cacheInitializationError) {
    return (
      <AppInitializationState
        error={cacheInitializationError}
        onContinue={() => setCacheInitializationError(null)}
        onRetry={() => {
          // 重试期间重新进入初始化态，避免把“无缓存”误显示成一个已经加载完成的空笔记库。
          setCacheReady(false)
          setCacheLoadAttempt((attempt) => attempt + 1)
        }}
      />
    )
  }

  return (
    <>
      <Routes>
      <Route element={<Navigate replace to="/notes" />} path="/" />
      <Route
        path="/notes/*"
        element={(
          <Workspace
            activeCacheId={activeCacheMeta?.id ?? null}
            activeNote={activeNote}
            activeNoteId={activeNoteId}
            activeNoteLoadError={activeNote ? noteLoadErrors[activeNote.id] ?? null : null}
            activeNoteLoading={activeNote ? loadingNoteIds.has(activeNote.id) : false}
            availableTags={availableTags}
            backlinks={backlinks}
            cloudConnected={vaultSession?.kind === "webdav"}
            connectionLabel={connectionLabel}
            connected={connected}
            canCreateNote={Boolean(
              (vaultSession && (vaultSession.kind === "webdav" || (vaultSession.createTextFile && !vaultSession.readOnly)))
              || (!vaultSession && activeCacheMeta?.sourceKind === "webdav" && webDavConfigured),
            )}
            canCreateFolder={Boolean(
              (vaultSession?.createDirectory
                && (vaultSession.kind === "browser" || vaultSession.kind === "tauri"))
              || vaultSession?.kind === "webdav"
              || activeCacheMeta?.sourceKind === "webdav",
            )}
            canInsertAttachment={canWriteVaultAttachments(vaultSession)
              || (activeNote?.source === "webdav" && activeCacheMeta?.sourceKind === "webdav")}
            folders={orderedFolders}
            allNotes={availableNotes}
            folderManagementMode={vaultSession?.kind === "browser" || vaultSession?.kind === "tauri"
              ? "local"
              : activeCacheMeta?.sourceKind === "webdav" ? "webdav" : null}
            folderOrderKey={folderOrderKey}
            isOpeningVault={isOpeningVault}
            isCreatingNote={isCreatingNote}
            isManagingNote={isManagingNote}
            isNoteDetailRoute={Boolean(noteRouteMatch?.params.noteId)}
            missingNoteRoute={missingNoteRoute}
            missingNoteSuggestions={missingNoteSuggestions}
            includeNestedFolderNotes={includeNestedFolderNotes}
            isRefreshingVault={isRefreshingVault}
            syncEditableCacheId={syncEditableCacheId}
            libraryView={libraryView}
            loadingNoteIds={loadingNoteIds}
            localVaultSupported={canSelectLocalVault()}
            mobileCanGoBack={false}
            mobileRouteResetKey={activeCacheMeta?.id ?? "no-vault"}
            mobileScreen={mobileScreen}
            mobileConnectionLabel={mobileConnectionLabel}
            mobileListStateKey={normalizedQuery}
            nativeSearchPaths={nativeSearchPaths}
            nativeSearchQuery={nativeSearchResult?.query ?? ""}
            noteViewMode={noteViewMode}
            markdownSourceMode={markdownSourceMode}
            noteSort={noteSort}
            noteLoadErrors={noteLoadErrors}
            notes={visibleNotes}
            onCreateNote={() => void createNote()}
            onCreateNoteInFolder={(folderPath) => void createNote(folderPath)}
            onCreateFolder={(name, parentFolder) => void createLocalFolder(name, parentFolder)}
            onCancelSync={cancelSync}
            onDismissSyncFailure={() => {
              setSyncFailure(null)
              setVaultError(null)
            }}
            onOrganizeNotes={organizeSelectedNotes}
            onDeleteNote={() => void deleteActiveNote()}
            onDeleteNoteById={(noteId) => void deleteNote(noteId, false)}
            onDeleteFolder={deleteFolder}
            onFolderOrderChange={updateFolderOrder}
            onFormat={formatActiveNote}
            onFormatNote={formatNoteById}
            attachmentQueue={attachmentQueue}
            onIncludeNestedFolderNotesChange={(include) => {
              // 聚合偏好绑定到当前路径，切换目录时无需等待 effect 即可恢复“仅当前层”，避免旧内容闪现。
              setNestedFolderNotesPath(include ? effectiveFolder : null)
            }}
            onImportNotes={(files) => void importMarkdownFiles(files)}
            onBrowseAllNotes={() => selectLibraryView("all")}
            onMobileBack={navigateMobileBack}
            onMobileScreenChange={(screen) => { void navigateMobileBack(screen === "library" ? "/notes" : getNoteReturnRoute(location.state, libraryView, effectiveFolder), false) }}
            onNavigate={(path) => navigate(path, hasMobileNavigationOverlay(location.state)
              ? { replace: true, state: { mobileOverlayTarget: true } }
              : undefined)}
            onMoveNote={(folderPath) => void moveActiveNote(folderPath)}
            onMoveNoteById={(noteId, folderPath) => void moveNote(noteId, folderPath, undefined, false)}
            onNoteViewModeChange={changeNoteViewMode}
            onMarkdownSourceModeChange={changeMarkdownSourceMode}
            onRenameFolder={renameFolder}
            onRenameTag={renameTagAcrossVault}
            onRenameNote={(title) => void moveActiveNote(activeNote?.folder === "根目录" ? null : activeNote?.folder ?? null, title)}
            onRenameNoteById={(noteId, title) => {
              const note = notes.find((candidate) => candidate.id === noteId)
              void moveNote(noteId, note?.folder === "根目录" ? null : note?.folder ?? null, title, false)
            }}
            onRenameNoteFromEditor={(noteId, title) => {
              const note = notesRef.current.find((candidate) => candidate.id === noteId)
              void moveNote(noteId, note?.folder === "根目录" ? null : note?.folder ?? null, title, true)
            }}
            onOpenLocalVault={() => void openLocalVault()}
            onOpenMobileLibrary={() => navigate("/notes")}
            onExportNote={() => void exportActiveNote()}
            onOpenSourceFile={() => void openActiveSourceFile()}
            onOpenWikiLink={openWikiLink}
            onOpenSettings={() => navigate(webDavConfigured ? "/settings/sync" : "/settings/webdav")}
            onQueryChange={setQuery}
            onNoteSortChange={setNoteSort}
            onReloadNote={() => void reloadActiveNote()}
            onRevealSearchResult={revealSearchResult}
            onRetryNoteLoad={() => {
              if (activeNote) void loadNoteDocument(activeNote)
            }}
            onRefreshVault={() => void refreshVault()}
            onRetrySync={() => void refreshVault()}
            onResolveConflict={(strategy) => void resolveActiveConflict(strategy)}
            onResolveAsset={resolveActiveAsset}
            onResolveAssetForNote={resolveNoteAsset}
            onLoadWikiNote={loadWikiNote}
            onResolveWikiNote={resolveWikiNote}
            onRestoreNoteVersion={restoreActiveNoteVersion}
            onRestoreNoteVersionAsCopy={restoreActiveNoteVersionAsCopy}
            onToggleNoteStar={toggleNoteStar}
            onToggleNotePin={toggleNotePin}
            onSelectFolder={(folder) => {
              setQuery("")
              setLibraryView("all")
              setSelectedFolder(folder)
              navigate(folder ? getNotesListRoute("all", folder) : getNotesListRoute("all", null), {
                replace: hasMobileNavigationOverlay(location.state),
                state: hasMobileNavigationOverlay(location.state) ? { mobileOverlayTarget: true } : undefined,
              })
            }}
            onSelectLibraryView={selectLibraryView}
            onSelectNote={openNote}
            onSelectTag={setSelectedTag}
            onSelectVaultCache={(cacheId) => void selectVaultCache(cacheId)}
            onUpdateNote={updateActiveNote}
            onUpdateNoteById={updateNoteById}
            hasNoFolderSelection={hasNoFolderSelection}
            query={query}
            selectedFolder={effectiveFolder}
            selectedTag={selectedTag}
            saveState={activeSaveState}
            saveStates={saveStates}
            syncLabel={syncLabel}
            syncFailure={syncFailure}
            syncProgress={syncProgress}
            starredNoteCount={starredNoteCount}
            totalNoteCount={availableNotes.length}
            vaultError={vaultError}
            vaultCaches={vaultCaches}
          />
        )}
      />
      <Route path="/calendar" element={<Suspense fallback={<div role="status">正在加载日历…</div>}><CalendarPage
        key={activeCacheMeta?.id ?? "no-vault"}
        notes={availableNotes} connected={connected} saveStates={saveStates}
        canCreate={Boolean((vaultSession && (vaultSession.kind === "webdav" || (vaultSession.createTextFile && !vaultSession.readOnly))) || (!vaultSession && activeCacheMeta?.sourceKind === "webdav" && webDavConfigured))}
        busy={isCreatingNote || isRefreshingVault || isManagingNote}
        error={vaultError} indexProgress={indexProgress}
        onNavigate={navigate} onOpenNote={openNote} onSave={saveCalendarEvent}
        onRemove={note => saveCalendarEvent(null, note)}
      /></Suspense>} />
      <Route
        path="/todos"
        element={(
          <TodoPage
            connected={connected}
            indexProgress={indexProgress}
            notes={availableNotes}
            onCreateTask={createTask}
            quickTaskTargetTitle={quickTaskTarget?.title ?? null}
            onNavigate={navigate}
            onOpenNote={(note) => {
              openNote(note)
            }}
            onOpenSync={() => navigate("/settings/sync")}
            onToggleTask={toggleTask}
          />
        )}
      />
      <Route
        path="/settings"
        element={<SettingsLayout connected={connected} onNavigate={navigate} onOpenSync={() => navigate("/settings/sync")} />}
      >
        <Route index element={<SettingsOverview onNavigate={navigate} />} />
        <Route
          path="appearance"
          element={<AppearanceSettingsPage colorMode={colorMode} onColorModeChange={changeColorMode} editorDisplay={editorDisplay} onEditorDisplayChange={changeEditorDisplay} />}
        />
        <Route
          path="sync"
          element={(
            <SyncSettingsPage
              autoSyncMode={autoSyncMode}
              connected={vaultSession?.kind === "webdav"}
              failedAttachmentCount={failedAttachmentCount}
              indexProgress={indexProgress}
              isOnline={isOnline}
              isSyncing={isRefreshingVault}
              lastSyncedAt={activeCacheMeta?.lastSyncedAt}
              notes={notes}
              pendingAttachmentCount={pendingAttachmentCount}
              onAutoSyncModeChange={changeAutoSyncMode}
              onCancelSync={cancelSync}
              onClearSyncLog={clearLocalSyncLogs}
              onOpenNote={openNote}
              onOpenWebDav={() => {
                if (webDavConfigured && activeCacheMeta?.sourceKind === "webdav") void refreshVault()
                else navigate("/settings/webdav")
              }}
              onRetry={(noteId) => void refreshVault(new Set([noteId]))}
              onRetryFailed={() => void retryFailedSync()}
              onRestoreDeletedNote={restoreDeletedNote}
              onSync={() => void refreshVault()}
              sourceLabel={activeCacheMeta?.label ?? "坚果云"}
              syncProgress={syncProgress}
              syncLogs={syncLogs}
            />
          )}
        />
        <Route
          path="webdav"
          element={(
            <WebDavSettingsForm
              onConnect={connectWebDav}
              onConnected={() => navigate("/notes")}
              onSaved={() => setWebDavConfigured(true)}
            />
          )}
        />
        <Route
          path="cache"
          element={(
            <CacheSettingsPage
              activeCacheId={activeCacheMeta?.id ?? null}
              cachePrivacyMode={cachePrivacyMode}
              caches={vaultCaches}
              onClearActiveCache={() => void clearActiveVaultCache()}
              onDeleteCache={(cacheId) => void removeVaultCache(cacheId)}
              onSelectCache={(cacheId) => {
                void selectVaultCache(cacheId).then(() => navigate("/notes"))
              }}
              onPrivacyModeChange={(mode) => {
                saveCachePrivacyMode(mode)
                setCachePrivacyMode(mode)
                if (mode === "metadata" && activeCacheMeta) {
                  void deleteSyncedVaultAttachments(activeCacheMeta.id)
                }
              }}
            />
          )}
        />
        <Route
          path="storage"
          element={(
            <StorageMaintenancePage
              activeCacheId={activeCacheMeta?.id ?? null}
              notes={notes}
              onExportBackup={exportVaultBackup}
              onInspectBackup={inspectVaultBackup}
              onRebuildSearchIndex={rebuildSearchIndex}
              onRestoreBackup={restoreVaultBackup}
            />
          )}
        />
        <Route
          path="trash"
          element={(
            <TrashSettingsPage
              busy={isManagingNote}
              entries={trashEntries}
              onPurge={(entryIds) => void purgeTrashEntries(entryIds)}
              onRestore={(entryIds) => void restoreTrashEntries(entryIds)}
              onRetentionChange={changeTrashRetention}
              retention={trashRetention}
            />
          )}
        />
        <Route path="about" element={<AboutSettingsPage />} />
      </Route>
      <Route element={<Navigate replace to="/notes" />} path="*" />
      </Routes>
      {repairDialog}
      <QuickWebDavConnectDialog
        account={loadWebDavConfig().username}
        onConnect={async (password) => {
          const config = loadWebDavConfig()
          await connectWebDav(config, password)
          // 原生端默认写入系统凭据库，Web 端实现会安全地直接跳过。
          await saveWebDavPassword(config, password).catch(() => undefined)
        }}
        onOpenChange={setQuickConnectOpen}
        open={quickConnectOpen}
      />
      <RemoteConflictDialog
        sourcePath={remoteConflictChoice?.cacheId === activeCacheMeta?.id && remoteConflictChoice?.noteId === activeNoteId ? remoteConflictChoice.sourcePath : undefined}
        candidates={remoteConflictChoice?.candidates ?? []}
        onChoose={(file) => {
          if (remoteConflictChoice?.cacheId === activeCacheMeta?.id && remoteConflictChoice?.noteId === activeNoteId) void resolveActiveConflict("remote", file)
        }}
        onDismiss={() => setRemoteConflictChoice(null)}
        resolving={isResolvingConflict}
      />
      <FolderOrderConflictDialog
        conflict={folderOrderConflict}
        onDismiss={() => setFolderOrderConflictDismissed(folderOrderConflictId)}
        onResolve={(choice) => void resolveFolderOrderChoice(choice)}
        open={folderOrderConflictOpen}
        resolving={folderOrderResolving}
      />
    </>
  )
}

export default App
