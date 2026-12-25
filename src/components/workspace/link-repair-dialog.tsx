import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { MarkdownPathMove } from "@/services/markdown/markdown-link-rewrite"

type RepairPreview = {
  action: "移动" | "重命名"
  move: MarkdownPathMove
  repairs: { changedCount: number; noteId: string; oldPath: string }[]
  unavailableCount: number
}

type RepairChoice = "cancel" | "skip" | "repair"

export function useLinkRepairDialog(cacheId: string | undefined, session: object | null, locationKey: string) {
  const [preview, setPreview] = useState<RepairPreview | null>(null)
  const pending = useRef<((choice: RepairChoice) => void) | null>(null)

  const finish = (choice: RepairChoice) => {
    const resolve = pending.current
    if (!resolve) return
    pending.current = null
    setPreview(null)
    resolve(choice)
  }

  // 对话框等待期间仍可能返回上一页、切库或重连，旧操作不能在新上下文中继续。
  useEffect(() => () => finish("cancel"), [cacheId, session, locationKey])

  const confirmRepairs = (next: RepairPreview) => new Promise<RepairChoice>((resolve) => {
    if (pending.current) return resolve("cancel")
    pending.current = resolve
    setPreview(next)
  })

  return {
    confirmRepairs,
    repairDialog: preview ? <LinkRepairDialog preview={preview} onChoose={finish} /> : null,
  }
}

function LinkRepairDialog({ preview, onChoose }: {
  preview: RepairPreview
  onChoose: (choice: RepairChoice) => void
}) {
  const { action, move, repairs, unavailableCount } = preview
  const count = repairs.reduce((total, repair) => total + repair.changedCount, 0)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onChoose("cancel") }}>
      <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg">
        <DialogHeader className="pr-6">
          <DialogTitle>是否一并修复相对链接？</DialogTitle>
          <DialogDescription>
            {action}{move.kind === "directory" ? "文件夹" : "笔记"}将影响 {repairs.length} 篇笔记中的 {count} 个链接。跳过修复可能导致链接失效。
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-3 overflow-y-auto overscroll-contain text-sm wrap-anywhere" tabIndex={0}>
          <div className="space-y-1 rounded-lg bg-muted p-3">
            <p>原路径：{move.fromPath}</p>
            <p>新路径：{move.toPath}</p>
          </div>
          {unavailableCount > 0 && <p className="text-muted-foreground">另有 {unavailableCount} 篇笔记无法读取，未参与检查。</p>}
          <h3 className="font-medium">受影响的笔记</h3>
          <ul aria-label="受影响的笔记" className="divide-y">
            {repairs.map(({ changedCount, noteId, oldPath }) => (
              <li className="flex items-start justify-between gap-3 py-2" key={noteId}>
                <div className="min-w-0">
                  <p className="font-medium">{oldPath.split("/").pop()?.replace(/\.md$/i, "")}</p>
                  <p className="text-xs text-muted-foreground">{oldPath}</p>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">{changedCount} 个链接</span>
              </li>
            ))}
          </ul>
        </div>
        <DialogFooter>
          <Button onClick={() => onChoose("cancel")} variant="ghost">取消操作</Button>
          <Button onClick={() => onChoose("skip")} variant="outline">仅{action}</Button>
          <Button onClick={() => onChoose("repair")}>{action}并修复</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
