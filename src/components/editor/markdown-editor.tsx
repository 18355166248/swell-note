import { flushSync } from "react-dom"
import { registerSavePreparation } from "@/services/vault/save-lifecycle"
import { hasUnpersistedBlockDraft } from "./block-edit-session"
import { chapterFolding, chapterRange, markdownHeadings, foldEffect } from "./chapter-folding"
import { isTableInsertTemplate } from "./table-template"
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react"
import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { syntaxTree, foldGutter, unfoldAll, codeFolding } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { invertedEffects, isolateHistory, redo, undo, undoDepth, redoDepth } from "@codemirror/commands"
import { Annotation, type ChangeSet, EditorSelection, StateEffect, Transaction, type EditorState, type Extension, type SelectionRange } from "@codemirror/state"
import { Direction, EditorView, type DecorationSet, type ViewUpdate, keymap, lineNumbers } from "@codemirror/view"

import { writeClipboardText } from "@/services/clipboard/clipboard-text"
import { collectClipboardFiles, readClipboardContent, readClipboardEvent, validateClipboardFiles } from "@/services/clipboard/clipboard-content"
import type { VaultAsset } from "@/services/vault/vault-adapter"

import { EditorControl } from "./core/editor-control"
import type { EditorExtensionContext } from "./core/create-editor"
import type { EditorSettings } from "./core/editor-types"
import { editorSessionStore, sessionFields } from "./editor-session"
import { bottomOverlayHeight, cursorRectAt, scrollCursorIntoView, scrollElementIntoVisibleBand } from "./cursor-visibility"
import { applyLinkTarget, detectFormatState, focusExistingLinkUrl, linkInsertion, linkTargetAt, linkTargetInText, removeLinkTarget, type EditorFormatState, type EditorLinkTarget, type InlineMarkKind, markdownInputEnhancements, toggleBlockFormat, toggleInlineMark, wrapSelectionAsLink } from "./markdown-input"
import { createClipboardImageCoverage, htmlToMarkdown, isInlineMarkdownFragment, shouldInsertClipboardImageFiles, type HtmlImagePlaceholder } from "./html-to-markdown"
import type {
  AttachmentQueueInsertion,
  AttachmentQueuePlacementOutcome,
  AttachmentQueueSlot,
} from "@/services/vault/attachment-queue"
import { buildLivePreviewDecorationsForRanges, markdownLivePreviewBase, markdownLivePreviewPlugin, markdownTableEditing, type EditorLinkTap, type LivePreviewOptions } from "./live-preview"
import type { EmbeddedWikiNoteResult } from "./markdown-preview"
import { wikiLinkCompletion, type WikiLinkSuggestion } from "./wiki-link-completion"
import { ImageZoomOverlay } from "./image-zoom"
import { commitOpenRichEditors, hasOpenRichDraft, RICH_DRAFT_CHANGE_EVENT } from "./unified-rich-block"
import { activeTableEdit, type TableEditTarget } from "./table-edit-target"
import { TableHistoryController } from "./table-history"
import { selectionRenderingExtensions } from "./selection-rendering"
import { installTextareaDrawnCaret } from "./textarea-drawn-caret"
import "./markdown-table.css"
import { findTextMatches } from "@/services/markdown/text-search"
import { beginEditorSearch, configureEditorSearch, editorMatches, editorSearchState, endEditorSearch, tableSearchHighlights, type EditorSearchConfig } from "./editor-search"
import { INSERTABLE_BLOCKS, insertBlock, insertNoteTemplate } from "./block-insertion"
import { slashCompletion } from "./slash-completion"
import type { ReadingAnchor } from "@/services/navigation/note-reading-position"

// 链接面板在表格单元格编辑中打开时的现场快照：保存前校验单元格内容未变，
// 取消时据此把焦点与选区还给单元格 textarea。
export type LinkCellSnapshot = {
  from: number
  target: TableEditTarget
  to: number
  value: string
}

export type MarkdownEditorHandle = {
  beginFind: () => boolean
  configureFind: (config: EditorSearchConfig) => void
  endFind: () => void
  commitDrafts: () => boolean
  snapshotMarkdown: () => string | undefined
  foldChapter: () => boolean
  unfoldChapters: () => void
  insertTemplate: (body: string) => boolean
  selectedText: () => string
  // 链接面板：target 为 null 表示新建（applyLink 用当前选区/光标），否则改写该链接；
  // cell 存在时写入单元格 textarea（面板期间单元格靠 contextMenuActive 标记保持挂载）。
  applyLink: (target: EditorLinkTarget | null, label: string, url: string, cell?: LinkCellSnapshot | null) => boolean
  // position 是文件拖入的落点（文档偏移）；省略时插入点为表格末尾或当前选区起点。
  // ownerSessionKey 是发起附件的那篇笔记：与本编辑器当前笔记不一致时返回 null。
  // 队列的执行是异步的（前面还排着别的批次），到执行时才读当前编辑器会捕获到用户此刻
  // 正在看的另一篇笔记，书签自身的身份校验也会因此通过，引用就写进了错误的笔记。
  captureInsertion: (position?: number, ownerSessionKey?: string) => BookmarkInsertion | null
  // 附件批次（粘贴、拖入、文件选择器）用的落点。第一参数是粘贴留下的占位位置，
  // 下标与 files 对齐；重试时改传上次留下的令牌（retrySlots），由它们取回仍在映射中的占位。
  captureAttachmentInsertion: (input: {
    ownerSessionKey?: string
    /** 首次入队：正文里占位的位置，下标与 files 对齐，没有占位的项为 null。 */
    placeholders?: readonly AttachmentQueueSlotInput[]
    position?: number
    /** 重试：原批次写失败时交回的占位令牌，下标与本次要传的 files 对齐。 */
    retrySlots?: readonly (AttachmentQueueSlot | null)[]
  }) => AttachmentQueueInsertion | null
  collapseSelection: () => void
  copySelection: () => Promise<boolean>
  cutSelection: () => Promise<boolean>
  focus: () => void
  findText: (query: string, direction?: "next" | "previous", fromStart?: boolean) => MarkdownFindResult
  inspectFind: (query: string) => MarkdownFindResult
  insertText: (text: string) => void
  // 与阅读态互换视图时用来对齐阅读位置：一个按屏幕坐标问行号，一个把指定行顶到可视区顶端。
  lineAtViewportTop: (clientY: number) => number | null
  readingAnchorAtViewportTop: (clientY: number) => ReadingAnchor | null
  restoreReadingAnchor: (anchor: ReadingAnchor, viewport: HTMLElement) => boolean
  pasteAtSelection: () => Promise<boolean>
  // 链接面板打开前的上下文：光标处已有链接、当前选中文本、编辑器是否持有焦点（取消后据此恢复）；
  // 正在编辑单元格时改从单元格 textarea 读取，并附上面板期间需要的现场快照。
  readLinkContext: () => { cell?: LinkCellSnapshot; hadFocus: boolean; selectedText: string; target: EditorLinkTarget | null } | null
  redo: () => void
  removeLink: (target: EditorLinkTarget, cell?: LinkCellSnapshot | null) => boolean
  replaceAll: (query: string, replacement: string) => number
  replaceCurrent: (query: string, replacement: string) => MarkdownFindResult
  // 链接面板取消时调用：焦点与选区还给仍挂载的单元格，返回 false 表示没有可恢复的单元格。
  restoreCellFocus: (cell?: LinkCellSnapshot | null) => boolean
  revealLine: (line: number) => void
  scrollLineToTop: (line: number) => boolean
  selectAll: () => void
  undo: () => void
}

export type MarkdownFindResult = {
  current: number
  total: number
  replaced?: number
  scopeInvalid?: boolean
}

// 一次装饰更新里可能同时挂着好几张表格的 wrapper，用起点行号才能挑出这次刚插入的那一张。
export function findTableWrapperAtLine(root: ParentNode, lineStart: number): HTMLElement | null {
  return Array.from(root.querySelectorAll<HTMLElement>(".cm-md-table-wrap"))
    .find((candidate) => Number(candidate.dataset.tableFrom) === lineStart) ?? null
}

// 新表格插入后光标停在整段 Markdown 之后，用户还得再点一次单元格才能改表头，
// 体验上比"插入即可编辑"的其它模板慢一拍。这里等表格 Widget 渲染完，
// 直接程序化点击第一个表头格，沿用单元格光标编辑路径。
function focusFirstTableHeaderCell(view: EditorView, insertFrom: number) {
  window.setTimeout(() => {
    const lineStart = view.state.doc.lineAt(Math.min(insertFrom, view.state.doc.length)).from
    const wrapper = findTableWrapperAtLine(view.contentDOM, lineStart)
    wrapper?.querySelector<HTMLElement>("th")?.click()
  }, 0)
}

// 链接面板写单元格：目标仍是当前活动单元格且内容没被改动过才落笔，
// 任一不满足都返回 false 让面板保留输入，而不是写到已过期的位置上。
function applyCellLink(view: EditorView, cell: LinkCellSnapshot, target: EditorLinkTarget | null, label: string, url: string): boolean {
  if (activeTableEdit(view) !== cell.target || cell.target.input.value !== cell.value) return false
  const inserted = linkInsertion(target, label, url)
  if (!inserted) return false
  delete cell.target.input.dataset.contextMenuActive
  cell.target.replace(target?.from ?? cell.from, target?.to ?? cell.to, inserted)
  return true
}

