import { isTauri } from "@tauri-apps/api/core"

import {
  VaultConflictError,
  type DirectoryCopyRevisions,
  type VaultAdapter,
  type VaultFileEntry,
} from "@/services/vault/vault-adapter"

// .swell 是 WebDAV 排序元数据的保留目录；本地库虽不读写它，也不让它进目录树或触发重扫。
const ignoredDirectoryNames = new Set([".git", ".obsidian", ".swell", ".swell-trash", "node_modules"])

type BrowserFileSystemFileHandle = {
  kind: "file"
  name: string
  createWritable(): Promise<{
    close(): Promise<void>
    write(data: BufferSource | string): Promise<void>
  }>
  getFile(): Promise<File>
}

type BrowserFileSystemDirectoryHandle = {
  kind: "directory"
  name: string
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<BrowserFileSystemDirectoryHandle>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<BrowserFileSystemFileHandle>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
  values(): AsyncIterableIterator<BrowserFileSystemFileHandle | BrowserFileSystemDirectoryHandle>
}

type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: () => Promise<BrowserFileSystemDirectoryHandle>
}

export function canSelectLocalVault() {
  return isTauri() || typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function"
}

export async function selectLocalVaultAdapter(): Promise<VaultAdapter | null> {
  return isTauri() ? selectTauriVault() : selectBrowserVault()
}

async function selectBrowserVault(): Promise<VaultAdapter | null> {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker
  if (!picker) {
    throw new Error("当前浏览器不支持目录读取，请使用 Chrome、Edge 或桌面客户端")
  }

  let root: BrowserFileSystemDirectoryHandle
  try {
    root = await picker()
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null
    throw error
  }

  return createBrowserVaultAdapter(root)
}

