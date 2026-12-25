import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Bold, Braces, CheckCircle2, Code, Code2, Heading3, Image, Italic, Link, List, ListOrdered, LoaderCircle, Minus, MoreHorizontal, Quote, Redo2, Strikethrough, Table, Undo2, Sigma, Workflow, MessageSquare, BookOpen, NotebookPen } from "lucide-react"

import type { MarkdownEditorHandle } from "@/components/editor/markdown-editor"
import type { EditorFormatState } from "@/components/editor/markdown-input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

import { SelectionButtons, useSelectionActions } from "./selection-action-bar"
import { INSERTABLE_BLOCKS } from "@/components/editor/block-insertion"
import { buildTableTemplate } from "@/components/editor/table-template"
import { TableSizePicker } from "./table-size-picker"

// 手机一行放不下全部按钮，这些低频格式收进“更多”；语法与桌面端共用，避免两处写法漂移。
// 前 4 项的顺序被下方解构复用，新增项一律往后追加。
const SECONDARY_FORMATS: Array<{
  icon: typeof List
  label: string
  stateKey?: keyof Pick<EditorFormatState, "orderedList" | "quote">
  // 需要先选尺寸再插入的项（表格）：syntax 不直接下发。
  picker?: boolean
  syntax: string
}> = [
  { icon: Heading3, label: "三级标题", syntax: "\n### " },
  { icon: Quote, label: "引用", stateKey: "quote", syntax: "\n> " },
  { icon: Code2, label: "代码块", syntax: "\n```\n\n```\n" },
  { icon: Link, label: "链接", syntax: "[链接](https://)" },
  { icon: Strikethrough, label: "删除线", syntax: "~~删除线文字~~" },
  { icon: Code, label: "行内代码", syntax: "`行内代码`" },
  { icon: Minus, label: "分割线", syntax: "\n---\n" },
  { icon: Table, label: "表格", picker: true, syntax: "" },
  { icon: ListOrdered, label: "有序列表", stateKey: "orderedList", syntax: "\n1. " },
  ...INSERTABLE_BLOCKS.map((block) => ({ icon: block.id === "math" ? Sigma : block.id === "mermaid" ? Workflow : block.id === "callout" ? MessageSquare : block.id === "footnote" ? BookOpen : NotebookPen, label: block.label, syntax: block.syntax })),
]