type MarkdownEditorProps = {
  sessionKey?: string
  onHistoryChange?: (undo: boolean, redo: boolean) => void
  onEditingTargetChange?: (table: boolean) => void
  compact?: boolean
  // 第二参数是本次变更的 ViewUpdate，与改造前 @uiw/react-codemirror 的签名一致。
  onChange: (value: string, update?: ViewUpdate) => void
  onCursorChange?: (line: number, column: number) => void
  // 光标 / 选区的格式状态（工具栏高亮）；表格单元格编辑时由单元格汇报行内格式。
  onFormatStateChange?: (state: EditorFormatState | null) => void
  // 第三个参数只在混合粘贴时有：这一批图片在正文里的占位位置（下标与 files 对齐）。
  // 返回值表示宿主是否受理——返回 false 时调用方会把「图片写入中…」就地还原成「无法导入」，
  // 否则正文里会留下一句不会兑现的承诺。
  onInsertFiles?: (files: File[], position?: number, options?: { slots?: readonly AttachmentQueueSlotInput[] }) => boolean | void
  onPasteError?: (message: string) => void
  // 移动端点按已有链接时不直接跳转，交给宿主弹出「打开 / 编辑 / 移除」菜单。
  onLinkMenu?: (tap: EditorLinkTap) => void
  onLoadWikiNote?: (target: string) => void
  onOpenWikiLink?: (target: string) => void
  onResolveAsset?: (source: string) => Promise<VaultAsset | null>
  onResolveWikiNote?: (target: string) => EmbeddedWikiNoteResult
  onSelectionChange?: (hasSelection: boolean) => void
  getWikiLinkSuggestions?: () => WikiLinkSuggestion[]
  /**
   * 正文源码模式。false（默认）= 即时预览，true = 纯 Markdown 源码。
   *
   * 只切换呈现层：走 startSourceMode 而不是直接改设置，因为切换前要把表格单元格 /
   * 公式块这类「局部草稿」显式落定，不能让它们在装饰被拆掉时静默消失。
   */
  sourceMode?: boolean
  readOnly?: boolean
  storageKey?: string
  /** 打开笔记时已知的远端修订号。异步附件回写前核对，避免写到已被同步改写的版本上。 */
  revision?: string
  value: string
}

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor({ sessionKey, revision, onHistoryChange, onEditingTargetChange, onFormatStateChange, onLinkMenu, onPasteError, compact = false, getWikiLinkSuggestions, onChange, onCursorChange, onInsertFiles, onLoadWikiNote, onOpenWikiLink, onResolveAsset, onResolveWikiNote, onSelectionChange, readOnly = false, sourceMode = false, storageKey, value }, ref) {
    const hostRef = useRef<HTMLDivElement | null>(null)
    const controlRef = useRef<EditorControl | null>(null)
    useEffect(() => {
      const host = hostRef.current
      const composing = new Set<EventTarget>()
      const start = (event: Event) => { if (event.target) composing.add(event.target) }
      const end = (event: Event) => { if (event.target) composing.delete(event.target) }
      host?.addEventListener("compositionstart", start, true)
      host?.addEventListener("compositionend", end, true)
      const unregister = registerSavePreparation((reason) => {
        const view = controlRef.current?.getView()
        if (!view || view.state.readOnly) return
        for (const target of composing) if (target instanceof Node && !target.isConnected) composing.delete(target)
        if (view.composing || composing.size) {
          if (reason === "close") throw new Error("请先确认输入法候选词，再关闭窗口")
          return
        }
        if (reason === "close" && hasUnpersistedBlockDraft(view)) throw new Error("局部草稿尚未成功保存在本机，请先保存或复制草稿再关闭")
        // 复杂块保留独立草稿和取消语义；表格单元格的已确认输入应在退后台前写回正文。
        flushSync(() => activeTableEdit(view)?.commit())
      })
      return () => {
        unregister()
        host?.removeEventListener("compositionstart", start, true)
        host?.removeEventListener("compositionend", end, true)
      }
    }, [])
    const historyOwner = useMemo(() => ({}), [sessionKey, storageKey, readOnly, compact])
    const historyOwnerRef = useRef(historyOwner)
    historyOwnerRef.current = historyOwner
    const tableHistory = useMemo(() => new TableHistoryController(() => controlRef.current, () => historyOwnerRef.current), [])
    useLayoutEffect(() => () => tableHistory.cancel(), [historyOwner, tableHistory])
    useLayoutEffect(() => {
      const host = hostRef.current
      if (!host) return
      const runHistory = (event: InputEvent | KeyboardEvent, forward: boolean) => {
        const view = controlRef.current?.getView()
        if (!view || !(event.target instanceof HTMLElement)) return
        if (event.isComposing || controlRef.current?.isComposing() || event instanceof KeyboardEvent && event.keyCode === 229) {
          // 正文的默认历史处理器也监听 beforeinput。候选未确认时不要让它撤销前一次输入，
          // 单元格与图片表单仍由各自的原生输入框处理。
          if (event.target === view.contentDOM) event.stopPropagation()
          return
        }
        if (view.state.readOnly || !event.target.closest(".cm-md-table-cell-input")) return
        // 单元格 textarea 的原生历史在 Tab 提交后就断了；系统撤销与快捷键必须和工具栏走同一份正文历史。
        event.preventDefault()
        event.stopPropagation()
        tableHistory.run(forward)
      }
      const keydown = (event: KeyboardEvent) => {
        if (event.altKey || !(event.metaKey || event.ctrlKey)) return
        const key = event.key.toLowerCase()
        if (key === "z" || key === "y") runHistory(event, key === "y" || event.shiftKey)
      }
      const beforeinput = (event: InputEvent) => {
        // iOS 系统撤销可能只发 beforeinput、不发键盘事件；中文候选词期间仍交给输入法。
        if (event.inputType === "historyUndo" || event.inputType === "historyRedo") runHistory(event, event.inputType === "historyRedo")
      }
      host.addEventListener("keydown", keydown, true)
      host.addEventListener("beforeinput", beforeinput, true)
      return () => {
        host.removeEventListener("keydown", keydown, true)
        host.removeEventListener("beforeinput", beforeinput, true)
      }
    }, [tableHistory])
    const sessionKeyRef = useRef(sessionKey)
    sessionKeyRef.current = sessionKey
    // 上一次渲染看到的 sessionKey。判定「用户确实切走了」必须跟它比：
    // sessionKeyRef 在渲染期就已被赋成新值，拿它自比恒为真，会让每次同笔记回写都被当成切走。
    const previousSessionKeyRef = useRef(sessionKey)
    // 编辑器发出用户正文后，下一次同会话、同内容的 value 才是受控 echo。
    // 凭证只消费一次并绑定 sessionKey，避免另一篇笔记或历史版本恰好内容相同而误命中。
    const pendingEchoRef = useRef<{ doc: string; sessionKey: string } | null>(null)
    // 下面几个 ref 供 effect 与异步回调读取最新值：写进依赖会让每次渲染都重挂编辑器。
    const onChangeRef = useRef(onChange)
    onChangeRef.current = onChange
    const onEditingTargetChangeRef = useRef(onEditingTargetChange)
    onEditingTargetChangeRef.current = onEditingTargetChange
    const storageKeyRef = useRef(storageKey)
    storageKeyRef.current = storageKey
    // 异步附件回写前核对：上传期间被同步合并过就不能按旧偏移落笔。
    const revisionRef = useRef(revision)
    revisionRef.current = revision
    const insertionMarks = useRef(new Set<InsertionMark>())
    // 交回队列等重试的令牌。放 ref 而不是 state：占位随每次文档变化映射位置，
    // 存进 state 会让正文每敲一个字都重渲染整个编辑器。
    const pendingSlots = useRef<SlotRegistry>(new WeakMap())
    const pasteHistory = useRef(new WeakMap<readonly AttachmentQueueSlotInput[], ImagePaste>())
    // ⌘/Ctrl+⇧+V 按下后置位，交给紧随其后的 paste 事件消费；keyup 时仍未消费则主动读剪贴板。
    const plainPastePendingRef = useRef(false)
    const [theme, setTheme] = useState<"dark" | "light">(() => document.documentElement.classList.contains("dark") ? "dark" : "light")
    useEffect(() => {
      const observer = new MutationObserver(() => setTheme(document.documentElement.classList.contains("dark") ? "dark" : "light"))
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
      return () => observer.disconnect()
    }, [])

    // 调用方传入的回调多为内联函数。它们只被扩展里的闭包读取，
    // 放进 ref 后 props 变化不会改变扩展引用，也就不会触发整体重配置。
    const handlers = useRef({ getWikiLinkSuggestions, onCursorChange, onFormatStateChange, onInsertFiles, onLinkMenu, onLoadWikiNote, onOpenWikiLink, onPasteError, onResolveAsset, onResolveWikiNote, onSelectionChange, onHistoryChange })
    useEffect(() => {
      handlers.current = { getWikiLinkSuggestions, onCursorChange, onFormatStateChange, onInsertFiles, onLinkMenu, onLoadWikiNote, onOpenWikiLink, onPasteError, onResolveAsset, onResolveWikiNote, onSelectionChange, onHistoryChange }
    })

    // 编辑器所在区域被卸载 / 隐藏时要撤回选区状态，
    // 否则切回来时选区操作条会带着上一次的选区状态出现。
    useEffect(() => () => handlers.current.onSelectionChange?.(false), [])

    useEffect(() => {
      const iosDevice = /iPad|iPhone|iPod/i.test(navigator.userAgent)
        || (/MacIntel/i.test(navigator.platform) && navigator.maxTouchPoints > 1)
      if (!compact || !iosDevice) return
      const host = hostRef.current
      return host ? installTextareaDrawnCaret(host) : undefined
    }, [compact])

    // 键盘升起会把可视区压掉一半，此前落在下半屏的光标就藏到了键盘后面。
    // useKeyboardInset 也在 rAF 写布局，子组件监听可能先执行；同一帧滚文末会被旧的
    // 最大 scrollTop 截断。跨过布局写入帧再量，避免必须再输入一个字光标才露出来。
    // 监听器只随 compact 变化增删一次，绝不在每次渲染时重复注册——
    // 重复注册的 resize 监听会让每次键盘升降叠加一次滚动补偿，手机上表现为页面不断下移。
    useEffect(() => {
      const viewport = window.visualViewport
      if (!compact || !viewport) return
      let frame = 0
      const follow = () => {
        frame = 0
        const focused = document.activeElement
        if (focused instanceof HTMLElement && host?.contains(focused) && focused.closest(".cm-md-image-tools")) {
          scrollElementIntoVisibleBand(focused)
          return
        }
        const control = controlRef.current
        if (control?.hasFocus()) scrollCursorIntoView(control.getView())
      }
      const schedule = () => {
        if (frame) return
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(follow)
        })
      }
      viewport.addEventListener("resize", schedule)
      // 此 effect 先于 EditorControl 的创建执行，所以监听已挂载的宿主，不能捕获空的 controlRef。
      const host = hostRef.current
      const scroller = host?.closest('[data-slot="scroll-area-viewport"]')
      // iOS 的 focus 和原生键盘动画不保证与 visualViewport 同步；再以实际容器
      // 尺寸变化为准补一次校正，不监听滚动本身，避免用户手动阅读时被拉回光标。
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule)
      if (scroller) observer?.observe(scroller)
      host?.addEventListener("focusin", schedule)
      return () => {
        if (frame) cancelAnimationFrame(frame)
        viewport.removeEventListener("resize", schedule)
        observer?.disconnect()
        host?.removeEventListener("focusin", schedule)
      }
    }, [compact])

    // 固定扩展：语言与选区渲染等不随设置变化的基座。
    // 每次挂载只算一次，EditorView 的整个生命周期里引用不变。
    const languageExtensions = useMemo<Extension>(() => [
      // GFM 基座：表格、删除线与任务列表才能进入语法树，供语法高亮与即时渲染装饰使用。
      // codeLanguages 让围栏代码块按 info 字符串套用对应语言的高亮，与阅读态保持一致；
      // 各语言由官方的 language-data 按需动态加载，不写代码块的笔记不会为此付出代价。
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      selectionRenderingExtensions(),
      EditorView.lineWrapping,
    ], [])

    // 平台扩展：桌面与移动的差异集中在链接点按与滚动跟随，随 compact 经 Compartment 重配置。
    const buildPlatformExtensions = useCallback(({ settings }: EditorExtensionContext): Extension => [
      EditorView.scrollHandler.of((view, range, options) => {
        const viewport = view.dom.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
        if (!viewport) return false
        // scrollHandler 发生在 CodeMirror 更新布局期间。等测量阶段再读取坐标，
        // 写入阶段只滚动外层视口，同一轮只处理最后一个定位请求。
        const doc = view.state.doc
        view.requestMeasure({
          key: viewport,
          read() {
            if (view.state.doc !== doc || !viewport.isConnected) return 0
            // 正文使用外层 ScrollArea，默认 CodeMirror 滚动无法定位屏外命中。
            const { top, bottom } = cursorRectAt(view, range)
            const visible = viewport.getBoundingClientRect()
            // 手机上键盘之上有格式栏/选区条压底，固定边距会把文末行留在条子后面。
            const bottomMargin = settings.platform === "mobile" ? 24 + bottomOverlayHeight(view.dom) : 24
            let delta = 0
            if (options.y === "start") delta = top - visible.top - options.yMargin
            else if (options.y === "end") delta = bottom - visible.bottom + options.yMargin
            else if (options.y === "center") delta = (top + bottom - visible.top - visible.bottom) / 2
            else if (top < visible.top + 24) delta = top - visible.top - 24
            else if (bottom > visible.bottom - bottomMargin) delta = bottom - visible.bottom + bottomMargin
            return delta
          },
          write(delta) {
            if (delta) viewport.scrollTop += delta
          },
        })
        return true
      }),
    ], [])

    // 实时预览与表格编辑拆成两个 Compartment 的工厂：两者开关互不影响。
    // 选项里的回调全部经 handlers 中转，平台与只读一律从 settings 读——
    // 工厂因此不依赖任何易变的 props，平台切换只走 reconfigure，不重建 EditorView。
    //
    // 源码模式就是这两个开关同时关掉：正文装饰与表格网格一起消失，语法高亮与文本编辑
    // （两者都来自 languageExtensions 与 behaviorExtensions，不在这些 Compartment 里）
    // 原样保留。因此切换只是一次 reconfigure，不重建 EditorView、不动文档、不清撤销栈。
    const buildLivePreviewExtensions = useCallback(({ settings }: EditorExtensionContext): Extension => settings.livePreview
      ? [markdownLivePreviewBase(livePreviewOptionsFor(settings, handlers, settings.platform)), keymap.of([{ key: "End", run: movePastHiddenLineEnd }])]
      : [lineNumbers(), foldGutter()], [])

    const buildTableEditingExtensions = useCallback(({ settings }: EditorExtensionContext): Extension => settings.tableEditing
      ? markdownTableEditing()
      : [], [])

    // 行为扩展：输入增强、补全、剪贴板与滚动转发。
    // 这部分必须能访问 EditorControl 实例（事件外发、命令入口），因此由 control 反向注入。
    const buildBehaviorExtensions = useCallback((control: EditorControl): Extension => [
      codeFolding(),
      chapterFolding,
      editorSearchState,
      tableSearchHighlights,
      slashCompletion,
      // 列表 / 引用回车续写、结构行 Tab 缩进、选中文字敲 * ` ~ 即包裹。
      markdownInputEnhancements(),
      // 撤销、重做都带回同一批次标识。两次粘贴即使文字完全相同，也不能相互认领图片。
      invertedEffects.of(tr => tr.effects.filter(effect => effect.is(imagePasteToken))),
      wikiLinkCompletion(() => handlers.current.getWikiLinkSuggestions?.() ?? []),
      EditorView.updateListener.of((update) => {
        // 替换占位时为重建历史暂时退回粘贴前。其他排队中的附件只映射净变化，避免书签折叠。
        const replacement = update.transactions[1]?.annotation(imageSlotReplacement)
        const transactions = replacement
          ? [update.startState.update({ changes: replacement, userEvent: "input.attachment", filter: false })]
          : update.transactions
        let replay: PasteToken["replay"]
        if (update.docChanged) for (const tr of transactions) {
          for (const effect of tr.effects) {
            if (!effect.is(imagePasteToken)) continue
            const token = effect.value
            token.undone = tr.isUserEvent("undo")
            if (tr.isUserEvent("redo") && token.replay) {
              replay = token.replay
              token.replay = undefined
            }
          }
          if (!tr.docChanged) continue
          for (const mark of insertionMarks.current) {
            // 同一个视图会复用给其他笔记。旧笔记的偏移不能套用到新笔记的事务上，
            // 否则越界会中断下面的 notifyViewUpdate，连新笔记刚打的字也无法保存。
            if (!mark.ownsDocument()) continue
            if (!mark.doc?.eq(tr.startState.doc)) {
              mark.doc = null
              insertionMarks.current.delete(mark)
              continue
            }
            mark.doc = tr.newDoc
            // 同一光标处，排队在前的附件先落笔，后来键入的文字留在图片后面。
            // 空选区的两端必须同向映射，否则第二张图完成时会把光标留在两图之间。
            const caret = mark.anchor !== undefined && mark.anchor === mark.head
            const side = caret && tr.isUserEvent("input") && !tr.isUserEvent("input.attachment") ? -1 : 1
            mark.from = tr.changes.mapPos(mark.from, side)
            mark.to = Math.max(mark.from, tr.changes.mapPos(mark.to, -1))
            if (mark.anchor !== undefined) mark.anchor = tr.changes.mapPos(mark.anchor, side)
            if (mark.head !== undefined) mark.head = tr.changes.mapPos(mark.head, caret ? side : -1)
          }
        }
        // 重做已经结束写入的粘贴时，只把最终结果通知宿主。
        if (replay?.(update.view)) return
        // 会话快照（撤销历史、选区、滚动）统一由 control 负责，事件外发也在其中判定文档身份。
        control.notifyViewUpdate(update)
        if (update.docChanged) handlers.current.onHistoryChange?.(undoDepth(update.state) > 0, redoDepth(update.state) > 0)
        if (!update.selectionSet && !update.docChanged) return
        const position = update.state.selection.main.head
        const line = update.state.doc.lineAt(position)
        handlers.current.onCursorChange?.(line.number, position - line.from + 1)
        // 工具栏高亮跟随光标与选区；表格单元格编辑时由单元格自己的汇报接管。
        if (!activeTableEdit(update.view)) handlers.current.onFormatStateChange?.(detectFormatState(update.state))
        // 打字打到可视区边缘、或光标跳到远处时同样要跟过去，否则又落到键盘后面。
        if (control.getSettings().platform === "mobile" && update.view.hasFocus && !update.transactions.some((tr) => tr.scrollIntoView)) {
          scrollCursorIntoView(update.view)
        }
      }),
      // 行右侧空白落到本行行尾（详见 blankLineEndAt）。用 mouseSelectionStyle 而不是
      // mousedown 处理器：它只替换落点计算，Shift 扩选与多选仍由 CodeMirror 原生驱动。
      EditorView.mouseSelectionStyle.of((view, event) => {
        // 双击选词、三击选段另有语义，不在这里改。
        if (event.detail > 1) return null
        const end = blankLineEndAt(view, event)
        if (end === null) return null
        let anchor = end
        return {
          get(curEvent) {
            // 没有真正拖动（含「已有选区时按下再抬起」这类 CodeMirror 会到 mouseup 才取落点的情况）：
            // 落点就是按下处那一行的行尾，不再重新做坐标映射，否则又会落回相邻行。
            const moved = Math.abs(curEvent.clientX - event.clientX) > 2
              || Math.abs(curEvent.clientY - event.clientY) > 2
            if (!moved) return EditorSelection.single(anchor)
            // 从空白处拖选：以按下处的行尾为锚点，另一端仍用 CodeMirror 的坐标映射，
            // 这样空白区起手也能正常拉出选区，不会把拖动整段钉死在行尾。
            const cur = view.posAndSideAtCoords({ x: curEvent.clientX, y: curEvent.clientY }, false)
            if (!cur || cur.pos === anchor) return EditorSelection.single(anchor)
            return EditorSelection.single(anchor, cur.pos)
          },
          update(update) {
            if (update.docChanged) anchor = update.changes.mapPos(anchor, -1)
          },
        }
      }),
      EditorView.domEventHandlers({
        copy(event, view) {
          if (isEditableFormControl(event.target)) return false
          if (!hasEditorClipboardContext(view)) return false
          const selected = selectedMarkdownRanges(view)
          if (selected.length === 0) return false
          if (!writeClipboardEventText(event, selected.map((range) => range.text).join("\n"))) return false
          event.preventDefault()
          return true
        },
        cut(event, view) {
          if (isEditableFormControl(event.target) || view.state.readOnly) return false
          if (!hasEditorClipboardContext(view)) return false
          const selected = selectedMarkdownRanges(view)
          if (selected.length === 0) return false
          // 原生 cut 只有先写入剪贴板才允许删除；写入失败时吞掉事件，避免默认路径删掉但没复制成功。
          if (!writeClipboardEventText(event, selected.map((range) => range.text).join("\n"))) {
            event.preventDefault()
            return true
          }
          event.preventDefault()
          view.dispatch({
            changes: selected.map((range) => ({ from: range.from, to: range.to })),
            selection: { anchor: selected[0].from },
            userEvent: "delete.cut",
          })
          return true
        },
        // CodeMirror 的选区不随失焦清空：点走标题输入框后选区高亮已经没了，
        // 选区操作条却会继续占着底部，所以焦点变化时同步汇报一次。
        blur() {
          handlers.current.onSelectionChange?.(false)
          return false
        },
        focus(_event, view) {
          handlers.current.onSelectionChange?.(!view.state.selection.main.empty)
          return false
        },
        // 正文以表格结尾时，点最后一块下方的空白本该在表格后面接着写，
        // 但紧邻表格的那一行会被 Markdown 并进表格，先补出空行再落光标。
        // 其余情况交给 CodeMirror 自己定位，拖选等原生行为保持不变。
        mousedown(event, view) {
          if (event.button === 2 && !isEditableFormControl(event.target)) {
            const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
            if (position !== null && view.state.selection.ranges.some((range) => !range.empty && position >= range.from && position <= range.to)) {
              // 只读正文的 DOM 未必保留原生选区；右键命中已有正文选区时不能让浏览器先折叠它。
              event.preventDefault()
              return true
            }
          }
          if (event.button !== 0 || event.shiftKey || event.target !== view.contentDOM) return false
          if (view.state.readOnly) return false
          const lastBlock = view.lineBlockAt(view.state.doc.length)
          if (event.clientY <= view.documentTop + lastBlock.bottom) return false
          const separator = paragraphSeparatorAtEnd(view.state)
          if (!separator) return false
          event.preventDefault()
          const end = view.state.doc.length
          view.dispatch({
            changes: { from: end, insert: separator },
            scrollIntoView: true,
            selection: { anchor: end + separator.length },
          })
          view.focus()
          return true
        },
        drop(event, view) {
          const onInsertFiles = handlers.current.onInsertFiles
          const files = collectClipboardFiles(event.dataTransfer)
          if (!onInsertFiles || control.getSettings().readOnly || files.length === 0) return false
          event.preventDefault()
          // 附件落在拖放指向的位置（与 CodeMirror dropCursor 的指示一致），不用旧光标。
          const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false)
          onInsertFiles(files, position ?? undefined)
          return true
        },
        paste(event, view) {
          const clipboard = readClipboardEvent(event.clipboardData)
          const text = clipboard.text
          // ⌘/Ctrl+⇧+V 的那一次粘贴：剪贴板里现成的 text/plain 就是结果，
          // 既不转 HTML，也不做链接包裹与附件插入，因此放在所有分支之前。
          if (plainPastePendingRef.current) {
            plainPastePendingRef.current = false
            // 输入框（如表格单元格）本来就只接受纯文本，交回原生即可。
            if (isEditableFormControl(event.target) || view.state.readOnly) return false
            event.preventDefault()
            if (!text) {
              handlers.current.onPasteError?.("剪贴板里没有纯文本内容")
              return true
            }
            insertClipboardText(view, text)
            return true
          }
          const onInsertFiles = handlers.current.onInsertFiles
          const files = clipboard.files
          // macOS WebView 的 paste 事件可能完全不暴露图片；仅在事件确实为空时才显式读原生剪贴板，
          // 普通文字粘贴不会触发权限调用。异步结果会在落笔前核验原文、选区和编辑器实例。
          if (!control.getSettings().readOnly && !text && !clipboard.html && !files.length && onInsertFiles) {
            event.preventDefault()
            const pasteSessionKey = sessionKeyRef.current
            const pasteState = view.state
            const owner = historyOwnerRef.current
            void pasteClipboardAtSnapshot(
              view,
              onInsertFiles,
              handlers.current.onPasteError,
              () => controlRef.current === control
                && sessionKeyRef.current === pasteSessionKey
                && owner === historyOwnerRef.current
                && !control.isComposing()
                && !activeTableEdit(view)
                && handlers.current.onInsertFiles === onInsertFiles
                && view.dom.isConnected
                && !view.state.readOnly
                && view.state.doc === pasteState.doc
                && view.state.selection.eq(pasteState.selection),
            )
            return true
          }
          // 代码粘贴保持字面意思；只有图片时拦住默认粘贴，避免空内容替换选中的代码。
          if (!control.getSettings().readOnly && shouldPasteAsPlainText(view.state)) {
            if (files.length && files.every((file) => file.type.startsWith("image/"))
                && (!text || isImageClipboardWithIncidentalName(files, text, clipboard.html))) {
              event.preventDefault()
              handlers.current.onPasteError?.(CODE_IMAGE_HINT)
              return true
            }
            return false
          }
          // 选中文字时粘一个链接，直接包成 [选中文字](URL)。
          if (text && !control.getSettings().readOnly && wrapSelectionAsLink(view, text)) {
            event.preventDefault()
            return true
          }
          // 截图与图片文件的剪贴板不带纯文本；Excel 等来源同时带文本时仍按普通粘贴处理。
          if (files.length > 0 && ((!text && !clipboard.html) || isImageClipboardWithIncidentalName(files, text, clipboard.html))) {
            if (control.getSettings().readOnly) return false
            event.preventDefault()
            pasteFiles(files, onInsertFiles, handlers.current.onPasteError)
            return true
          }
          // 网页/Office 的混合剪贴板继续进入 HTML 转 Markdown；其中附带的资源文件不是用户要插入的附件。
          // 富文本（网页 / Word / Excel）粘贴：HTML 转成 Markdown 后插入；
          // 转换失败或没有可用结构时返回 null，走原生纯文本粘贴，内容不丢。
          if (!control.getSettings().readOnly) {
            const html = clipboard.html
            // HTML 里带 <img>、同时又给了真实图片文件（Word / 飞书 / 浏览器复制富文本常见）：
            // 两条路都走会得到两张图，只走文件又会丢掉周围的文字与表格结构。
            // 因此 HTML 里的图片渲染成占位，真正的正文引用交给附件队列，一次粘贴只产生一份图片。
            // 覆盖判定必须逐图做（见 createClipboardImageCoverage）：剪贴板只给了一个文件却有两张
            // 导入不了的图时，只有那一张被补上，另一张得留住占位。
            const imagesCoveredByFiles = shouldInsertClipboardImageFiles(html, files)
            const imageFiles = imagesCoveredByFiles ? files.filter((file) => file.type.startsWith("image/")) : []
            // 图片在正文里的位置由转换器一并报出（偏移 + 占位文字）。绝不在插入之后
            // 到正文里搜这段文字：用户可能同时改了正文，搜出来的可能是别人写的那一份。
            const placeholders: HtmlImagePlaceholder[] = []
            const markdown = html
              ? htmlToMarkdown(html, {
                imageCoveredByFile: onInsertFiles ? createClipboardImageCoverage(html, files) : undefined,
                onImagePlaceholder: (placeholder) => placeholders.push(placeholder),
              })
              : null
            if (markdown || (imagesCoveredByFiles && imageFiles.length > 0)) {
              // 阻止默认粘贴必须与「文件是否入队」一起决定：HTML 只剩图片节点时转换结果可能为
              // null，此时若提前 return false，文件不会入队、默认粘贴也照常发生，图片和占位一起消失。
              event.preventDefault()
              if (!markdown) {
                // 转换没有产出文字，只剩要交给附件队列的图片文件。
                pasteFiles(imageFiles, onInsertFiles, handlers.current.onPasteError)
                return true
              }
              const range = view.state.selection.main
              const token: PasteToken = { undone: false }
              const beforePaste = view.state.doc
              const insertFrom = range.from
              let insert = ""
              // 行内片段（单个加粗词、链接等）原位插入，不拆当前段落。
              // 块级结构（标题/列表/表格等）必须落在独立行上：插入点两侧不在行边界时补空行，
              // 否则表格尾行会和后面的文字粘成一行，被表格语法吞掉（内容看似丢失）。
              if (isInlineMarkdownFragment(markdown)) {
                insert = markdown
              } else {
                const doc = view.state.doc
                const prevChar = range.from > 0 ? doc.sliceString(range.from - 1, range.from) : "\n"
                const prevPrevChar = range.from > 1 ? doc.sliceString(range.from - 2, range.from - 1) : "\n"
                const nextChar = range.to < doc.length ? doc.sliceString(range.to, range.to + 1) : "\n"
                const nextNextChar = range.to + 1 < doc.length ? doc.sliceString(range.to + 1, range.to + 2) : "\n"
                const prefix = prevChar === "\n" ? (prevPrevChar === "\n" ? "" : "\n") : "\n\n"
                const suffix = nextChar === "\n" ? (nextNextChar === "\n" ? "" : "\n") : "\n\n"
                insert = prefix + markdown + suffix
              }
              view.dispatch({
                changes: { from: range.from, to: range.to, insert },
                effects: placeholders.length ? imagePasteToken.of(token) : undefined,
                // 光标落在插入内容之后（含补的空行），后续输入不会粘进表格/标题行。
                selection: { anchor: range.from + insert.length },
                scrollIntoView: true,
                userEvent: "input.paste",
              })
              // 占位已在正文里，图片本体随后由附件队列写入并**原位替换**它。
              // 队列是异步的，这里只负责把这一批连同各自的位置交给宿主，不等待结果。
              if (imagesCoveredByFiles && handlers.current.onInsertFiles) {
                // 偏移是相对转换结果算的；正文里前面还可能有补出来的空行，必须一并加上。
                const base = insertFrom + insert.indexOf(markdown)
                const slots: AttachmentQueueSlotInput[] = new Array(imageFiles.length).fill(null)
                for (const placeholder of placeholders) {
                  const slot = { from: base + placeholder.offset, text: placeholder.text }
                  if (!placeholdersConflict(slots, placeholder.fileIndex, slot)) slots[placeholder.fileIndex] = slot
                }
                const paste = { before: beforePaste, after: view.state.doc, token }
                pasteHistory.current.set(slots, paste)
                const accepted = handlers.current.onInsertFiles(imageFiles, undefined, { slots })
                // 宿主不受理（只读、库不支持写附件）：立刻把占位还原成「无法导入」说明，
                // 否则正文里会留下一句没有后续的「图片写入中…」。
                if (accepted === false) restoreImagePlaceholders(view, slots, paste)
              }
              return true
            }
          }
          return false
        },
        // ⌘/Ctrl+⇧+V 在本机 Chrome 上不派发 paste 事件（macOS 的「粘贴并匹配样式」是
        // ⌥⇧⌘V，⌘⇧V 根本不是粘贴命令），只设标记会让快捷键彻底失效。paste 事件总在
        // keyup 之前到达，所以 keyup 时标记仍在，就说明这次没有 paste 可取，改为主动读
        // 剪贴板。这条路径需要权限，但此时它是唯一出路。
        keyup(event, view) {
          if (!plainPastePendingRef.current) return false
          if (event.key.toLocaleLowerCase() !== "v") return false
          plainPastePendingRef.current = false
          if (view.state.readOnly) return false
          void pastePlainTextAtSnapshot(view, (message) => handlers.current.onPasteError?.(message), () => controlRef.current === control && view.dom.isConnected)
          return false
        },
        keydown(event, view) {
          // 标记只服务于紧随 ⌘⇧V 的那一次粘贴，任何新按键都说明那一趟已经结束。
          // 必须放在最前面（含无修饰键的按键）：否则标记会一直挂着，被后来的普通粘贴误消费。
          plainPastePendingRef.current = false
          if (control.isComposing() || event.isComposing || event.keyCode === 229 || !(event.metaKey || event.ctrlKey)) return false
          const key = event.key.toLocaleLowerCase()
          // ⌘/Ctrl+⇧+V：粘贴为纯文本。网页/Office 的富文本剪贴板默认会被转成 Markdown，
          // 想原样保留一段带 * 或列表符号的文字时没有别的入口。macOS 的「粘贴并匹配样式」
          // ⌥⇧⌘V 语义相同，一并接管。
          //
          // 这里刻意不 preventDefault：实测在本机 Chrome 上拦掉按键后 paste 事件根本不会
          // 派发，剪贴板里现成的 text/plain 就白白浪费，还得额外申请读取权限。改为只留一个
          // 一次性标记，由下面的 paste 处理器取用 event.clipboardData；没有 paste 事件的
          // 平台（macOS 的 ⌘⇧V 不是粘贴命令）由 keyup 兜底主动读取。
          // 判断放在 altKey 之前：⌥⇧⌘V 是 macOS 原生的同义快捷键。
          if (key === "v" && event.shiftKey) {
            if (view.state.readOnly) return false
            plainPastePendingRef.current = true
            return false
          }
          if (!event.altKey && key === "s") {
            // 文档变化已实时进入本地工作副本；拦截浏览器“保存网页”即可避免误操作。
            event.preventDefault()
            return true
          }
          if (view.state.readOnly) return false
          // 桌面端把 ⌘/Ctrl+K 留给全局搜索。按住 Option 时 key 可能变成符号，兼看物理键。
          const linkShortcut = control.getSettings().platform === "mobile"
            ? !event.altKey && key === "k"
            : event.altKey && (key === "k" || event.code === "KeyK")
          if (linkShortcut && !event.shiftKey) {
            event.preventDefault()
            if (event.repeat) return true
            // 光标没有选区、正落在已有链接文字里时改地址，而不是在原文字中间插一段新链接。
            if (focusExistingLinkUrl(view)) return true
            // 选中文字则作为链接文案，否则用占位文案；两种情况都把 https:// 选中，方便直接粘地址。
            const range = view.state.selection.main
            const label = view.state.sliceDoc(range.from, range.to) || "链接文字"
            const inserted = `[${label}](https://)`
            const urlFrom = range.from + label.length + 3
            view.dispatch({
              changes: { from: range.from, to: range.to, insert: inserted },
              selection: { anchor: urlFrom, head: urlFrom + 8 },
              scrollIntoView: true,
            })
            view.focus()
            return true
          }
          if (event.altKey || (key !== "b" && key !== "i")) return false
          event.preventDefault()
          return toggleInlineMark(view, key === "b" ? "strong" : "emphasis", key === "b" ? "加粗文字" : "斜体文字")
        },
      }),
    ], [])

    // 唯一一次创建 EditorView。此后只读、主题、平台与预览开关都走 reconfigure，
    // 切换笔记走 updateDocument——视图实例在组件挂载期间保持不变。
    //
    // 依赖刻意留空：初始值经 ref 读取，后续的正文与设置变化由各自的 effect 推进视图。
    // 若把 value 放进依赖，React 会在正文变化的每次渲染上重建编辑器，正是要消除的行为。
    const initialRef = useRef({ sessionKey, revision, value, readOnly, compact, storageKey, settings: null as EditorSettings | null })
    initialRef.current.settings = {
      assetScope: sessionKey ?? storageKey,
      livePreview: !sourceMode,
      placeholder: "开始记录你的想法…",
      platform: compact ? "mobile" : "desktop",
      readOnly,
      tableEditing: !sourceMode,
      theme,
    }
    useEffect(() => {
      const host = hostRef.current
      if (!host) return
      const initial = initialRef.current
      const control = new EditorControl({
        buildBehaviorExtensions,
        doc: initial.value,
        identity: { noteId: initial.storageKey ?? "note", revision: initial.revision, sessionKey: initial.sessionKey ?? "" },
        languageExtensions,
        livePreviewExtensions: buildLivePreviewExtensions,
        parent: host,
        platformExtensions: buildPlatformExtensions,
        sessionFields,
        sessionStore: editorSessionStore,
        settings: initial.settings!,
        tableEditingExtensions: buildTableEditingExtensions,
      })
      controlRef.current = control
      const reportRichDraft = () => {
        const view = control.getView()
        const draft = hasOpenRichDraft(view)
        handlers.current.onHistoryChange?.(undoDepth(view.state) > 0 || draft, !draft && redoDepth(view.state) > 0)
      }
      host.addEventListener(RICH_DRAFT_CHANGE_EVENT, reportRichDraft)
      // 选区、历史与光标位置统一由事件驱动：宿主不再需要在每次渲染里比对编辑器状态。
      const disposers = [
        control.on("selectionChange", (event) => {
          if (controlRef.current !== control) return
          handlers.current.onSelectionChange?.(event.hasSelection)
        }),
        control.on("documentChange", (event) => {
          if (controlRef.current !== control) return
          if (event.external) return
          // 必须在调用宿主前登记：即使宿主同步刷新受控 value，也能识别这次回传。
          pendingEchoRef.current = { doc: event.doc, sessionKey: event.identity.sessionKey }
          // 第二参数沿用 @uiw/react-codemirror 的 onChange(value, viewUpdate) 签名。
          onChangeRef.current(event.doc, event.update)
        }),
        // 切换会话走 setState，绕过 updateListener：这里补发一次历史/光标/格式/选区，
        // 让撤销按钮、行号与格式高亮在切换后立即落到目标笔记，不等下一次用户输入。
        control.on("sessionChange", () => {
          if (controlRef.current !== control) return
          const view = control.getView()
          const state = view.state
          handlers.current.onHistoryChange?.(undoDepth(state) > 0, redoDepth(state) > 0)
          handlers.current.onSelectionChange?.(!state.selection.main.empty)
          onEditingTargetChangeRef.current?.(false)
          const selection = state.selection.main
          const line = state.doc.lineAt(selection.head)
          handlers.current.onCursorChange?.(line.number, selection.head - line.from + 1)
          handlers.current.onFormatStateChange?.(detectFormatState(state))
        }),
        control.on("focusChange", (event) => {
          if (controlRef.current !== control || event.focused) return
          onEditingTargetChangeRef.current?.(Boolean(activeTableEdit(control.getView())))
        }),
      ]
      // 初次挂载也要把历史按钮状态摆正，此时还没有任何事务可监听。
      handlers.current.onHistoryChange?.(undoDepth(control.getState()) > 0, redoDepth(control.getState()) > 0)
      return () => {
        host.removeEventListener(RICH_DRAFT_CHANGE_EVENT, reportRichDraft)
        for (const dispose of disposers) dispose()
        tableHistory.cancel()
        controlRef.current = null
        control.destroy()
      }
    }, [buildBehaviorExtensions, buildLivePreviewExtensions, buildPlatformExtensions, buildTableEditingExtensions, languageExtensions])

    // 正文与身份变化：切换笔记在这里变成一次受控事务，不再经 React key 重建组件。
    //
    // 用 useLayoutEffect 而非 useEffect：普通 effect 在浏览器绘制之后才跑，React 提交新笔记的
    // UI 后、effect 更新 EditorView 前，浏览器可能先绘制一次旧正文，用户会看到旧笔记闪现。
    // layout effect 在 DOM 变更后、浏览器绘制前同步执行，正文切换因此落在同一帧内。
    const switching = previousSessionKeyRef.current !== sessionKey
    useLayoutEffect(() => {
      const control = controlRef.current
      if (!control) return
      const currentSessionKey = sessionKey ?? ""
      const pendingEcho = pendingEchoRef.current
      const echo = !switching
        && pendingEcho?.sessionKey === currentSessionKey
        && pendingEcho.doc === value
      control.updateDocument(value, {
        noteId: storageKey ?? "note",
        revision,
        sessionKey: currentSessionKey,
      }, {
        // 用户已经明确切走（本次的 sessionKey 与上次渲染不同）：组合态不能拦住新笔记的正文。
        // 同一篇笔记的外部回写不置位，由 control 挂起到 compositionend，不打断正在拼的中文。
        forceSwitch: switching,
        // 区分「切换」与「受控回写」。切换瞬间 value 可能还是上一篇（尚未就绪），
        // 必须按切换路径落空占位，不能当成旧正文的外部回写；同笔记只有命中一次性凭证
        // 才是 echo，其余均为 external（远端合并 / 版本恢复 / 重新加载）。
        origin: switching ? "switch" : echo ? "echo" : "external",
        settings: {
          assetScope: sessionKey ?? storageKey,
          platform: compact ? "mobile" : "desktop",
          readOnly,
        },
      })
      // echo 只允许消费一次；切换或外部正文同样会使旧凭证失效，不能跨会话/版本复用。
      pendingEchoRef.current = null
    }, [compact, readOnly, revision, sessionKey, storageKey, switching, value])
    // 同步上次渲染的 sessionKey。放 effect 里推进：layout effect 执行后本次渲染已生效，
    // 下一轮渲染才能据此判定「又切走了」。
    useEffect(() => {
      previousSessionKeyRef.current = sessionKey
    }, [sessionKey])

    // 主题经 Compartment 重配置：切换深色模式不重建视图，焦点与滚动都保持。
    useEffect(() => {
      controlRef.current?.updateSettings({ theme })
    }, [theme])

    // 正文模式（即时预览 ↔ Markdown 源码）经 Compartment 重配置。
    //
    // 三条硬约束都在这里守住：
    // 1. 不动文档。切换只翻两个开关，正文一个字符都不改，撤销历史因此天然保留。
    // 2. 不重建视图。updateSettings 只派发 reconfigure，焦点、IME 状态与滚动容器都不受影响。
    // 3. 不打断输入。组合期间 updateSettings 会把设置挂起到 compositionend
    //    （见 EditorControl.updateSettings），正在拼的候选词不会被拆掉。
    //
    // 切换**前**先把局部草稿落定：表格单元格与公式/mermaid 块的编辑态由装饰 Widget 持有，
    // 关掉实时预览会让这些 Widget 连同它们未提交的草稿一起被回收——那就等于静默丢字。
    // 因此先 commit（写回正文，仍是同一份撤销历史），草稿不是"丢掉"而是"成为正文的一部分"。
    const sourceModeRef = useRef(sourceMode)
    useEffect(() => {
      const control = controlRef.current
      if (!control) return
      if (sourceModeRef.current === sourceMode) return
      sourceModeRef.current = sourceMode
      if (sourceMode) commitLocalDrafts(control.getView())
      control.updateSettings(sourceMode ? SOURCE_MODE_SETTINGS : LIVE_PREVIEW_SETTINGS)
    }, [sourceMode])

    /**
     * 建立一个异步落点：书签位置 + 发起时的笔记身份，落笔时逐项校验。
     *
     * 书签/占位一律由这里创建，身份校验也只写在这一处。零宽书签（拖入、文件选择器）与
     * 占位区间（粘贴）的差别只在 mark 有没有 text：两者对「是不是还是同一篇笔记」要求完全一样，
     * 复制一遍判定迟早会漏掉其中一条，而漏掉的代价是把引用写进别人的笔记。
     */
    function createInsertion(
      input: {
        /** 新粘贴留下的占位：调用方按偏移算好，这里只登记，绝不自己去正文里搜文字。 */
        placeholders?: readonly AttachmentQueueSlotInput[]
        position?: number
        /** 重试：队列交回上次那批失败项的占位令牌，下标与本次要传的文件对齐。 */
        retrySlots?: readonly (AttachmentQueueSlot | null)[]
      },
      ownerSessionKey?: string,
    ): (AttachmentQueueInsertion & BookmarkInsertion) | null {
      // 发起时的那篇笔记若不是本编辑器此刻承载的笔记，就不能取书签：书签是位置 + 偏移映射，
      // 属于当前文档；拿它去代表另一篇笔记的插入点，落笔就会插错地方。
      // 返回 null 让队列走显式降级（追加到原笔记末尾），而不是把引用写进当前笔记。
      if (ownerSessionKey !== undefined && ownerSessionKey !== sessionKeyRef.current) return null
      const view = controlRef.current?.getView()
      if (!view) return null
      const target = activeTableEdit(view)
      const tableEnd = target?.input.closest<HTMLElement>(".cm-md-table-wrap")?.dataset.tableTo
      const oldLength = view.state.doc.length
      target?.commit()
      const range = view.state.selection.main
      const end = tableEnd ? Number(tableEnd) + view.state.doc.length - oldLength : undefined
      // 书签永远是零宽插入点：有选区时取选区起点，选中文字原样保留；
      // position 是文件拖入的落点坐标换算结果，与当前光标无关。
      const at = end ?? input.position ?? range.from
      const markSessionKey = sessionKeyRef.current
      const ownerNoteId = storageKeyRef.current
      const ownerRevision = revisionRef.current
      const ownsDocument = () => markSessionKey === sessionKeyRef.current && ownerNoteId === storageKeyRef.current
        && (ownerRevision === undefined || revisionRef.current === ownerRevision)
      const origin = { doc: view.state.doc, ownsDocument }
      const mark: InsertionMark = {
        ...origin,
        anchor: end === undefined && input.position === undefined ? range.anchor : undefined,
        from: at,
        head: end === undefined && input.position === undefined ? range.head : undefined,
        to: at,
      }
      // 重试走令牌、新粘贴走偏移，两条路都在这里换成同一份占位标记。
      //
      // 重试**必须**用令牌里那份标记，不能照旧偏移重建：偏移描述的是当初那一刻的正文，
      // 用户在上传期间敲的字、以及上一轮就地写下的失败说明，都已经让它对不上了。
      // 令牌里的标记从第一次落笔起就留在 insertionMarks 里跟着每次变更映射位置。
      const paste = input.placeholders ? pasteHistory.current.get(input.placeholders) : undefined
      const slotMarks: (SlotMark | null)[] = input.retrySlots
        ? input.retrySlots.map((slot) => (slot ? pendingSlots.current.get(slot) ?? null : null))
        : input.placeholders?.map((placeholder) =>
          placeholder ? { ...origin, from: placeholder.from, text: placeholder.text, to: placeholder.from + placeholder.text.length } : null) ?? []
      for (const slotMark of slotMarks) if (slotMark) insertionMarks.current.add(slotMark)
      // 重试时一个令牌都换不出标记（记录已被移除、或本实例根本不是创建它的那个）：
      // 按「没有占位」处理，交给队列降级追加，而不是照着一个不属于自己的位置落笔。
      if (input.retrySlots && slotMarks.every((slotMark) => slotMark === null)) return null
      // 零宽书签只在没有占位时才用：拖入与粘贴之外的路径都走它。
      const usesBookmark = slotMarks.length === 0
      if (usesBookmark) insertionMarks.current.add(mark)

      /**
       * 从映射表里摘掉这些占位标记：书签本身，外加所有没被点名放过的占位。
       *
       * `except` 是「交回队列等重试」的令牌对应的标记——它们必须继续留在表里跟着正文映射，
       * 否则重试时拿到的偏移还是上一次落笔那一刻的旧值，会把引用写到错误的位置。
       */
      const release = (except?: ReadonlySet<AttachmentQueueSlot>) => {
        insertionMarks.current.delete(mark)
        slots.forEach((token, index) => {
          const slotMark = slotMarks[index]
          if (!slotMark || (token && except?.has(token))) return
          insertionMarks.current.delete(slotMark)
        })
      }

      /**
       * 身份与文档状态校验。返回视图表示可以落笔；返回字符串则是不能落笔的原因，
       * 由调用方决定是走降级（unplaced）还是当作占位已消失（dropped）。
       */
      const guard = (): { view: EditorView } | { reason: "unavailable" | "unplaced" } => {
        const current = controlRef.current
        const currentView = current?.getView()
        if (!currentView?.dom.isConnected || currentView.state.readOnly) return { reason: "unavailable" }
        // 已经切到别的笔记：书签里的文档偏移属于上一篇，写进去会插到错误位置。
        // 让调用方走「追加到原笔记末尾」的安全降级，而不是污染当前笔记。
        if (!ownsDocument()) return { reason: "unplaced" }
        // 切回时会重建 EditorState。正文相同才可续用旧光标，切走期间的外部改写没有可映射的事务。
        if (usesBookmark && !mark.doc?.eq(currentView.state.doc)) return { reason: "unplaced" }
        return { view: currentView }
      }

      // 令牌仅对外暴露清理所需的原文，具体偏移和映射状态由编辑器持有。
      const newSlot = (slotMark: SlotMark): AttachmentQueueSlot => {
        const token: AttachmentQueueSlot = {
          // 令牌作废与占位标记的摘除必须是同一件事：只摘一处，另一处会留在映射表里
          // 随每次文档变化白算位置（队列移除记录时走的就是这个 dispose）。
          dispose: () => { insertionMarks.current.delete(slotMark); pendingSlots.current.delete(token) },
          get placeholderText() { return slotMark.text },
        }
        pendingSlots.current.set(token, slotMark)
        return token
      }
      // 与本批下标对齐的落点令牌，写失败的那些交给队列留着等重试。
      //
      // 重试沿用发下来的**同一个令牌对象**，不照着标记另造一个：令牌是队列的持有物，
      // 换一个新对象就等于把旧的那个丢在半路，它登记的占位标记再也无人释放，
      // 会永远挂在本实例的映射表里跟着每次正文变化重算位置。
      const slots: (AttachmentQueueSlot | null)[] = input.retrySlots
        ? [...input.retrySlots]
        : slotMarks.map((slotMark) => (slotMark ? newSlot(slotMark) : null))
      /** 一处占位已经有结论（成功、被删改、或撤销）：标记与令牌一起作废。 */
      const forget = (slotMark: SlotMark | null, token: AttachmentQueueSlot | null) => {
        if (slotMark) insertionMarks.current.delete(slotMark)
        token?.dispose()
      }

      let settled = false
      const outcome = () => ({
        results: [] as ("inserted" | "unplaced" | "dropped" | null)[],
        dropped: 0,
        leftover: [] as string[],
        placed: 0,
        slots,
        unplaced: "",
      })
      const result: ReturnType<typeof outcome> & Pick<AttachmentQueuePlacementOutcome, "onReplay"> = outcome()
      const unplacedSnippets: string[] = []
      // 交回队列继续等重试的令牌。它们对应的占位标记仍然生效（正文里那句失败说明），
      // dispose 必须放过它们，否则重试就再也找不到这处落点，引用只能追加到笔记末尾。
      const handedOver = new Set<AttachmentQueueSlot>()

      /** 占位失效、但这段文字在正文别处还能找到 ⇒ 用户只是挪动了它，仍可降级追加。 */
      const placeholderSurvives = (view: EditorView, text: string) =>
        view.state.doc.toString().includes(text)

      /**
       * 零宽书签路径落笔（拖入、文件选择器、以及单条 insert）：整段落在书签位置。
       * 返回是否插进去了；没插进去时调用方据 `result.unplaced` 走降级追加。
       */
      const placeAtBookmark = (view: EditorView, markdown: string) => {
        // 一个书签只落一次：迟到的重复回调不能把同一批引用插两遍。
        if (settled) return false
        settled = true
        insertionMarks.current.delete(mark)
        const { from, to } = mark
        // 锚点有效性：书签按变更映射而来，偏移必须仍落在当前文档范围内。
        // （用户在上传期间继续打字是合法场景，正文变化本身不算失效。）
        if (from < 0 || to > view.state.doc.length) return false
        const gap = paragraphSeparatorAt(view.state, from)
        const insert = "\n".repeat(Math.max(0, gap.length - (markdown.match(/^\n*/)?.[0].length ?? 0))) + markdown
        // 用户没动过选区（粘贴后等待）才把光标带到图片之后并滚动聚焦；
        // 等待期间已移到别处写作时只做正文变更，选区随事务映射，不打断输入。
        const selectionUntouched = mark.anchor !== undefined
          && view.state.selection.main.anchor === mark.anchor
          && view.state.selection.main.head === mark.head
        // 路由栈会保活上一页编辑器；异步附件可以继续写回它绑定的文档，
        // 但隐藏页绝不能在完成时抢焦点或滚动，否则当前笔记会突然跳动。
        const editorIsActive = !view.dom.closest("[inert]")
        const follow = selectionUntouched && editorIsActive
        // 图片写入后马上输入说明，第一次撤销只应撤回文字。
        view.dispatch({
          changes: { from, to, insert },
          selection: follow ? { anchor: from + insert.length } : undefined,
          scrollIntoView: follow,
          annotations: isolateHistory.of("full"),
          userEvent: "input.attachment",
        })
        return true
      }

      const insertion: AttachmentQueueInsertion & BookmarkInsertion = {
        dispose() {
          // 交回队列等重试的占位标记要留着；其余占位标记与书签一并释放。
          // 交出令牌的那些也不在这里释放：它们归队列管，记录被移除时由队列调它们的 dispose。
          release(handedOver)
        },
        /**
         * 单个引用就地落笔（拖入、文件选择器）。返回 false 表示落点已不可用。
         *
         * 不走 place：place 是「一批文件各有成败」的接口，会把传入的 Markdown 当片段重新
         * 聚合（补尾换行、多条之间插空行）。这里的调用方给的已经是要原样写进去的完整文本，
         * 再聚合一次就会多出一个换行，把「附件 + 光标后面的字」拆成两段。
         * 但落笔位置、身份校验与降级语义必须完全一致，所以共用 placeAtBookmark。
         */
        insert(markdown: string) {
          release(handedOver)
          const checked = guard()
          if ("reason" in checked) return false
          return placeAtBookmark(checked.view, markdown)
        },
        place(placements) {
          if (settled) return result
          release(handedOver)
          result.results = placements.map((placement) => placement?.markdown ? "unplaced" : null)
          const checked = guard()
          if ("reason" in checked) {
            // 视图不可用（切走、只读、卸载）：等于没有落点，写成功的全部交给降级追加。
            unplacedSnippets.push(...placements.map((placement) => placement?.markdown ?? "").filter(Boolean))
            result.unplaced = aggregateSnippets(unplacedSnippets)
            // 不能操作当前编辑器时，只把原文占位交给按库/笔记校验的降级清理。
            placements.forEach((placement, index) => {
              if (!placement || !slotMarks[index]) return
              result.leftover.push(slotMarks[index].text)
              forget(slotMarks[index], slots[index])
              slots[index] = null
            })
            settled = true
            return result
          }
          const { view: currentView } = checked
          if (slotMarks.some(Boolean)) {
            // 占位路径：成功的原位换成引用，失败的原地换成失败说明——
            // 绝不让「图片写入中…」留在正文里，那会让用户以为还在写，其实早就结束了。
            const changes: { from: number; insert: string; to: number }[] = []
            const retained: { mark: SlotMark; text: string }[] = []
            placements.forEach((placement, index) => {
              const slotMark = slotMarks[index]
              const token = slots[index]
              // 这一项这次没有结果（重试批次里不含已经成功的项）：占位原样留着。
              if (!placement) return
              if (!slotMark) {
                if (placement.markdown) unplacedSnippets.push(placement.markdown)
                if (token?.placeholderText) result.leftover.push(token.placeholderText)
                if (token) forget(null, token)
                slots[index] = null
                return
              }
              if (paste?.token.undone) {
                // 原粘贴已撤销，另一次粘贴留下的同文占位也不能清理。
                if (placement.markdown) {
                  result.dropped += 1
                  result.results[index] = "dropped"
                }
                forget(slotMark, token)
                slots[index] = null
                return
              }
              // 上传期间曾撤销再重做时，原占位的映射已经折叠，全文相同才可复用初始坐标。
              const original = input.placeholders?.[index]
              if (original && paste?.after.eq(currentView.state.doc)) {
                slotMark.from = original.from
                slotMark.to = original.from + original.text.length
              }
              const { from, to } = slotMark
              if (!slotMark.ownsDocument() || !slotMark.doc?.eq(currentView.state.doc) || to > currentView.state.doc.length) {
                if (placement.markdown) unplacedSnippets.push(placement.markdown)
                result.leftover.push(slotMark.text)
                forget(slotMark, token)
                slots[index] = null
                return
              }
              const current = currentView.state.doc.sliceString(from, to)
              if (!placement.markdown) {
                // 占位还在就换成失败原因，并把令牌交回队列——重试成功后引用替换掉这句说明，
                // 而不是被追加到笔记末尾、把过期说明永远留在正文里。
                if (current === slotMark.text) {
                  const text = placement.cancelled
                    ? slotMark.text.replace(PLACEHOLDER_NOTE, "（图片写入已取消）")
                    : attachmentFailurePlaceholder(slotMark.text, placement.reason)
                  changes.push({ from, insert: text, to })
                  if (placement.cancelled && !input.retrySlots) {
                    forget(slotMark, token)
                    slots[index] = null
                  } else if (token) {
                    handedOver.add(token)
                    retained.push({ mark: slotMark, text })
                  }
                } else {
                  // 占位已被删掉（用户撤销了那次粘贴）：什么都不做，令牌也随之作废。
                  forget(slotMark, token)
                  slots[index] = null
                }
                return
              }
              if (current !== slotMark.text) {
                // 这段占位已被改动：绝不覆盖用户写的字。
                if (placeholderSurvives(currentView, slotMark.text)) {
                  // 占位只是被挪了位置：正文里还有那句话，降级追加并顺手把它清掉。
                  unplacedSnippets.push(placement.markdown)
                  result.leftover.push(slotMark.text)
                } else {
                  // 占位在正文里已经不存在了（典型是撤销了这次粘贴）：记成 dropped。
                  // **不能同时算作 unplaced**——否则降级会把用户刚撤销掉的内容追加到笔记末尾，
                  // 正好是「撤销」这个动作要取消的东西。
                  result.dropped += 1
                  result.results[index] = "dropped"
                }
                forget(slotMark, token)
                slots[index] = null
                return
              }
              changes.push({ from, insert: placement.markdown, to })
              result.placed += 1
              result.results[index] = "inserted"
              // 已成功替换：占位映射与令牌都不再需要，重试也不该再碰这一处。
              forget(slotMark, token)
              slots[index] = null
            })
            if (changes.length > 0) {
              // 文件顺序可能与 HTML 顺序不同，CodeMirror 的变更区间必须按正文位置排序。
              changes.sort((left, right) => left.from - right.from)
              const changeSet = replaceImageSlots(currentView, changes, paste)
              // 自己替换了占位，旧 text/to 已失效；先映射前面其它图片造成的偏移，再登记新范围。
              for (const entry of retained) {
                entry.mark.from = changeSet.mapPos(entry.mark.from, -1)
                entry.mark.text = entry.text
                entry.mark.to = entry.mark.from + entry.text.length
                entry.mark.doc = currentView.state.doc
                insertionMarks.current.add(entry.mark)
              }
            }
            if (paste?.token.undone && input.placeholders) {
              const replacements = input.placeholders.flatMap((slot, index) => {
                const placement = placements[index]
                if (!slot || !placement) return []
                const insert = placement.markdown ?? (placement.cancelled
                  ? slot.text.replace(PLACEHOLDER_NOTE, "（图片写入已取消）")
                  : attachmentFailurePlaceholder(slot.text, placement.reason))
                return [{ from: slot.from, to: slot.from + slot.text.length, insert }]
              })
              if (replacements.length) {
                let onReplay: (() => void) | undefined
                result.onReplay = (notify) => { onReplay = notify }
                paste.token.replay = (view) => {
                  if (!paste.after.eq(view.state.doc)) return false
                  replaceImageSlots(view, replacements, paste)
                  onReplay?.()
                  return true
                }
              }
            }
            settled = true
            result.unplaced = aggregateSnippets(unplacedSnippets)
            return result
          }
          // 零宽书签路径（拖入、文件选择器）：整段落在书签位置，本来就只有一个落点。
          const markdown = aggregateSnippets(placements.map((placement) => placement?.markdown ?? "").filter(Boolean))
          if (!markdown) return result
          const placed = placeAtBookmark(currentView, markdown)
          result.results = placements.map((placement) => placement?.markdown ? (placed ? "inserted" : "unplaced") : null)
          result.placed = result.results.filter((status) => status === "inserted").length
          if (!result.placed) result.unplaced = markdown
          return result
        },
      }
      return insertion
    }

    useImperativeHandle(ref, () => ({
      applyLink(target, label, url, cell) {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || control!.getSettings().readOnly) return false
        if (cell) return applyCellLink(view, cell, target, label, url)
        return applyLinkTarget(view, target, label, url)
      },
      captureInsertion(position, ownerSessionKey) {
        return createInsertion(position === undefined ? {} : { position }, ownerSessionKey)
      },
      captureAttachmentInsertion({ ownerSessionKey, placeholders, position, retrySlots }) {
        return createInsertion({ placeholders, position, retrySlots }, ownerSessionKey)
      },
      collapseSelection() {
        const input = activeTableEdit(controlRef.current?.getView())?.input
        if (input) {
          input.setSelectionRange(input.selectionEnd, input.selectionEnd)
          return
        }
        controlRef.current?.dispatchCommand({ type: "selection.collapse" })
      },
      async copySelection() {
        const view = controlRef.current?.getView()
        const input = activeTableEdit(view)?.input
        const selected = input
          ? input.value.slice(input.selectionStart, input.selectionEnd)
          : selectedMarkdownRanges(view).map((range) => range.text).join("\n")
        if (!selected) return false
        return writeClipboardText(selected, input ? "selection" : "text")
      },
      async cutSelection() {
        const control = controlRef.current
        const view = control?.getView()
        const target = activeTableEdit(view)
        const ranges = target ? [] : selectedMarkdownRanges(view)
        const selected = target
          ? target.input.value.slice(target.input.selectionStart, target.input.selectionEnd)
          : ranges.map((range) => range.text).join("\n")
        if (!control || !view || control.isComposing() || control.getSettings().readOnly || !selected) return false
        const owner = historyOwnerRef.current
        const state = view.state
        const inputValue = target?.input.value
        const inputFrom = target?.input.selectionStart
        const inputTo = target?.input.selectionEnd
        // 单元格原生选区就是要复制的文字，回退到系统复制时无需创建临时输入框打断编辑。
        if (!await writeClipboardText(selected, target ? "selection" : "text")) return false
        // 剪贴板授权可能异步返回；期间换笔记、开始组词或移动选区时，只复制，不删除。
        if (controlRef.current !== control || owner !== historyOwnerRef.current || control.isComposing() || activeTableEdit(view) !== target) return false
        if (view.state.doc !== state.doc || !view.state.selection.eq(state.selection) || view.state.readOnly || !view.dom.isConnected) return false
        if (target) {
          const { input } = target
          if (input.value !== inputValue || input.selectionStart !== inputFrom || input.selectionEnd !== inputTo) return false
          target.replace(input.selectionStart, input.selectionEnd, "")
          return true
        }
        view.dispatch({
          changes: ranges.map((range) => ({ from: range.from, to: range.to })),
          selection: { anchor: ranges[0].from },
          userEvent: "delete.cut",
        })
        view.focus()
        return true
      },
      focus() {
        controlRef.current?.focus()
      },
      beginFind() {
        const view = controlRef.current?.getView()
        if (!view || view.composing) return false
        commitLocalDrafts(view)
        const selection = view.state.selection.main
        view.dispatch({ effects: beginEditorSearch.of(selection.empty ? null : { from: selection.from, to: selection.to }) })
        return !selection.empty
      },
      configureFind(config) {
        const view = controlRef.current?.getView()
        view?.dispatch({ effects: configureEditorSearch.of(config) })
      },
      endFind() {
        const view = controlRef.current?.getView()
        view?.dispatch({ effects: endEditorSearch.of() })
      },
      findText(query, direction = "next", fromStart = false) {
        return findTextInView(controlRef.current?.getView(), query, direction, fromStart)
      },
      inspectFind(query) {
        return inspectFindInView(controlRef.current?.getView(), query)
      },
      snapshotMarkdown() {
        const view = controlRef.current?.getView()
        if (!view || view.composing) return undefined
        // 表格草稿提交后直接取新文档，避免读到上一次渲染的正文。
        commitLocalDrafts(view)
        return view.state.doc.toString()
      },
      commitDrafts() {
        const view = controlRef.current?.getView()
        if (!view || view.composing) return false
        commitLocalDrafts(view)
        return true
      },
      foldChapter() {
        const view = controlRef.current?.getView()
        if (!view || view.composing) return false
        commitLocalDrafts(view)
        const heading = markdownHeadings(view.state).filter((item) => item.from <= view.state.selection.main.head).pop()
        const range = heading ? chapterRange(view.state, heading.from) : null
        if (!range || !heading) return false
        view.dispatch({ selection: { anchor: heading.to }, effects: foldEffect.of(range), scrollIntoView: true })
        view.focus()
        return true
      },
      unfoldChapters() {
        const view = controlRef.current?.getView()
        if (view && !view.composing) unfoldAll(view)
      },
      selectedText() {
        const view = controlRef.current?.getView()
        if (!view) return ""
        const range = view.state.selection.main
        return view.state.sliceDoc(range.from, range.to)
      },
      insertTemplate(body) {
        const view = controlRef.current?.getView()
        if (!view || view.composing || view.state.readOnly || activeTableEdit(view)) return false
        commitLocalDrafts(view)
        return insertNoteTemplate(view, body)
      },
      insertText(text) {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || control!.getSettings().readOnly || !text) return

        const block = INSERTABLE_BLOCKS.find((block) => block.syntax === text)
        if (block) {
          if (view.composing || activeTableEdit(view)) return
          commitLocalDrafts(view)
          insertBlock(view, block.id)
          return
        }

        const tableTarget = activeTableEdit(view)
        if (tableTarget) { tableTarget.format(text); return }
        if (toggleBlockFormat(view, text)) return
        if (text === "[链接](https://)" && focusExistingLinkUrl(view)) return

        // 加粗 / 斜体 / 删除线 / 行内代码走带「再点一次取消」的独立路径，其余模板保持原逻辑。
        const inlineMark = INLINE_MARK_TEMPLATES[text]
        if (inlineMark) {
          toggleInlineMark(view, inlineMark.kind, inlineMark.placeholder)
          return
        }

        // 格式工具栏优先包装当前选区；没有选区时才插入带占位文案的模板。
        const selection = view.state.selection.main
        const selected = view.state.sliceDoc(selection.from, selection.to)
        const formatted = formatToolbarText(text, selected)
        // 插入块或附件时补足表格边界，避免 GFM 把图片吞作下一行单元格。
        const gap = selection.empty ? paragraphSeparatorAt(view.state, selection.to) : ""
        const leading = gap ? Math.max(0, gap.length - (formatted.text.match(/^\n*/)?.[0].length ?? 0)) : 0
        if (leading) {
          formatted.text = "\n".repeat(leading) + formatted.text
          if (formatted.selection) { formatted.selection.from += leading; formatted.selection.to += leading }
        }
        const insertFrom = selection.from
        view.dispatch({
          changes: { from: selection.from, to: selection.to, insert: formatted.text },
          selection: formatted.selection
            ? { anchor: selection.from + formatted.selection.from, head: selection.from + formatted.selection.to }
            : { anchor: selection.from + formatted.text.length },
          scrollIntoView: true,
        })
        view.focus()
        // 模板固定以换行开头，表格真正的第一行从插入点之后一个字符算起。
        if (isTableInsertTemplate(text)) focusFirstTableHeaderCell(view, insertFrom + leading + 1)
      },
      lineAtViewportTop(clientY) {
        const view = controlRef.current?.getView()
        if (!view) return null
        // 编辑器本身不滚动，可视区由外层容器决定，所以按屏幕坐标反查位置而不是读编辑器的滚动量。
        const bounds = view.contentDOM.getBoundingClientRect()
        const position = view.posAtCoords({ x: bounds.left + 1, y: clientY + 1 }, false)
        return position === null ? null : view.state.doc.lineAt(position).number
      },
      readingAnchorAtViewportTop(clientY) {
        const view = controlRef.current?.getView()
        if (!view || !view.dom.isConnected) return null
        const bounds = view.contentDOM.getBoundingClientRect()
        const position = view.posAtCoords({ x: bounds.left + 1, y: clientY + 1 }, false)
        if (position === null) return null
        const line = view.state.doc.lineAt(position)
        const block = view.lineBlockAt(line.from)
        return {
          line: line.number,
          text: line.text.slice(0, 256),
          fraction: Math.min(1, Math.max(0, (clientY - view.documentTop - block.top) / Math.max(1, block.height))),
        }
      },
      restoreReadingAnchor(anchor, viewport) {
        const view = controlRef.current?.getView()
        if (!view || !view.dom.isConnected || viewport.clientHeight <= 0) return false
        const line = view.state.doc.line(Math.min(view.state.doc.lines, Math.max(1, anchor.line)))
        const block = view.lineBlockAt(line.from)
        // 按源码段落及段内比例恢复，字号与屏幕宽度变化后仍跟随原段；不派发选区事务、不唤起键盘。
        const delta = view.documentTop + block.top + block.height * anchor.fraction - viewport.getBoundingClientRect().top
        viewport.scrollTop = Math.max(0, viewport.scrollTop + delta)
        return true
      },
      async pasteAtSelection() {
        const control = controlRef.current
        const view = control?.getView()
        if (!control || !view || control.isComposing() || control.getSettings().readOnly) return false
        const owner = historyOwnerRef.current
        const target = activeTableEdit(view)
        const state = view.state
        const onInsertFiles = handlers.current.onInsertFiles
        const pasteSessionKey = sessionKeyRef.current
        const inputSnapshot = target ? { value: target.input.value, from: target.input.selectionStart, to: target.input.selectionEnd } : undefined
        const isCurrentPaste = () => controlRef.current === control
          && sessionKeyRef.current === pasteSessionKey
          && owner === historyOwnerRef.current
          && !control.isComposing()
          && activeTableEdit(view) === target
          && handlers.current.onInsertFiles === onInsertFiles
          && view.dom.isConnected
          && !view.state.readOnly
          && view.state.doc === state.doc
          && view.state.selection.eq(state.selection)
          && (!target || (target.input.value === inputSnapshot?.value
            && target.input.selectionStart === inputSnapshot.from
            && target.input.selectionEnd === inputSnapshot.to))
        let content
        try { content = await readClipboardContent() }
        catch (error) {
          if (isCurrentPaste()) handlers.current.onPasteError?.(error instanceof Error ? error.message : "读取剪贴板失败")
          return false
        }
        if (!isCurrentPaste()) return false
        const text = content.text
        if ((!text && content.files.length === 0) || !view.dom.isConnected) {
          if (view.dom.isConnected) handlers.current.onPasteError?.("剪贴板中没有可粘贴的内容")
          return false
        }
        if (!text && content.files.length > 0) {
          if (shouldPasteAsPlainText(state)) {
            handlers.current.onPasteError?.(CODE_IMAGE_HINT)
            return false
          }
          // 回调也绑定在用户点击粘贴的那一刻；父级即使复用了编辑器实例并换了笔记，
          // 迟到结果也不会借用新笔记的附件写入函数。
          // 已确认选区未变化，交给 captureInsertion 记录 anchor/head；附件完成后光标才能跟到图片后，
          // live preview 随即把引用渲染成图片。显式 position 只留给真正的鼠标拖放落点。
          return pasteFiles(content.files, onInsertFiles, handlers.current.onPasteError)
        }
        if (!text) return false
        if (target) {
          target.input.setRangeText(text, target.input.selectionStart, target.input.selectionEnd, "end")
          target.input.dispatchEvent(new Event("input", { bubbles: true }))
          return true
        }
        // 菜单关闭 / 焦点恢复也会产生事务；只核验正文与选区，避免把无关状态更新误判为用户改写。
        insertClipboardText(view, text)
        view.focus()
        return true
      },
      readLinkContext() {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || control!.getSettings().readOnly) return null
        // 单元格编辑中 CodeMirror 的选区是进入单元格前的旧位置，链接必须写进单元格
        // textarea；面板输入框会抢走焦点，先挂 contextMenuActive 标记抑制 blur 时的
        // 自动提交，让未保存内容与选区在面板期间都留在原单元格里。
        const table = activeTableEdit(view)
        if (table) {
          const { input } = table
          const from = input.selectionStart ?? 0
          const to = input.selectionEnd ?? from
          input.dataset.contextMenuActive = "true"
          return {
            cell: { from, target: table, to, value: input.value },
            hadFocus: false,
            selectedText: input.value.slice(from, to),
            target: linkTargetInText(input.value, from, to),
          }
        }
        const range = view.state.selection.main
        return {
          hadFocus: view.hasFocus,
          selectedText: view.state.sliceDoc(range.from, range.to),
          target: linkTargetAt(view.state, range.from, range.to),
        }
      },
      redo() {
        const control = controlRef.current
        if (!control || control.getSettings().readOnly || control.isComposing() || !commitOpenRichEditors(control.getView())) return
        tableHistory.run(true)
      },
      removeLink(target, cell) {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || control!.getSettings().readOnly) return false
        if (cell) {
          if (activeTableEdit(view) !== cell.target || cell.target.input.value !== cell.value) return false
          delete cell.target.input.dataset.contextMenuActive
          cell.target.replace(target.from, target.to, target.label)
          return true
        }
        return removeLinkTarget(view, target)
      },
      restoreCellFocus(cell) {
        if (!cell) return false
        const { input } = cell.target
        // 无论单元格是否还在，面板期间的抑制标记都要清掉，避免残留影响下一次 blur 提交。
        delete input.dataset.contextMenuActive
        if (!input.isConnected) return false
        input.focus({ preventScroll: true })
        input.setSelectionRange(cell.from, cell.to)
        return true
      },
      replaceAll(query, replacement) {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || control!.getSettings().readOnly || !query) return 0
        if (view.composing) return 0
        commitLocalDrafts(view)
        const matches = editorMatches(view.state, query)
        if (matches.length === 0) return 0
        // CodeMirror 以同一个 transaction 应用全部变更，整次替换可被一次撤销恢复。
        view.dispatch({
          changes: matches.map((match) => ({ from: match.from, insert: replacement, to: match.to })),
        })
        return matches.length
      },
      replaceCurrent(query, replacement) {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || control!.getSettings().readOnly || !query) return { current: 0, total: 0 }
        if (view.composing) return { ...inspectFindInView(view, query), replaced: 0 }
        commitLocalDrafts(view)
        const selection = view.state.selection.main
        // 当前选区必须是有效命中，不能因大小写、全词或范围变化而误替换其他文字。
        if (!editorMatches(view.state, query).some((match) => match.from === selection.from && match.to === selection.to)) {
          return { ...findTextInView(view, query, "next", false), replaced: 0 }
        }
        view.dispatch({
          changes: { from: selection.from, insert: replacement, to: selection.to },
          selection: { anchor: selection.from + replacement.length },
        })
        return { ...findTextInView(view, query, "next", false), replaced: 1 }
      },
      revealLine(line) {
        const control = controlRef.current
        control?.revealLine(line, { focus: true })
        // 键盘未升起时格式栏也占着底部，dispatch 的滚动不感知它；下一帧按可视带再校正一次。
        requestAnimationFrame(() => {
          const current = controlRef.current
          if (current?.hasFocus()) scrollCursorIntoView(current.getView())
        })
      },
      scrollLineToTop(line) {
        if (!controlRef.current) return false
        return controlRef.current.dispatchCommand({ line, type: "navigation.scrollLineToTop" })
      },
      selectAll() {
        const control = controlRef.current
        const view = control?.getView()
        if (!view || !control) return
        const table = activeTableEdit(view)
        if (table) { table.input.select(); return }
        control.dispatchCommand({ type: "selection.all" })
      },
      undo() {
        const control = controlRef.current
        // 局部公式/图表先进入正文历史，再撤销这一笔；提交失败时保留草稿，不回退无关正文。
        if (!control || control.getSettings().readOnly || control.isComposing() || !commitOpenRichEditors(control.getView())) return
        tableHistory.run(false)
      },
    }), [tableHistory])

    return (
      <>
      <ImageZoomOverlay />
      {/*
        挂载点上不再有 React 管理的编辑器子节点：EditorView 自己拥有这段 DOM。
        容器保留 aria-label 与高度链，使「正文区域」在可访问性树与既有测试里仍是同一个节点。
      */}
      <div
        ref={hostRef}
        aria-label="Markdown 编辑器"
        className="markdown-editor-host"
        onFocusCapture={(event) => onEditingTargetChangeRef.current?.(Boolean((event.target as HTMLElement).closest(".cm-md-table-cell-input")))}
        onBlurCapture={() => queueMicrotask(() => onEditingTargetChangeRef.current?.(Boolean(activeTableEdit(controlRef.current?.getView()))))}
      />
      </>
    )
  },
)