export function createBrowserVaultAdapter(root: BrowserFileSystemDirectoryHandle): VaultAdapter {
  const handles = new Map<string, BrowserFileSystemFileHandle>()
  return {
    cacheIdentity: `browser:${root.name}`,
    cacheLabel: `本地 · ${root.name}`,
    displayName: root.name,
    kind: "browser",
    readOnly: false,
    async createDirectory(path) {
      if (await browserDirectoryExists(root, path)) throw new Error(`文件夹已存在：${path}`)
      await getBrowserDirectoryHandle(root, path, true)
    },
    async createBinaryFile(path, data) {
      if (await browserFileExists(root, path)) throw new Error(`文件已存在：${path}`)
      const handle = await getBrowserFileHandle(root, path, true)
      await writeBrowserFile(handle, data)
      return { path, revision: browserRevision(await handle.getFile()) }
    },
    async createTextFile(path, content) {
      // 历史副本等新建操作不能覆盖外部程序刚创建、尚未进入句柄缓存的同名文件。
      if (await browserFileExists(root, path)) throw new Error(`文件已存在：${path}`)
      const handle = await getBrowserFileHandle(root, path, true)
      await writeBrowserFile(handle, content)
      handles.set(path, handle)
      return { path, revision: browserRevision(await handle.getFile()) }
    },
    async deleteTextFile(path) {
      const { directory, fileName } = await resolveBrowserFileParent(root, path)
      await directory.removeEntry(fileName)
      handles.delete(path)
    },
    async deleteDirectory(path) {
      const { directory, directoryName } = await resolveBrowserDirectoryParent(root, path)
      await directory.removeEntry(directoryName, { recursive: true })
      removeHandlePaths(handles, path)
    },
    async listDirectories() {
      const directories: string[] = []
      await collectBrowserDirectories(root, "", directories)
      return directories.sort((left, right) => left.localeCompare(right, "zh-CN"))
    },
    async listMarkdownFiles() {
      const files: VaultFileEntry[] = []
      handles.clear()
      await collectBrowserMarkdownFiles(root, "", files, handles)
      return files.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"))
    },
    async readTextFile(path) {
      const handle = handles.get(path)
      if (!handle) throw new Error(`找不到本地文件：${path}`)
      const file = await handle.getFile()
      return { content: await file.text(), revision: browserRevision(file) }
    },
    async readBinaryFile(path) {
      const file = await getBrowserFileHandle(root, path, false).then((handle) => handle.getFile())
      return { data: new Uint8Array(await file.arrayBuffer()), mimeType: file.type || undefined }
    },
    async moveTextFile(path, targetPath, expectedRevision) {
      if (handles.has(targetPath)) throw new Error(`目标文件已存在：${targetPath}`)
      const sourceHandle = handles.get(path) ?? await getBrowserFileHandle(root, path, false)
      const sourceFile = await sourceHandle.getFile()
      if (expectedRevision && browserRevision(sourceFile) !== expectedRevision) throw new Error("源文件已变更，未执行移动")
      // 缓存句柄不包含外部新建的目标，必须再次核对实际目录，防止覆盖同名文件。
      if (await browserFileExists(root, targetPath)) throw new Error(`目标文件已存在：${targetPath}`)
      const content = await sourceFile.text()
      const targetHandle = await getBrowserFileHandle(root, targetPath, true)
      await writeBrowserFile(targetHandle, content)
      try {
        const { directory, fileName } = await resolveBrowserFileParent(root, path)
        await directory.removeEntry(fileName)
      } catch (error) {
        const { directory, fileName } = await resolveBrowserFileParent(root, targetPath)
        await directory.removeEntry(fileName).catch(() => undefined)
        throw error
      }
      handles.delete(path)
      handles.set(targetPath, targetHandle)
      return { path: targetPath, revision: browserRevision(await targetHandle.getFile()) }
    },
    async moveDirectory(path, targetPath) {
      if (await browserDirectoryExists(root, targetPath)) throw new Error(`目标文件夹已存在：${targetPath}`)
      const source = await getBrowserDirectoryHandle(root, path, false)
      const target = await getBrowserDirectoryHandle(root, targetPath, true)
      // File System Access API 没有通用目录重命名，先完整复制，成功后再删除源目录，失败时保留原数据。
      const revisions: DirectoryCopyRevisions = new Map()
      try {
        await copyBrowserDirectory(source, target, targetPath, revisions)
      } catch (error) {
        const targetParent = await resolveBrowserDirectoryParent(root, targetPath)
        await targetParent.directory.removeEntry(targetParent.directoryName, { recursive: true }).catch(() => undefined)
        throw error
      }
      const { directory, directoryName } = await resolveBrowserDirectoryParent(root, path)
      await directory.removeEntry(directoryName, { recursive: true })
      // 复制后的目标文件拥有新句柄，重新扫描避免继续引用已经删除的源目录句柄。
      handles.clear()
      await collectBrowserMarkdownFiles(root, "", [], handles)
      return revisions
    },
    async writeTextFile(path, content, expectedRevision) {
      const handle = handles.get(path)
      if (!handle) throw new Error(`找不到本地文件：${path}`)
      const currentFile = await handle.getFile()
      if (expectedRevision && browserRevision(currentFile) !== expectedRevision) {
        const conflictPath = createConflictPath(path)
        const conflictHandle = await getBrowserFileHandle(root, conflictPath, true)
        await writeBrowserFile(conflictHandle, content)
        throw new VaultConflictError(conflictPath)
      }

      await writeBrowserFile(handle, content)
      return { revision: browserRevision(await handle.getFile()) }
    },
  }
}

async function collectBrowserMarkdownFiles(
  directory: BrowserFileSystemDirectoryHandle,
  parentPath: string,
  files: VaultFileEntry[],
  handles: Map<string, BrowserFileSystemFileHandle>,
) {
  for await (const entry of directory.values()) {
    const path = parentPath ? `${parentPath}/${entry.name}` : entry.name
    if (entry.kind === "directory") {
      if (!ignoredDirectoryNames.has(entry.name)) {
        await collectBrowserMarkdownFiles(entry, path, files, handles)
      }
      continue
    }
    if (!isVaultTextDocument(entry.name)) continue

    const file = await entry.getFile()
    handles.set(path, entry)
    files.push({
      name: entry.name,
      path,
      updatedAt: new Date(file.lastModified).toISOString(),
    })
  }
}