export function FormattingToolbar({ canUndo = true, canRedo = true, editingTable = false, attachmentBusy, canInsertAttachment, editorRef, isContextCurrent = () => true, formatState = null, hasSelection = false, mobile = false, onFormat: applyFormat, onInsertFiles, onToggleSourceMode: toggleSourceMode, sourceMode = false }: {
  canUndo?: boolean
  canRedo?: boolean
  editingTable?: boolean
  attachmentBusy: boolean
  canInsertAttachment: boolean
  editorRef: RefObject<MarkdownEditorHandle | null>
  isContextCurrent?: () => boolean
  // 光标 / 选区当前的格式，用于按钮高亮；null 表示不在编辑态，不高亮任何按钮。
  formatState?: EditorFormatState | null
  // 移动端选区非空时工具栏进入选区模式：复制/剪切/粘贴替换低频入口，与格式按钮共享同一行，
  // 不再在格式栏上方额外堆一条 46px 的操作条。
  hasSelection?: boolean
  mobile?: boolean
  onFormat: (syntax: string) => void
  // 只负责「把这一批交给宿主」，不等写入完成：真正的串行写入与进度在附件队列里。
  onInsertFiles: (files: File[]) => void
  onToggleSourceMode?: () => void
  // 正文当前是不是纯 Markdown 源码。按钮据此切换图标语义与高亮。
  sourceMode?: boolean
}) {
  // 关闭动画或迟到的 click 仍可能调用旧菜单；宿主守卫使用会话代次，A→B→A
  // 也不能让第一轮 A 的回调重新生效。
  const onFormat = (syntax: string) => { if (isContextCurrent()) applyFormat(syntax) }
  const onToggleSourceMode = toggleSourceMode ? () => { if (isContextCurrent()) toggleSourceMode() } : undefined
  const fileInputRef = useRef<HTMLInputElement>(null)
  const restoreHeadingEditorFocus = useRef(false)
  const [, quote, code, link, strike, inlineCode, rule, table] = SECONDARY_FORMATS
  // 标题选择器受控：光标落在哪级标题就显示哪级；切换行为不变（选完即触发 onFormat）。
  const headingValue = formatState?.heading ? "#".repeat(formatState.heading) : "body"
  const selectionMode = mobile && hasSelection
  const { hint, run } = useSelectionActions(editorRef, selectionMode)

  if (selectionMode) {
    return (
      <div className="formatting-toolbar" data-mobile={mobile} data-selection-mode="true">
        {hint ? <p aria-live="polite" className="selection-action-hint" role="status">{hint}</p> : null}
        <SelectionButtons run={run} />
        <FormatButton active={Boolean(formatState?.strong)} icon={Bold} label="加粗（⌘/Ctrl+B）" onClick={() => onFormat("**加粗文字**")} />
        <FormatButton active={Boolean(formatState?.emphasis)} icon={Italic} label="斜体（⌘/Ctrl+I）" onClick={() => onFormat("*斜体文字*")} />
        <SecondaryFormatsMenu canUndo={canUndo} canRedo={canRedo} showUndo editingTable={editingTable} editorRef={editorRef} isContextCurrent={isContextCurrent} formatState={formatState} onFormat={onFormat} onToggleSourceMode={onToggleSourceMode} sourceMode={sourceMode} />
      </div>
    )
  }

  return (
    <div className="formatting-toolbar" data-mobile={mobile}>
      <FormatButton disabled={!canUndo && !editingTable} icon={Undo2} label="撤销（⌘/Ctrl+Z）" onClick={() => editorRef.current?.undo()} />
      {/* 手机屏幕一排放不下全部按钮，重做收进“更多”菜单，主栏只留最高频入口。 */}
      {mobile ? null : <FormatButton disabled={!canRedo} icon={Redo2} label="重做（⌘/Ctrl+Shift+Z）" onClick={() => editorRef.current?.redo()} />}
      <span className="toolbar-divider" />
      <Select value={headingValue} onValueChange={(prefix) => {
        if (!isContextCurrent()) return
        restoreHeadingEditorFocus.current = true
        if (prefix !== "body") { onFormat(`\n${prefix} `); return }
        // 恢复正文：受控选择器里重选当前级别不会触发值变化，
        // 用当前级别再切换一次，借块格式的反向开关去掉标题。
        if (formatState?.heading) onFormat(`\n${"#".repeat(formatState.heading)} `)
      }}>
        <SelectTrigger aria-label="标题级别" className="toolbar-heading-select" data-active={headingValue !== "body"} disabled={editingTable}><SelectValue /></SelectTrigger>
        <SelectContent onCloseAutoFocus={(event) => {
          // 格式命令已还给正文焦点，菜单关闭后的默认恢复会再次抢回触发器。
          // 只有实际选了新格式才恢复正文；Esc 或点外面取消仍沿用默认焦点行为。
          if (!isContextCurrent()) {
            restoreHeadingEditorFocus.current = false
            event.preventDefault()
            return
          }
          if (!restoreHeadingEditorFocus.current) return
          restoreHeadingEditorFocus.current = false
          event.preventDefault()
          editorRef.current?.focus()
        }}>
          <SelectItem value="body">正文</SelectItem>
          <SelectItem value="#">一级标题</SelectItem>
          <SelectItem value="##">二级标题</SelectItem>
          <SelectItem value="###">三级标题</SelectItem>
          <SelectItem value="####">四级标题</SelectItem>
          <SelectItem value="#####">五级标题</SelectItem>
          <SelectItem value="######">六级标题</SelectItem>
        </SelectContent>
      </Select>
      <span className="toolbar-divider" />
      <FormatButton active={Boolean(formatState?.strong)} icon={Bold} label="加粗（⌘/Ctrl+B）" onClick={() => onFormat("**加粗文字**")} />
      <FormatButton active={Boolean(formatState?.emphasis)} icon={Italic} label="斜体（⌘/Ctrl+I）" onClick={() => onFormat("*斜体文字*")} />
      {mobile ? null : <FormatButton active={Boolean(formatState?.strike)} icon={strike.icon} label={strike.label} onClick={() => onFormat(strike.syntax)} />}
      {mobile ? null : <FormatButton active={Boolean(formatState?.quote)} disabled={editingTable} icon={quote.icon} label={quote.label} onClick={() => onFormat(quote.syntax)} />}
      <FormatButton active={Boolean(formatState?.bulletList)} disabled={editingTable} icon={List} label="无序列表" onClick={() => onFormat("\n- ")} />
      {mobile ? null : <FormatButton active={Boolean(formatState?.orderedList)} disabled={editingTable} icon={ListOrdered} label="有序列表" onClick={() => onFormat("\n1. ")} />}
      <FormatButton active={Boolean(formatState?.taskList)} disabled={editingTable} icon={CheckCircle2} label="任务列表" onClick={() => onFormat("\n- [ ] ")} />
      {mobile ? null : (
        <>
          <FormatButton active={Boolean(formatState?.code)} icon={inlineCode.icon} label={inlineCode.label} onClick={() => onFormat(inlineCode.syntax)} />
          <FormatButton disabled={editingTable} icon={code.icon} label={code.label} onClick={() => onFormat(code.syntax)} />
          <FormatButton icon={link.icon} label={`${link.label}（⌘⌥K / Ctrl+Alt+K）`} onClick={() => onFormat(link.syntax)} />
          <span className="toolbar-divider" />
          <TableInsertButton disabled={editingTable} icon={table.icon} label={table.label} onInsert={(rows, cols) => onFormat(buildTableTemplate(rows, cols))} />
          <FormatButton disabled={editingTable} icon={rule.icon} label={rule.label} onClick={() => onFormat(rule.syntax)} />
          <span className="toolbar-divider" />
          {/* 正文呈现方式与上方的格式按钮不是一类：它只改怎么看着写，不改可写性，
              因此单独用一条分隔线隔开，并且不放进「更多操作」里和只读阅读并排。
              图标用花括号而不是 Code2——Code2 已经是「插入代码块」的图标，同一个工具栏里
              两个语义不同的按钮用同一个图标会认错。 */}
          {onToggleSourceMode ? (
            <FormatButton
              active={sourceMode}
              icon={Braces}
              label={sourceMode ? "退出 Markdown 源码模式" : "切换为 Markdown 源码模式"}
              onClick={onToggleSourceMode}
            />
          ) : null}
        </>
      )}
      {canInsertAttachment ? (
        <>
          <FormatButton busy={attachmentBusy} icon={Image} label="插入图片或附件" onClick={() => fileInputRef.current?.click()} />
          <input className="attachment-file-input" multiple onChange={(event) => {
            const files = Array.from(event.target.files ?? [])
            // 清空 value 才能连续两次选择同一个文件。
            event.target.value = ""
            if (files.length > 0) void onInsertFiles(files)
          }} ref={fileInputRef} tabIndex={-1} type="file" />
        </>
      ) : null}
      <SecondaryFormatsMenu canRedo={canRedo} editingTable={editingTable} editorRef={editorRef} isContextCurrent={isContextCurrent} formatState={formatState} onFormat={onFormat} onToggleSourceMode={mobile ? onToggleSourceMode : undefined} sourceMode={sourceMode} blocksOnly={!mobile} />
    </div>
  )
}