// 正文模式的设置补丁。两处共用同一份常量，避免「进入源码」和「退出源码」写歪成不对称的一组开关。
const SOURCE_MODE_SETTINGS = { livePreview: false, tableEditing: false } as const
const LIVE_PREVIEW_SETTINGS = { livePreview: true, tableEditing: true } as const

/**
 * 切到源码模式前把「只活在装饰 Widget 里的编辑态」落定。
 *
 * 表格单元格（textarea 草稿）与公式 / mermaid 块（block-edit-session 草稿）都靠 Widget 存活：
 * 一旦实时预览装饰被拆掉，Widget 被回收，没提交的内容就再也回不来了。这里逐个提交，
 * 内容因此进入正文与同一份撤销历史，而不是被静默丢弃。
 *
 * 只提交、不取消：用户正在写的东西不该因为切了一下视图就消失。
 */
function commitLocalDrafts(view: EditorView | undefined) {
  if (!view) return
  activeTableEdit(view)?.commit()
  commitOpenRichEditors(view)
}

// 实时预览的选项。回调一律经 handlers 中转，因此这份选项只在作用域或平台变化时才需要重算，
// 不会因为父组件的每次渲染换引用而触发装饰整体重建。
function livePreviewOptionsFor(
  settings: EditorSettings,
  handlers: { current: { onLinkMenu?: (tap: EditorLinkTap) => void; onLoadWikiNote?: (target: string) => void; onOpenWikiLink?: (target: string) => void; onResolveAsset?: (source: string) => Promise<VaultAsset | null>; onResolveWikiNote?: (target: string) => EmbeddedWikiNoteResult; onFormatStateChange?: (state: EditorFormatState | null) => void; onSelectionChange?: (hasSelection: boolean) => void } },
  platform: "desktop" | "mobile",
): LivePreviewOptions {
  return {
    assetScope: settings.assetScope,
    compact: platform === "mobile",
    onLoadWikiNote: (target) => handlers.current.onLoadWikiNote?.(target),
    onOpenWikiLink: (target) => handlers.current.onOpenWikiLink?.(target),
    // 移动端点按链接交给宿主菜单（打开/编辑/移除），桌面端与只读笔记维持单击直接打开。
    onLinkTap: platform === "mobile" && !settings.readOnly ? (tap) => {
      const menu = handlers.current.onLinkMenu
      if (!menu) return false
      menu(tap)
      return true
    } : undefined,
    onResolveAsset: (source) => handlers.current.onResolveAsset?.(source) ?? Promise.resolve(null),
    onResolveWikiNote: (target) => handlers.current.onResolveWikiNote?.(target) ?? { status: "missing" },
    onTableFormatState: (state, hasSelection) => {
      handlers.current.onFormatStateChange?.(state ? { ...state, heading: 0 } : null)
      if (platform === "mobile") handlers.current.onSelectionChange?.(Boolean(hasSelection))
    },
    tableStorageKey: settings.assetScope,
  }
}