async function collectBrowserDirectories(
  directory: BrowserFileSystemDirectoryHandle,
  parentPath: string,
  directories: string[],
) {
  for await (const entry of directory.values()) {
    if (entry.kind !== "directory" || ignoredDirectoryNames.has(entry.name) || entry.name === "attachments") continue
    const path = parentPath ? `${parentPath}/${entry.name}` : entry.name
    directories.push(path)
    await collectBrowserDirectories(entry, path, directories)
  }
}

async function selectTauriVault(): Promise<VaultAdapter | null> {
  const [{ open }, { exists, mkdir, readDir, readFile, readTextFile, remove, rename, stat, watch, writeFile, writeTextFile }, { join }] = await Promise.all([
    import("@tauri-apps/plugin-dialog"),
    import("@tauri-apps/plugin-fs"),
    import("@tauri-apps/api/path"),
  ])
  // Vault 的笔记与附件可位于任意子目录；目录选择器必须一并授权递归文件访问。
  // iOS 必须原位访问用户选中的目录，默认 copy 会把文件复制进沙盒，导致编辑未写回原库。
  const rootPath = await open({ directory: true, multiple: false, recursive: true, fileAccessMode: "scoped" })
  if (!rootPath) return null
  const pathSegments = rootPath.split(/[\\/]/).filter(Boolean)

  return {
    cacheIdentity: `tauri:${rootPath}`,
    cacheLabel: `本地 · ${pathSegments[pathSegments.length - 1] ?? "笔记库"}`,
    displayName: pathSegments[pathSegments.length - 1] ?? "本地笔记库",
    kind: "tauri",
    readOnly: false,
    async watchChanges(onChange) {
      return watch(rootPath, (event) => {
        const relevant = event.paths.some((changedPath) => {
          const normalized = changedPath.replace(/\\/g, "/")
          if (["/.git/", "/.obsidian/", "/.swell/", "/.swell-trash/", "/node_modules/", "/attachments/"].some((segment) => normalized.includes(segment))) return false
          return isVaultTextDocument(normalized) || !normalized.split("/").pop()?.includes(".")
        })
        if (relevant) onChange()
      }, { delayMs: 700, recursive: true })
    },
    async createDirectory(path) {
      const absolutePath = await join(rootPath, path)
      if (await exists(absolutePath)) throw new Error(`文件夹已存在：${path}`)
      await mkdir(absolutePath, { recursive: true })
    },
    async createBinaryFile(path, data) {
      const absolutePath = await join(rootPath, path)
      const parentPath = path.split("/").slice(0, -1).join("/")
      // 附件目录首次使用时尚不存在，递归创建保证写入不会因缺目录失败。
      if (parentPath) await mkdir(await join(rootPath, parentPath), { recursive: true })
      if (await exists(absolutePath)) throw new Error(`文件已存在：${path}`)
      await writeFile(absolutePath, data)
      return { path, revision: tauriRevision(await stat(absolutePath)) }
    },
    async createTextFile(path, content) {
      const absolutePath = await join(rootPath, path)
      if (await exists(absolutePath)) throw new Error(`文件已存在：${path}`)
      await writeTextFile(absolutePath, content)
      return { path, revision: tauriRevision(await stat(absolutePath)) }
    },
    async deleteTextFile(path) {
      await remove(await join(rootPath, path))
    },
    async deleteDirectory(path) {
      await remove(await join(rootPath, path), { recursive: true })
    },
    async listDirectories() {
      const directories: string[] = []
      await collectTauriDirectories(rootPath, "", directories, readDir, join)
      return directories.sort((left, right) => left.localeCompare(right, "zh-CN"))
    },
    async listMarkdownFiles() {
      const files: VaultFileEntry[] = []
      await collectTauriMarkdownFiles(rootPath, "", files, readDir, join)
      return files.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"))
    },
    async readTextFile(path) {
      const absolutePath = await join(rootPath, path)
      const [content, fileInfo] = await Promise.all([
        readTextFile(absolutePath),
        stat(absolutePath),
      ])
      return { content, revision: tauriRevision(fileInfo) }
    },
    async readBinaryFile(path) {
      return { data: await readFile(await join(rootPath, path)), mimeType: mimeTypeFromPath(path) }
    },
    async openSourceFile(path) {
      const { openPath } = await import("@tauri-apps/plugin-opener")
      await openPath(await join(rootPath, path))
    },
    async moveTextFile(path, targetPath, expectedRevision) {
      const [absolutePath, absoluteTargetPath] = await Promise.all([
        join(rootPath, path),
        join(rootPath, targetPath),
      ])
      if (await exists(absoluteTargetPath)) throw new Error(`目标文件已存在：${targetPath}`)
      const targetParent = targetPath.split("/").slice(0, -1).join("/")
      if (targetParent) await mkdir(await join(rootPath, targetParent), { recursive: true })
      if (expectedRevision && tauriRevision(await stat(absolutePath)) !== expectedRevision) throw new Error("源文件已变更，未执行移动")
      await rename(absolutePath, absoluteTargetPath)
      return { path: targetPath, revision: tauriRevision(await stat(absoluteTargetPath)) }
    },
    async moveDirectory(path, targetPath) {
      const [absolutePath, absoluteTargetPath] = await Promise.all([
        join(rootPath, path),
        join(rootPath, targetPath),
      ])
      if (await exists(absoluteTargetPath)) throw new Error(`目标文件夹已存在：${targetPath}`)
      const targetParent = targetPath.split("/").slice(0, -1).join("/")
      if (targetParent) await mkdir(await join(rootPath, targetParent), { recursive: true })
      await rename(absolutePath, absoluteTargetPath)
    },
    async writeTextFile(path, content, expectedRevision) {
      const absolutePath = await join(rootPath, path)
      const currentRevision = tauriRevision(await stat(absolutePath))
      if (expectedRevision && currentRevision !== expectedRevision) {
        const conflictPath = createConflictPath(path)
        await writeTextFile(await join(rootPath, conflictPath), content)
        throw new VaultConflictError(conflictPath)
      }

      await writeTextFile(absolutePath, content)
      return { revision: tauriRevision(await stat(absolutePath)) }
    },
  }
}

