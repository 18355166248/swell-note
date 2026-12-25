import type { Note } from "@/types/note"
import { resolveVaultAssetPath } from "@/services/vault/vault-path"
import type { VaultAdapter, VaultFileEntry } from "@/services/vault/vault-adapter"
import { parseMarkdownNoteHref } from "@/services/markdown/markdown-preview-utils"

export type IndexedVaultFile = {
  content: string
  frontmatter: Record<string, string | string[]>
  outgoingLinks: NonNullable<Note["outgoingLinks"]>
  path: string
  revision: string | undefined
  searchText: string
  tags: string[]
}

const wikiLinkPattern = /\[\[([^\]]+)\]\]/g
const markdownLinkPattern = /(?<!!)\[[^\]\n]*\]\((<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\)/g

export function normalizeNoteTarget(value: string) {
  const withoutAlias = value.split("|", 1)[0]
  const withoutHeading = withoutAlias.split("#", 1)[0]
  const segments = withoutHeading.replace(/\\/g, "/").split("/").filter(Boolean)
  return (segments[segments.length - 1] ?? "")
    .replace(/\.md$/i, "")
    .trim()
    .toLocaleLowerCase()
}

export function extractWikiLinks(content: string) {
  // 新内容以标准 Markdown 链接为准；函数名暂时保留，避免旧索引和调用方迁移时产生数据断层。
  const links = new Set<string>()
  for (const match of content.matchAll(wikiLinkPattern)) {
    const target = normalizeNoteTarget(match[1])
    if (target) links.add(target)
  }
  const paths = new Set<string>()
  for (const match of content.matchAll(markdownLinkPattern)) {
    // 仅用解析器校验链接。保留编码，避免路径解析时重复解码 %25、%23 等文件名。
    if (!parseMarkdownNoteHref(match[1])) continue
    paths.add(match[1].replace(/^<|>$/g, "").split(/[?#]/, 1)[0])
  }
  return [...links, ...Array.from(paths, (href) => ({ href }))]
}

export function findBacklinks(notes: readonly Note[], target: Note | null) {
  if (!target) return []
  const title = normalizeNoteTarget(target.title)
  const path = target.remotePath?.replace(/\\/g, "/").normalize("NFC")
  return notes.filter((source) =>
    source.id !== target.id && source.pendingOperation !== "delete" && source.outgoingLinks?.some((link) => {
      if (typeof link === "string") return link === title
      if (!source.remotePath || !path) return false
      return resolveVaultAssetPath(source.remotePath, link.href)?.normalize("NFC") === path
    }),
  )
}

export function extractFrontmatter(content: string) {
  const properties: Record<string, string | string[]> = {}
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { properties, tags: [] as string[] }

  const lines = match[1].split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const property = lines[index].match(/^([\w-]+):\s*(.*)$/)
    if (!property) continue
    const [, key, rawValue] = property
    if (!rawValue) {
      const values: string[] = []
      while (lines[index + 1]?.match(/^\s+-\s+/)) {
        index += 1
        values.push(cleanFrontmatterValue(lines[index].replace(/^\s+-\s+/, "")))
      }
      properties[key] = values
      continue
    }
    // 日程标题由 JSON 字符串写入；在索引阶段解码，确保未加载正文时与正文展示一致。
    if (key === "event_title" && rawValue.startsWith('"')) {
      try {
        const title: unknown = JSON.parse(rawValue)
        if (typeof title === "string") { properties[key] = title; continue }
      } catch { /* 手写非 JSON 标量仍沿用已有读取规则，不猜测反斜杠语义。 */ }
    }
    properties[key] = rawValue.startsWith("[") && rawValue.endsWith("]")
      ? rawValue.slice(1, -1).split(",").map(cleanFrontmatterValue).filter(Boolean)
      : cleanFrontmatterValue(rawValue)
  }

  const rawTags = properties.tags ?? properties.tag ?? []
  const tags = (Array.isArray(rawTags) ? rawTags : rawTags.split(/[ ,]+/))
    .map((tag) => tag.replace(/^#/, "").trim())
    .filter(Boolean)
  return { properties, tags: [...new Set(tags)] }
}

function cleanFrontmatterValue(value: string) {
  return value.trim().replace(/^["']|["']$/g, "")
}

export async function indexVaultFiles(
  adapter: VaultAdapter,
  files: VaultFileEntry[],
  onBatch: (batch: IndexedVaultFile[], indexed: number, total: number) => void | Promise<void>,
  isCancelled: () => boolean,
  options: { batchSize?: number; delayMs?: number } = {},
) {
  const batchSize = Math.max(1, options.batchSize ?? 6)
  let indexed = 0

  // 小批量并发兼顾大目录速度与磁盘压力；每批回传一次，避免逐文件触发 React 重渲染。
  for (let offset = 0; offset < files.length; offset += batchSize) {
    if (isCancelled()) return
    const batchFiles = files.slice(offset, offset + batchSize)
    const batch = (await Promise.all(batchFiles.map(async (file) => {
      try {
        const document = await adapter.readTextFile(file.path)
        const frontmatter = extractFrontmatter(document.content)
        return {
          content: document.content,
          frontmatter: frontmatter.properties,
          outgoingLinks: extractWikiLinks(document.content),
          path: file.path,
          revision: document.revision,
          searchText: `${document.content} ${frontmatter.tags.join(" ")}`.toLocaleLowerCase(),
          tags: frontmatter.tags,
        }
      } catch {
        return null
      }
    }))).filter((item): item is IndexedVaultFile => item !== null)

    indexed += batchFiles.length
    if (!isCancelled()) await onBatch(batch, indexed, files.length)
    if (options.delayMs && offset + batchSize < files.length && !isCancelled()) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs))
    }
  }
}