function isImageClipboardWithIncidentalName(files: File[], text: string | null, html: string | null) {
  if (html || files.some((file) => !file.type.startsWith("image/"))) return false
  if (!text) return true
  const normalized = text.trim().replace(/^file:\/\//, "").split(/[\\/]/).pop()?.toLocaleLowerCase()
  return files.some((file) => normalized === file.name.toLocaleLowerCase())
}

const CODE_IMAGE_HINT = "代码范围内不能插入图片，请移到正文后再粘贴"

function pasteFiles(files: File[], onInsertFiles?: (files: File[]) => boolean | void, onError?: (message: string) => void) {
  try { validateClipboardFiles(files) }
  catch (error) {
    onError?.(error instanceof Error ? error.message : "剪贴板文件无法插入")
    return false
  }
  if (onInsertFiles && onInsertFiles(files) !== false) return true
  onError?.("当前笔记无法插入附件")
  return false
}

function insertClipboardText(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main
  // CodeMirror 把 CRLF 当作一个换行，光标必须按转换后的文档长度定位。
  const insert = view.state.toText(text)
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: "input.paste",
  })
}

async function pasteClipboardAtSnapshot(view: EditorView, onInsertFiles: (files: File[]) => boolean | void, onError?: (message: string) => void, isCurrent: () => boolean = () => true) {
  const state = view.state
  try {
    const content = await readClipboardContent()
    if (!isCurrent() || !view.dom.isConnected || view.state.doc !== state.doc || !view.state.selection.eq(state.selection) || view.state.readOnly) return false
    if (content.text) {
      insertClipboardText(view, content.text)
      return true
    }
    if (content.files.length > 0) {
      if (shouldPasteAsPlainText(state)) {
        onError?.(CODE_IMAGE_HINT)
        return false
      }
      return pasteFiles(content.files, onInsertFiles, onError)
    }
    if (isCurrent()) onError?.("剪贴板中没有可粘贴的内容")
  } catch (error) {
    if (isCurrent()) onError?.(error instanceof Error ? error.message : "读取剪贴板失败")
  }
  return false
}