function browserRevision(file: File) {
  return `${file.lastModified}:${file.size}`
}

function tauriRevision(file: Awaited<ReturnType<typeof import("@tauri-apps/plugin-fs").stat>>) {
  return `${file.mtime?.getTime() ?? 0}:${file.size}`
}

function createConflictPath(path: string) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
  return path.replace(/\.md$/i, `.conflict-${timestamp}.md`)
}

function mimeTypeFromPath(path: string) {
  const extension = path.split(".").pop()?.toLocaleLowerCase()
  return extension === "png" ? "image/png"
    : extension === "jpg" || extension === "jpeg" ? "image/jpeg"
      : extension === "gif" ? "image/gif"
        : extension === "webp" ? "image/webp"
          : extension === "svg" ? "image/svg+xml"
            : undefined
}

async function getBrowserFileHandle(
  root: BrowserFileSystemDirectoryHandle,
  path: string,
  create: boolean,
) {
  const segments = path.split("/").filter(Boolean)
  const fileName = segments.pop()
  if (!fileName) throw new Error("冲突副本路径无效")

  let directory = root
  for (const segment of segments) {
    // 附件目录首次使用时尚不存在，写入路径需要逐级按需创建。
    directory = await directory.getDirectoryHandle(segment, { create })
  }
  return directory.getFileHandle(fileName, { create })
}

async function getBrowserDirectoryHandle(
  root: BrowserFileSystemDirectoryHandle,
  path: string,
  create: boolean,
) {
  const segments = path.split("/").filter(Boolean)
  if (segments.length === 0) throw new Error("文件夹路径无效")
  let directory = root
  for (const segment of segments) directory = await directory.getDirectoryHandle(segment, { create })
  return directory
}

async function resolveBrowserDirectoryParent(
  root: BrowserFileSystemDirectoryHandle,
  path: string,
) {
  const segments = path.split("/").filter(Boolean)
  const directoryName = segments.pop()
  if (!directoryName) throw new Error("文件夹路径无效")
  let directory = root
  for (const segment of segments) directory = await directory.getDirectoryHandle(segment)
  return { directory, directoryName }
}

