import { useRef, useState } from "react"
import { Check, ChevronRight, Folder } from "lucide-react"

import { ContextMenuItem } from "@/components/ui/context-menu"
import { Input } from "@/components/ui/input"
import { SYSTEM_ROOT_FOLDER_PATH } from "@/services/preferences/folder-order-preferences"
import { getMoveFolderTargets, type VaultFolder } from "@/services/search/vault-folders"

export function MoveFolderTargets({ currentFolder, folders, onMove, variant = "menu" }: {
  currentFolder?: string | null
  folders: VaultFolder[]
  variant?: "menu" | "sheet" | "dialog"
  onMove: (path: string | null) => void
}) {
  const mobile = variant === "sheet"
  const dialog = variant === "dialog"
  const [query, setQuery] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const firstEnabledItem = () => list.current?.querySelector<HTMLElement>(dialog ? "button:enabled" : '[role="menuitem"]:not([data-disabled])')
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
        if (event.key === "Escape" || (dialog && event.key === "Tab")) return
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
        return mobile || dialog ? (
          <button
            aria-label={name}
            className={dialog ? "flex w-full items-center gap-2 rounded-md py-2 pr-2 text-left hover:bg-accent focus-visible:bg-accent disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg:last-child]:ml-auto" : undefined}
            disabled={selected}
            key={name}
            onClick={() => onMove(path)}
            onKeyDown={!dialog ? undefined : (event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
              event.preventDefault()
              const buttons = Array.from(list.current?.querySelectorAll("button:enabled") ?? [])
              const index = buttons.indexOf(event.currentTarget)
              const next = buttons[index + (event.key === "ArrowDown" ? 1 : -1)]
              if (next instanceof HTMLElement) next.focus()
              else if (event.key === "ArrowUp") input.current?.focus()
            }}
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