// 粘贴为纯文本：只取剪贴板的 text/plain，完全不看 HTML，也不做链接包裹与附件插入。
// 与 pasteAtSelection 的区别就在这里——那条路径面向「贴进来还要保留格式」，
// 这条面向「贴进来必须是我复制的字符本身」。
async function pastePlainTextAtSnapshot(
  view: EditorView,
  onError?: (message: string) => void,
  isCurrent: () => boolean = () => true,
) {
  const state = view.state
  try {
    const content = await readClipboardContent()
    // 读取剪贴板需要授权，是异步的；期间用户可能已经切走笔记或改了选区。
    if (!isCurrent() || !view.dom.isConnected || view.state.doc !== state.doc || !view.state.selection.eq(state.selection) || view.state.readOnly) return false
    if (!content.text) {
      onError?.("剪贴板里没有纯文本内容")
      return false
    }
    insertClipboardText(view, content.text)
    return true
  } catch (error) {
    if (isCurrent()) onError?.(error instanceof Error ? error.message : "读取剪贴板失败")
    return false
  }
}

export function selectedMarkdownRange(view: EditorView | undefined) {
  return selectedMarkdownRanges(view)[0] ?? null
}

function selectedMarkdownRanges(view: EditorView | undefined) {
  if (!view) return []
  const ranges = view.state.selection.ranges
    .filter((range) => !range.empty)
    .map((range) => normalizedMarkdownRange(view, range))
    .filter((range): range is { from: number; text: string; to: number } => range !== null)
  return mergeMarkdownRanges(view.state, ranges)
}

