import { useRef, useState } from "react"
import { Check, ChevronRight, Folder } from "lucide-react"

import { ContextMenuItem } from "@/components/ui/context-menu"
import { Input } from "@/components/ui/input"
import { SYSTEM_ROOT_FOLDER_PATH } from "@/services/preferences/folder-order-preferences"
import { getMoveFolderTargets, type VaultFolder } from "@/services/search/vault-folders"

export function MoveFolderTargets({ currentFolder, folders, mobile, onMove }: {
  currentFolder?: string | null
  folders: VaultFolder[]
  mobile?: boolean
  onMove: (path: string | null) => void
}) {
  const [query, setQuery] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const firstEnabledItem = () => list.current?.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
  const targets = getMoveFolderTargets(folders, query)
  const searching = Boolean(query.trim())
  const current = currentFolder === SYSTEM_ROOT_FOLDER_PATH ? null : currentFolder ?? null

  return <>
    <Input
      aria-label="搜索目标文件夹"
      className={mobile ? "h-10" : "mb-1 shrink-0"}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={mobile ? undefined : (event) => {
        // 输入、光标移动与中文选词不能触发 Radix 菜单的首字母跳转或关闭子菜单。
        if (event.key === "Escape") return
        event.stopPropagation()
        if (event.nativeEvent.isComposing) return
        if (event.key === "ArrowDown" || event.key === "Tab") {
          event.preventDefault()
          firstEnabledItem()?.focus()
        }
      }}
      placeholder="搜索文件夹名称或路径"
      ref={input}
      value={query}
    />
    <div className={mobile ? "mobile-move-targets" : "min-h-0 overflow-y-auto"} ref={list}>
      {!targets.length && <p className="px-4 py-5 text-center text-sm text-muted-foreground" role="status">未找到匹配的文件夹</p>}
      {targets.map(({ path, label, depth }) => {
        const selected = current === path
        const name = path ?? label
        const indent = searching ? 0 : Math.min(depth, 8) * 12
        const text = <span className="min-w-0 whitespace-normal! wrap-anywhere">{searching ? name : label}</span>
        return mobile ? (
          <button
            aria-label={name}
            disabled={selected}
            key={name}
            onClick={() => onMove(path)}
            style={{ paddingLeft: 18 + indent }}
            type="button"
          >
            <Folder />{text}{selected ? <Check /> : <ChevronRight />}
          </button>
        ) : (
          <ContextMenuItem
            aria-label={name}
            disabled={selected}
            key={name}
            onKeyDown={(event) => {
              if (event.key === "Tab" || (event.key === "ArrowUp" && event.currentTarget === firstEnabledItem())) {
                event.preventDefault()
                input.current?.focus()
              }
            }}
            onSelect={() => onMove(path)}
            style={{ paddingLeft: 6 + indent }}
            title={name}
          >
            {selected ? <Check /> : <Folder />}{text}
          </ContextMenuItem>
        )
      })}
    </div>
  </>
}