async function browserDirectoryExists(root: BrowserFileSystemDirectoryHandle, path: string) {
  try {
    await getBrowserDirectoryHandle(root, path, false)
    return true
  } catch {
    return false
  }
}

async function copyBrowserDirectory(
  source: BrowserFileSystemDirectoryHandle,
  target: BrowserFileSystemDirectoryHandle,
  targetPath: string,
  revisions: DirectoryCopyRevisions,
) {
  for await (const entry of source.values()) {
    if (entry.kind === "directory") {
      await copyBrowserDirectory(entry, await target.getDirectoryHandle(entry.name, { create: true }), `${targetPath}/${entry.name}`, revisions)
      continue
    }
    const targetFile = await target.getFileHandle(entry.name, { create: true })
    const sourceFile = await entry.getFile()
    await writeBrowserFile(targetFile, await sourceFile.arrayBuffer())
    if (isVaultTextDocument(entry.name)) {
      // 在复制时记录两端版本，重扫目录后不能把第三方修改误认成本次复制。
      revisions.set(`${targetPath}/${entry.name}`, {
        source: browserRevision(sourceFile),
        target: browserRevision(await targetFile.getFile()),
      })
    }
  }
}

function removeHandlePaths(handles: Map<string, BrowserFileSystemFileHandle>, directoryPath: string) {
  for (const path of handles.keys()) {
    if (path.startsWith(`${directoryPath}/`)) handles.delete(path)
  }
}

async function resolveBrowserFileParent(
  root: BrowserFileSystemDirectoryHandle,
  path: string,
) {
  const segments = path.split("/").filter(Boolean)
  const fileName = segments.pop()
  if (!fileName) throw new Error("文件路径无效")
  let directory = root
  for (const segment of segments) directory = await directory.getDirectoryHandle(segment)
  return { directory, fileName }
}

async function browserFileExists(root: BrowserFileSystemDirectoryHandle, path: string) {
  try {
    await getBrowserFileHandle(root, path, false)
    return true
  } catch {
    return false
  }
}

async function writeBrowserFile(
  handle: BrowserFileSystemFileHandle,
  content: BufferSource | string,
) {
  const writable = await handle.createWritable()
  try {
    await writable.write(content)
  } finally {
    await writable.close()
  }
}

async function collectTauriMarkdownFiles(
  absoluteDirectory: string,
  relativeDirectory: string,
  files: VaultFileEntry[],
  readDir: typeof import("@tauri-apps/plugin-fs").readDir,
  join: typeof import("@tauri-apps/api/path").join,
) {
  const entries = await readDir(absoluteDirectory)
  for (const entry of entries) {
    const relativePath = relativeDirectory
      ? `${relativeDirectory}/${entry.name}`
      : entry.name
    if (entry.isDirectory) {
      if (!ignoredDirectoryNames.has(entry.name)) {
        await collectTauriMarkdownFiles(
          await join(absoluteDirectory, entry.name),
          relativePath,
          files,
          readDir,
          join,
        )
      }
      continue
    }
    if (entry.isFile && isVaultTextDocument(entry.name)) {
      files.push({ name: entry.name, path: relativePath })
    }
  }
}

function isVaultTextDocument(path: string) {
  return /\.(?:canvas|md)$/i.test(path)
}

async function collectTauriDirectories(
  absoluteDirectory: string,
  relativeDirectory: string,
  directories: string[],
  readDir: typeof import("@tauri-apps/plugin-fs").readDir,
  join: typeof import("@tauri-apps/api/path").join,
) {
  const entries = await readDir(absoluteDirectory)
  for (const entry of entries) {
    if (!entry.isDirectory || ignoredDirectoryNames.has(entry.name) || entry.name === "attachments") continue
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    directories.push(relativePath)
    await collectTauriDirectories(
      await join(absoluteDirectory, entry.name),
      relativePath,
      directories,
      readDir,
      join,
    )
  }
}