function mergeMarkdownRanges(state: EditorState, ranges: Array<{ from: number; text: string; to: number }>) {
  const merged: Array<{ from: number; text: string; to: number }> = []
  for (const range of [...ranges].sort((left, right) => left.from - right.from || left.to - right.to)) {
    const previous = merged[merged.length - 1]
    if (!previous || range.from > previous.to) {
      merged.push({ ...range })
      continue
    }
    previous.to = Math.max(previous.to, range.to)
    previous.text = state.sliceDoc(previous.from, previous.to)
  }
  return merged
}

function normalizedMarkdownRange(view: EditorView, range: SelectionRange) {
  let from = range.from
  let to = range.to
  const line = view.state.doc.lineAt(from)
  const decorations = clipboardLineDecorations(view, range.from, range.to)
  const hiddenPrefixEnd = hiddenStructuralPrefixEnd(view.state, decorations, line.from, line.text)
  let expandedStart = false
  // 即时预览只在源码标记被真实替换时才需要补范围；并且必须覆盖首项可见整行，
  // 否则从正文开头随手选几个字也会被误升级成整条 Markdown。
  if (
    hiddenPrefixEnd !== null
    && from >= hiddenPrefixEnd
    && rangeFullyHiddenSourceMarks(decorations, hiddenPrefixEnd, from)
    && selectionCoversVisibleLineEnd(decorations, to, line.to)
  ) {
    from = line.from
    expandedStart = true
  }
  const endLine = view.state.doc.lineAt(to)
  if ((expandedStart || range.from < endLine.from) && to < endLine.to && rangeFullyHiddenSourceMarks(decorations, to, endLine.to)) to = endLine.to
  if (from >= to) return null
  return { from, text: view.state.sliceDoc(from, to), to }
}