// 用工具栏内部的浮层而不是通用下拉菜单：菜单一旦接管焦点，手机键盘会收起再弹出，
// 工具栏也会跟着键盘上下跳一次；自绘浮层可以让焦点始终留在 CodeMirror 里。
function SecondaryFormatsMenu({ canUndo = true, canRedo = true, showUndo = false, editorRef, isContextCurrent, formatState, onFormat, editingTable, onToggleSourceMode, sourceMode = false, blocksOnly = false }: {
  canUndo?: boolean
  canRedo?: boolean
  showUndo?: boolean
  editorRef: RefObject<MarkdownEditorHandle | null>
  isContextCurrent: () => boolean
  editingTable: boolean
  formatState: EditorFormatState | null
  onFormat: (syntax: string) => void
  onToggleSourceMode?: () => void
  sourceMode?: boolean
  blocksOnly?: boolean
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [tablePickerOpen, setTablePickerOpen] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  useDismiss(open || tablePickerOpen, containerRef, () => { setOpen(false); setTablePickerOpen(false) }, panelRef)
  useEffect(() => { if (editingTable) setTablePickerOpen(false) }, [editingTable])

  return (
    <div className="toolbar-more" ref={containerRef}>
      <FormatButton expanded={open} icon={MoreHorizontal} label={blocksOnly ? "插入内容" : "更多格式"} onClick={() => { setTablePickerOpen(false); setOpen((current) => !current) }} />
      {tablePickerOpen ? (
        <TableSizePicker
          anchorRef={containerRef}
          panelRef={panelRef}
          onCancel={() => setTablePickerOpen(false)}
          onConfirm={(rows, cols) => { setTablePickerOpen(false); onFormat(buildTableTemplate(rows, cols)) }}
        />
      ) : null}
      {open ? (
        <div className="toolbar-more-menu" role="menu">
          {showUndo ? (
            <button
              disabled={!canUndo && !editingTable}
              onClick={() => { setOpen(false); if (isContextCurrent()) editorRef.current?.undo() }}
              onPointerDown={(event) => event.preventDefault()}
              role="menuitem"
              type="button"
            >
              <Undo2 />
              <span>撤销</span>
            </button>
          ) : null}
          {!blocksOnly ? <button
            disabled={!canRedo}
            onClick={() => {
              setOpen(false)
              if (isContextCurrent()) editorRef.current?.redo()
            }}
            onPointerDown={(event) => event.preventDefault()}
            role="menuitem"
            type="button"
          >
            <Redo2 />
            <span>重做</span>
          </button> : null}
          {(blocksOnly ? SECONDARY_FORMATS.slice(9) : SECONDARY_FORMATS).map(({ icon: Icon, label, picker, stateKey, syntax }) => (
            <button
              aria-pressed={stateKey ? Boolean(formatState?.[stateKey]) : undefined}
              data-active={stateKey && formatState?.[stateKey] ? "true" : undefined}
              key={label}
              disabled={editingTable && (picker || syntax.startsWith("\n"))}
              onClick={() => {
                setOpen(false)
                if (picker) setTablePickerOpen(true)
                else onFormat(syntax)
              }}
              onPointerDown={(event) => event.preventDefault()}
              role="menuitem"
              type="button"
            >
              <Icon />
              <span>{label}</span>
            </button>
          ))}
          <button disabled={editingTable} onPointerDown={(event) => event.preventDefault()} role="menuitem" type="button" onClick={() => { setOpen(false); if (isContextCurrent()) editorRef.current?.foldChapter() }}>折叠当前章节</button>
          <button onPointerDown={(event) => event.preventDefault()} role="menuitem" type="button" onClick={() => { setOpen(false); if (isContextCurrent()) editorRef.current?.unfoldChapters() }}>展开全部章节</button>
          {/* 正文呈现方式：与上面的格式项分开一段，语义上不属于「更多格式」，
              而是和它们并列的一种全局开关。 */}
          {onToggleSourceMode ? (
            <>
              <span className="toolbar-more-divider" role="separator" />
              <button
                aria-pressed={sourceMode}
                data-active={sourceMode ? "true" : undefined}
                onClick={() => {
                  setOpen(false)
                  onToggleSourceMode()
                }}
                onPointerDown={(event) => event.preventDefault()}
                role="menuitem"
                type="button"
              >
                <Braces />
                <span>{sourceMode ? "退出 Markdown 源码" : "Markdown 源码模式"}</span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function useDismiss(active: boolean, containerRef: RefObject<HTMLElement | null>, close: () => void, panelRef?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!active) return
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node) && !panelRef?.current?.contains(event.target as Node)) close()
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      // 编辑器持有焦点时先关闭浮层，避免 Escape 同时触发正文的退出编辑动作。
      if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); event.stopPropagation(); close() }
    }
    document.addEventListener("pointerdown", closeOnOutsidePress)
    document.addEventListener("keydown", closeOnEscape, true)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePress)
      document.removeEventListener("keydown", closeOnEscape, true)
    }
    // close 每次渲染都是新函数，依赖它只会反复重挂监听。
  }, [active])
}