function clipboardLineDecorations(view: EditorView, from: number, to: number) {
  const startLine = view.state.doc.lineAt(from)
  const endLine = view.state.doc.lineAt(to)
  const ranges = startLine.number === endLine.number
    ? [{ from: startLine.from, to: startLine.to }]
    : [{ from: startLine.from, to: startLine.to }, { from: endLine.from, to: endLine.to }]
  return buildLivePreviewDecorationsForRanges(view, ranges)
}

function hiddenStructuralPrefixEnd(state: EditorState, decorations: DecorationSet, lineFrom: number, text: string) {
  const candidateEnd = structuralHiddenLineContentStart(text)
  if (candidateEnd === null) return null
  const to = lineFrom + candidateEnd
  return isStructuralMarkdownLine(state, lineFrom, to) && prefixNonWhitespaceHiddenByReplacement(state, decorations, lineFrom, to) ? to : null
}

function structuralHiddenLineContentStart(text: string) {
  let offset = 0
  let structural = false
  while (offset < text.length) {
    const quote = text.slice(offset).match(/^(?: {0,3}>\s?)/)
    if (!quote) break
    offset += quote[0].length
    structural = true
  }
  const rest = text.slice(offset)
  const heading = rest.match(/^#{1,6}\s+/)
  const task = rest.match(/^[ \t]*(?:[-+*]|\d+[.)])\s+\[[ xX]\]\s+/)
  const unordered = rest.match(/^[ \t]*[-+*]\s+/)
  const mark = heading?.[0] ?? task?.[0] ?? unordered?.[0]
  if (mark) {
    offset += mark.length
    structural = true
  }
  return structural && offset > 0 && offset <= text.length ? offset : null
}

// 即时预览下 End 可能停在隐藏的闭合标记之前，紧接着回车会把 *** 等拆到下一行。
// 只跨过实际隐藏的行尾源码，软折行处仍由 CodeMirror 按视觉行移动。
function movePastHiddenLineEnd(view: EditorView) {
  const { doc, selection } = view.state
  if (selection.ranges.length !== 1 || view.state.readOnly) return false
  const line = doc.lineAt(selection.main.head)
  const decorations = view.plugin(markdownLivePreviewPlugin)?.decorations
  if (!decorations || !line.length || !rangeFullyHiddenSourceMarks(decorations, line.to - 1, line.to)) return false
  const end = view.moveToLineBoundary(selection.main, true).head
  if (end <= line.from || end >= line.to || !rangeFullyHiddenSourceMarks(decorations, end, line.to)) return false
  view.dispatch({ selection: EditorSelection.cursor(line.to, -1), scrollIntoView: true, userEvent: "select" })
  return true
}

function selectionCoversVisibleLineEnd(decorations: DecorationSet, to: number, lineTo: number) {
  if (to >= lineTo) return true
  return rangeFullyHiddenSourceMarks(decorations, to, lineTo)
}

function prefixNonWhitespaceHiddenByReplacement(state: EditorState, decorations: DecorationSet, from: number, to: number) {
  if (from >= to) return false
  const hidden: Array<{ from: number; to: number }> = []
  decorations.between(from, to, (rangeFrom, rangeTo, decoration) => {
    if (rangeFrom < rangeTo && isReplacementDecoration(decoration.spec)) hidden.push({ from: rangeFrom, to: rangeTo })
  })
  for (let position = from; position < to; position += 1) {
    if (state.sliceDoc(position, position + 1).trim() === "") continue
    if (!hidden.some((range) => position >= range.from && position < range.to)) return false
  }
  return hidden.length > 0
}

function rangeFullyHiddenSourceMarks(decorations: DecorationSet, from: number, to: number) {
  if (from >= to) return true
  let cursor = from
  decorations.between(from, to, (rangeFrom, rangeTo, decoration) => {
    if (!isSourceHiddenDecoration(decoration.spec) || rangeFrom > cursor) return
    cursor = Math.max(cursor, rangeTo)
  })
  return cursor >= to
}

function isReplacementDecoration(spec: Record<string, unknown>) {
  return !("class" in spec) && (!("attributes" in spec) || !spec.attributes)
}

function isSourceHiddenDecoration(spec: Record<string, unknown>) {
  return isReplacementDecoration(spec) && (!("widget" in spec) || !spec.widget)
}

function writeClipboardEventText(event: ClipboardEvent, text: string) {
  if (!event.clipboardData || !text) return false
  try {
    event.clipboardData.clearData()
    event.clipboardData.setData("text/plain", text)
    return true
  } catch {
    return false
  }
}

function hasEditorClipboardContext(view: EditorView) {
  const selection = document.getSelection()
  if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
    const anchor = selection.anchorNode
    const focus = selection.focusNode
    return !!anchor && !!focus && view.contentDOM.contains(anchor) && view.contentDOM.contains(focus)
  }
  return view.hasFocus || view.dom.contains(document.activeElement)
}

function isEditableFormControl(target: EventTarget | null) {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
}

// 点击「本行文字右侧的空白」时，把光标明确落到本行行尾。
// CodeMirror 的 posAtCoords 是按字形矩形就近匹配的，而正文行高（1.85 × 14px ≈ 25.9px/行）
// 明显高于字形本身（约 18px），文字右侧的空白没有任何字形矩形可匹配，纵向落点就会就近落到
// 相邻行的字形上；高度缓存与真实排版一旦不一致（改字号、缩放、字体加载完成后重排），行框
// 下半段就会被判给下一行，表现为「点同一块空白，纵向位置不同结果不同」。
// 只在规则单行、且鼠标确实位于文字右侧时接手，其余情况（软换行、Bidi、只读、带修饰键）
// 一律返回 null，交回 CodeMirror 自己定位。
function blankLineEndAt(view: EditorView, event: MouseEvent): number | null {
  if (event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return null
  if (view.state.readOnly) return null
  // 命中文字时事件目标是行内的 span，只有落在行的空白区域才会直接命中 .cm-line 本身。
  const target = event.target
  if (!(target instanceof HTMLElement) || !target.classList.contains("cm-line")) return null
  const line = view.state.doc.lineAt(view.posAtDOM(target, 0))
  const end = view.coordsAtPos(line.to, -1)
  const start = view.coordsAtPos(line.from, 1)
  if (!end || !start) return null
  // 软换行的逻辑行占多个视觉行，行尾不在鼠标所在的那一段，不能直接送到整个逻辑行末。
  if (Math.abs(start.top - end.top) > 1) return null
  // RTL 与混排内容里「行尾」的视觉位置与 LTR 不同，不做修正。
  if (view.textDirectionAt(line.from) !== Direction.LTR || view.bidiSpans(line).length > 1) return null
  if (event.clientX <= end.right) return null
  return line.to
}

function isStructuralMarkdownLine(state: EditorState, lineFrom: number, contentStart: number) {
  for (let node: MdNode | null = syntaxTree(state).resolveInner(Math.min(contentStart, state.doc.length), -1); node; node = node.parent) {
    if (node.name === "FencedCode" || node.name === "CodeBlock" || node.name === "Table") return false
    if (node.name === "Blockquote" || node.name === "ListItem" || /^ATXHeading[1-6]$/.test(node.name)) return true
  }
  for (let node: MdNode | null = syntaxTree(state).resolveInner(lineFrom, 1); node; node = node.parent) {
    if (node.name === "FencedCode" || node.name === "CodeBlock" || node.name === "Table") return false
    if (node.name === "Blockquote" || node.name === "ListItem" || /^ATXHeading[1-6]$/.test(node.name)) return true
  }
  return false
}

// 只用到节点名与父链；按结构声明，避免为类型引入 @lezer/common 显式依赖。
type MdNode = { name: string; parent: MdNode | null }

function isInsideTable(state: EditorState, position: number) {
  for (let node: MdNode | null = syntaxTree(state).resolveInner(position, 1); node; node = node.parent) {
    if (node.name === "Table") return true
  }
  return false
}

export function shouldPasteAsPlainText(state: EditorState) {
  const range = state.selection.main
  const positions = range.empty ? [range.head] : [range.from, Math.max(range.from, range.to - 1)]
  return positions.every((position) => {
    for (let node: MdNode | null = syntaxTree(state).resolveInner(position, 1); node; node = node.parent) {
      if (node.name === "InlineCode" || node.name === "FencedCode" || node.name === "CodeBlock") return true
    }
    return false
  })
}

/**
 * 正文里一个异步落点：上传期间按每次文档变化映射位置，落笔时再校验身份是否还对得上。
 *
 * 两种情况共用同一份结构：零宽书签（拖入、文件选择器 —— 还没有位置，只有一个插入点），
 * 以及粘贴留下的**占位区间**（`text` 就是那一刻写进正文的占位文字）。占位是区间而不是点，
 * 这样用户改过这段文字时能查出来，绝不会覆盖他自己写的内容。
 */
type InsertionMark = {
  doc: EditorState["doc"] | null
  ownsDocument: () => boolean
  anchor?: number
  from: number
  head?: number
  /** 占位文字。为零宽书签时不存在。 */
  text?: string
  to: number
}

/** 占位落点：有区间、也有那一刻写进正文的文字，据此判断用户有没有动过这段内容。 */
type SlotMark = InsertionMark & { text: string }

/** 调用方为一批粘贴图片算好的占位位置（下标与剪贴板 files 对齐，没有占位的项为 null）。 */
export type AttachmentQueueSlotInput = { from: number; text: string } | null

/**
 * 单个引用就地插入的落点（拖入、文件选择器：还没有位置，只有一个插入点）。
 *
 * 与 AttachmentQueueInsertion 的差别只在粒度：那边一批一次落笔、还要处理每一项各自的成败，
 * 这里永远只有一个落点，因此 `insert` 直接返回成没成，调用方不必去翻 outcome。
 */
export type BookmarkInsertion = {
  dispose: () => void
  insert: (markdown: string) => boolean
}

/**
 * 令牌 → 占位标记的对照表。
 *
 * 标记不放进令牌：令牌是要交给队列当不透明值传下去的，里面不该有编辑器内部的可变结构。
 * 放在 WeakMap 里也让「队列丢掉了某个令牌」不会让标记泄漏——键一旦不可达，条目随之消失。
 */
type SlotRegistry = WeakMap<AttachmentQueueSlot, SlotMark>

/** 占位结尾那段说明，重写时先剥掉它：否则重试再次失败就会叠成「失败：…（图片写入失败：…）」。 */
const PLACEHOLDER_NOTE = /（图片写入(?:中|失败|已取消)[^）]*）\s*$/

/**
 * 写失败时就地替换占位的说明。
 *
 * 刻意**不**沿用原来那段占位文字：它写着「写入中」，留着它就是一句与事实相反的假消息。
 * 用「写入失败」开头，用户一眼能看出这张图没进来，也方便全库搜索排查。
 *
 * alt 要留着：占位本来是「示意图（图片写入中…）」，失败后应当是「示意图（图片写入失败：…）」。
 * 把 alt 一起丢掉，用户就再也认不出这里原本是哪张图。
 */
function attachmentFailurePlaceholder(placeholderText: string, reason: string | undefined) {
  const detail = (reason ?? "").trim()
  const note = `图片写入失败${detail ? `：${detail}` : ""}`
  const alt = placeholderText.replace(PLACEHOLDER_NOTE, "").trimEnd()
  return alt ? `${alt}（${note}）` : `（${note}）`
}

/** 把若干条写成功的引用拼成一段降级追加用的 Markdown。 */
function aggregateSnippets(snippets: readonly string[]) {
  const blocks = snippets.map((snippet) => snippet.trimEnd()).filter(Boolean)
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : ""
}

/**
 * 这个占位能不能登记成落点。
 *
 * 正常不会冲突（转换器给每张图分配的文件下标互不相同）。真冲突了就必须丢掉**后一个**，
 * 而不是覆盖前一个：覆盖会让两张占位抢同一个文件、另一个文件没人认领，而正文里那张图的
 * 占位将永远停在「写入中」。丢掉后一个至少还会走降级（追加到笔记末尾），内容不丢。
 *
 * 除了下标，还要挡住区间重叠：占位文字相邻（中间没有其他字符）时，两次替换会互相吃掉
 * 对方刚写进去的引用，最后只剩一张图。
 */
function placeholdersConflict(
  slots: readonly AttachmentQueueSlotInput[],
  fileIndex: number,
  slot: { from: number; text: string },
) {
  if (slots[fileIndex]) return true
  const end = slot.from + slot.text.length
  return slots.some((other) => other !== null && slot.from < other.from + other.text.length && other.from < end)
}

type PasteToken = { undone: boolean; replay?: (view: EditorView) => boolean }
const imagePasteToken = StateEffect.define<PasteToken>()
const imageSlotReplacement = Annotation.define<ChangeSet>()
type ImagePaste = { before: EditorState["doc"]; after: EditorState["doc"]; token: PasteToken }
type ImageReplacement = { from: number; to: number; insert: string }

function replaceImageSlots(view: EditorView, changes: ImageReplacement[], paste?: ImagePaste) {
  const { state } = view
  const replacement = state.changes(changes)
  if (!paste) {
    // 重试替换的是已落地的失败说明，沿用普通的附件撤销行为。
    view.dispatch({ changes: replacement, annotations: isolateHistory.of("full"), userEvent: "input.attachment" })
    return replacement
  }
  const selection = state.selection.map(replacement)
  // 只在最近一次撤销精确对应这批粘贴时合并。两个事务一次提交，外部只收到最终正文。
  let merged = false
  if (paste.after.eq(state.doc)) {
    undo({ state, dispatch: (back) => {
      if (!back.newDoc.eq(paste.before) || !back.effects.some(effect => effect.is(imagePasteToken) && effect.value === paste.token)) return
      const complete = back.state.update({
        changes: back.changes.invert(state.doc).compose(replacement),
        annotations: imageSlotReplacement.of(replacement),
        selection,
        userEvent: "input.paste",
      })
      view.dispatch([back, complete, ...preserveFollowingEdits(state, complete.state, replacement)])
      merged = true
    } })
  }
  if (!merged) {
    // 中间有其他编辑时保留其历史。只把临时文字从历史映射中移除，再独立记录真实图片。
    const clean = state.update({
      changes: changes.map(({ from, to }) => ({ from, to })),
      annotations: Transaction.addToHistory.of(false),
    })
    const complete = clean.state.update({
      changes: changes.map(({ from, insert }) => ({ from: clean.changes.mapPos(from, -1), insert })),
      selection,
      annotations: isolateHistory.of("full"),
      userEvent: "input.attachment",
    })
    view.dispatch([clean, complete])
  }
  return replacement
}

// 写入期间如果连同后续输入一起撤销，新粘贴事务会清空重做分支。
// 将后续编辑映射到图片替换后的坐标，再逐笔退回，保持原有重做顺序和当前正文。
function preserveFollowingEdits(original: EditorState, updated: EditorState, mapping: ChangeSet) {
  const transactions: Transaction[] = []
  while (redo({ state: original, dispatch: (next) => {
    const changes = next.changes.map(mapping)
    mapping = mapping.map(next.changes, true)
    original = next.state
    if (changes.empty && !next.effects.length) return
    const edit = updated.update({
      changes, selection: next.newSelection.map(mapping),
      effects: StateEffect.mapEffects(next.effects, mapping),
      annotations: isolateHistory.of("full"), filter: false,
    })
    transactions.push(edit)
    updated = edit.state
  } })) { /* 逐笔读取原来的重做分支 */ }
  for (let i = transactions.length; i > 0; i--) {
    undo({ state: updated, dispatch: back => {
      transactions.push(back)
      updated = back.state
    } })
  }
  return transactions
}

/**
 * 宿主不受理这批文件（只读、库不支持写附件）时，把已经写进正文的「写入中…」还原成
 * 「无法导入」说明。留着「写入中」是一句不会兑现的承诺，用户会以为再等等就有图。
 */
function restoreImagePlaceholders(view: EditorView, slots: readonly AttachmentQueueSlotInput[], paste: ImagePaste) {
  const { doc } = view.state
  const changes: Array<{ from: number; insert: string; to: number }> = []
  for (const slot of slots) {
    if (!slot) continue
    const to = slot.from + slot.text.length
    // 位置已被用户改动（对不上原文）就跳过：宁可留下一句占位，也不能覆盖他自己写的字。
    if (to > doc.length || doc.sliceString(slot.from, to) !== slot.text) continue
    changes.push({ from: slot.from, insert: "（图片无法导入：未能写入附件）", to })
  }
  if (changes.length === 0) return
  replaceImageSlots(view, changes, paste)
}

// 在表格末行、或紧邻其后的空行插入块时都需要边界，不能只处理文档末尾。
function paragraphSeparatorAt(state: EditorState, position: number) {
  const line = state.doc.lineAt(position)
  if (position === line.to && isInsideTable(state, line.from)) return "\n\n"
  if (!line.text.trim() && line.number > 1 && isInsideTable(state, state.doc.line(line.number - 1).from)) return "\n"
  return ""
}

// 表格会把紧随其后的非空行并进自己，只有隔开一个空行，新写的内容才是独立段落。
export function paragraphSeparatorAtEnd(state: EditorState) {
  const { doc } = state
  const lastLine = doc.line(doc.lines)
  if (lastLine.text.trim() !== "") return isInsideTable(state, lastLine.from) ? "\n\n" : ""
  if (doc.lines < 2) return ""
  const previous = doc.line(doc.lines - 1)
  if (previous.text.trim() === "") return ""
  return isInsideTable(state, previous.from) ? "\n" : ""
}


export const findPlainTextMatches = findTextMatches

function inspectFindInView(view: EditorView | undefined, query: string): MarkdownFindResult {
  if (!view || !query) return { current: 0, total: 0 }
  const search = view.state.field(editorSearchState, false)
  if (search?.config.inSelection && !search.selectionRange) return { current: 0, total: 0, scopeInvalid: true }
  const matches = editorMatches(view.state, query)
  if (!matches.length) return { current: 0, total: 0 }
  const selection = view.state.selection.main
  // 计数刷新只读取文档和选区，不分派事务；输入、撤销和重做不能因此移动光标或抢焦点。
  const selectedIndex = matches.findIndex((match) => match.from === selection.from && match.to === selection.to)
  const followingIndex = matches.findIndex((match) => match.from >= selection.head)
  return { current: (selectedIndex >= 0 ? selectedIndex : followingIndex >= 0 ? followingIndex : 0) + 1, total: matches.length }
}

function findTextInView(
  view: EditorView | undefined,
  query: string,
  direction: "next" | "previous",
  fromStart: boolean,
): MarkdownFindResult {
  if (!view || !query) return { current: 0, total: 0 }
  const search = view.state.field(editorSearchState, false)
  if (search?.config.inSelection && !search.selectionRange) return { current: 0, total: 0, scopeInvalid: true }
  const matches = editorMatches(view.state, query)
  if (matches.length === 0) return { current: 0, total: 0 }

  const selection = view.state.selection.main
  let index = 0
  if (!fromStart && direction === "next") {
    index = matches.findIndex((match) => match.from >= selection.to)
    if (index < 0) index = 0
  } else if (!fromStart) {
    index = matches.length - 1
    while (index >= 0 && matches[index].to > selection.from) index -= 1
    if (index < 0) index = matches.length - 1
  }
  const match = matches[index]
  // 查找栏需要持续接收键盘输入；这里只移动编辑器选区，不抢回输入框焦点。
  view.dispatch({ selection: { anchor: match.from, head: match.to }, scrollIntoView: true })
  return { current: index + 1, total: matches.length }
}

// 工具栏的加粗 / 斜体 / 删除线 / 行内代码按钮走 toggleInlineMark，选区已在对应标记里时可以取消。
const INLINE_MARK_TEMPLATES: Record<string, { kind: InlineMarkKind; placeholder: string }> = {
  "**加粗文字**": { kind: "strong", placeholder: "加粗文字" },
  "*斜体文字*": { kind: "emphasis", placeholder: "斜体文字" },
  "~~删除线文字~~": { kind: "strike", placeholder: "删除线文字" },
  "`行内代码`": { kind: "code", placeholder: "行内代码" },
}

// 工具栏模板 → 包裹选中文字用的前后缀。没有选区时按原模板（含占位文案）整段插入。
const WRAP_TEMPLATES: Record<string, [string, string]> = {
  "**加粗文字**": ["**", "**"],
  "*斜体文字*": ["*", "*"],
  "~~删除线文字~~": ["~~", "~~"],
  "`行内代码`": ["`", "`"],
}

export function formatToolbarText(template: string, selected: string) {
  if (template === "[链接](https://)") {
    const label = selected || "链接"
    const from = label.length + 3
    return { text: `[${label}](https://)`, selection: { from, to: from + 8 } }
  }
  if (template === "\n```\n\n```\n") {
    return { text: `\n\`\`\`\n${selected}\n\`\`\`\n`, selection: { from: 5, to: 5 + selected.length } }
  }
  if (!selected) return { text: template }
  const wrap = WRAP_TEMPLATES[template]
  if (wrap) return { text: `${wrap[0]}${selected}${wrap[1]}` }

  const prefix = template.match(/^\n(#{1,3} |> |- |- \[ \] )$/)?.[1]
  if (prefix) return { text: selected.split("\n").map((line) => `${prefix}${line}`).join("\n") }
  return { text: template }
}


export default MarkdownEditor