function TableInsertButton({ disabled, icon, label, onInsert }: {
  disabled: boolean
  icon: typeof List
  label: string
  onInsert: (rows: number, cols: number) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  useDismiss(open, containerRef, () => setOpen(false), panelRef)
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])

  return (
    <div className="table-insert" ref={containerRef}>
      <FormatButton disabled={disabled} expanded={open} icon={icon} label={label} onClick={() => setOpen((current) => !current)} />
      {open ? <TableSizePicker anchorRef={containerRef} panelRef={panelRef} onCancel={() => setOpen(false)} onConfirm={(rows, cols) => { setOpen(false); onInsert(rows, cols) }} /> : null}
    </div>
  )
}

function FormatButton({ active = false, disabled = false, busy = false, children, expanded, icon: Icon, label, onClick }: {
  active?: boolean
  disabled?: boolean
  busy?: boolean
  children?: ReactNode
  expanded?: boolean
  icon?: typeof List
  label: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-expanded={expanded}
          aria-label={label}
          aria-pressed={active || undefined}
          data-active={active || undefined}
          disabled={disabled || busy}
          onClick={onClick}
          // 手机键盘打开时，工具栏不能先抢走 CodeMirror 焦点，否则每次加粗/插入列表都会触发键盘收起再弹出。
          onPointerDown={(event) => event.preventDefault()}
          type="button"
        >
          {busy ? <LoaderCircle className="animate-spin" /> : Icon ? <Icon /> : children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
