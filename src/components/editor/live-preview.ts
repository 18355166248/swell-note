import { documentReferenceDefinitions } from "@/services/markdown/markdown-reference-links"
import { markdownDestination, resolveDocumentReference } from "@/services/markdown/markdown-reference-links"
import { AttachmentBlockWidget, collectAttachmentBlocks, type AttachmentBlock } from "./unified-attachment"
import { isolateHistory } from "@codemirror/commands"
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language"
import type { Range } from "@codemirror/state"
import { EditorState, Facet, Prec, StateEffect, StateField } from "@codemirror/state"
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view"

import { isImageAssetPath, parseMarkdownNoteHref } from "@/services/markdown/markdown-preview-utils"
import { openExternalUrl } from "@/services/open-external-url"
import { buildImageReference, imageWidthComment, readImageWidthComment, unescapeMarkdownImageText, type ImageWidth } from "@/services/markdown/image-presentation"

import { collectCompatibilityBlocks, CompatibilityBlockWidget, type CompatibilityBlock, type CompatibilityBlockOptions } from "./compatibility-blocks"
import { parseMarkdownTable } from "./markdown-table-model"
import { appendMarkdownImage, type MarkdownImageLoadState, type TableInlineOptions } from "./markdown-table-inline"
import { linkTargetAt, type EditorLinkTap } from "./markdown-input"
import { openImageZoom } from "./image-zoom"
import { TableWidget } from "./markdown-table-widget"
import { collectInlineMath, collectUnifiedRichBlocks, fencedCodeLanguage, InlineMathWidget, UnifiedRichBlockWidget, type UnifiedRichBlock } from "./unified-rich-block"

// Markdown 即时预览：
// 非光标处隐藏语法标记并直接呈现最终样式，源文件始终保持纯文本。
// 还原分两级：块级结构（表格、图片、代码块、引用等）在光标进入该行时整行还原；
// 行内标记（加粗、斜体、行内代码、链接等）只在光标真正落在构造范围内时还原，
// 光标扫过同一行的其他位置不再触发标记重现，行宽也就不会跟着抖动。

// 只用到语法节点的结构信息；这里按结构声明，避免为类型引入 @lezer/common 显式依赖。
type MdSyntaxNode = {
  firstChild: MdSyntaxNode | null
  from: number
  getChild(name: string): MdSyntaxNode | null
  name: string
  nextSibling: MdSyntaxNode | null
  parent: MdSyntaxNode | null
  prevSibling: MdSyntaxNode | null
  to: number
}

// 打开链接是宿主行为：笔记内链交给工作区路由，外部链接默认走浏览器新窗口。
export type LivePreviewOptions = TableInlineOptions & CompatibilityBlockOptions & {
  /**
   * 表格编辑开关。关闭时 tableDecorationsField 不注册（见 markdownLivePreview 的调用方），
   * 表格退回源码形态。这里同时作为「字段可能缺失」的判据，避免读字段时抛错。
   */
  tableEditing?: boolean
  compact?: boolean
}

export type { EditorLinkTap }

export { TableWidget }

// 导出 facet 供上层按 Compartment 分组注册：实时预览与表格装饰分属两个开关，
// 必须能拆开注册，否则关表格会连带关掉整份即时预览。
export const livePreviewOptions = Facet.define<LivePreviewOptions, LivePreviewOptions>({
  combine: (values) => values[0] ?? {},
})

function linkHint(note = false) {
  return `点击打开${note ? "笔记" : "链接"}`
}

// 使用已有 Markdown 语法树读取本任务正文；Task 不包含嵌套子列表。
// 行内代码保持字面文本，链接只读标签，属性赋值不会把正文解释为 HTML。
type TaskLabelLink = { from: number; to: number; labelFrom: number; labelTo: number }

// Lezer 会把带字面嵌套方括号的标签拆为裸 URL 与内部 Link。只在任务名称中，
// 以已有 URL 节点为锚恢复其紧邻的标签边界；不修改语法树或编辑装饰。
function nestedTaskLinkLabels(node: MdSyntaxNode, state: EditorState): TaskLabelLink[] {
  if (node.name !== "Task") return []
  const links: TaskLabelLink[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "URL") continue
    const before = state.sliceDoc(node.from, child.from)
    const close = /\]\(\s*$/.exec(before)
    if (!close) continue
    let depth = 1, open = close.index - 1
    for (; open >= 0; open--) {
      if (before[open] !== "[" && before[open] !== "]") continue
      let escapes = 0
      for (let at = open - 1; at >= 0 && before[at] === "\\"; at--) escapes++
      if (escapes % 2) continue
      depth += before[open] === "]" ? 1 : -1
      if (depth === 0) break
    }
    if (open < 0 || before[open - 1] === "!" || !before.slice(open + 1, close.index).includes("[")) continue
    const tail = /^(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\)))?\s*\)/.exec(state.sliceDoc(child.to, node.to))
    if (!tail) continue
    const from = node.from + open, to = child.to + tail[0].length
    if (links.length && links[links.length - 1].to > from) continue
    links.push({ from, to, labelFrom: from + 1, labelTo: node.from + close.index })
  }
  return links
}

function taskLabelSlice(state: EditorState, from: number, to: number, links: readonly TaskLabelLink[]): string {
  if (!links.length) return state.sliceDoc(from, to)
  let text = "", cursor = from
  for (const link of links) for (const [start, end] of [[link.from, link.labelFrom], [link.labelTo, link.to]]) {
    if (end <= cursor || start >= to) continue
    text += state.sliceDoc(cursor, Math.max(cursor, start))
    cursor = Math.min(to, end)
  }
  return text + state.sliceDoc(cursor, to)
}

function taskBodyText(node: MdSyntaxNode, state: EditorState, links = nestedTaskLinkLabels(node, state)): string {
  const inLabel = links.some((link) => node.from >= link.labelFrom && node.to <= link.labelTo)
  if (inLabel && node.name === "LinkMark") return state.sliceDoc(node.from, node.to)
  if (node.name.endsWith("Mark") || ["TaskMarker", "LinkTitle", "LinkLabel"].includes(node.name)) return ""
  if (node.name === "URL" && node.parent?.name !== "Autolink" && !inLabel) return ""
  if (node.name === "Escape") return state.sliceDoc(node.from + 1, node.to)
  if (node.name === "Entity") {
    return new DOMParser().parseFromString(state.sliceDoc(node.from, node.to), "text/html").body.textContent ?? ""
  }
  let text = "", from = node.from
  for (let child = node.firstChild; child; child = child.nextSibling) {
    text += taskLabelSlice(state, from, child.from, links) + taskBodyText(child, state, links)
    from = child.to
    // Link 的可见正文在标签右括号结束；目的地、title 及其源码空白均不读入。
    if (!inLabel && node.name === "Link" && child.name === "LinkMark" && state.sliceDoc(child.from, child.to) === "]") return text
  }
  return text + taskLabelSlice(state, from, node.to, links)
}

export class TaskCheckboxWidget extends WidgetType {
  readonly readOnly: boolean
  readonly scope: string | undefined

  constructor(
    readonly checked: boolean,
    readonly from: number,
    readonly to: number,
    readonly view: EditorView,
    readonly label = "切换任务状态",
  ) {
    super()
    this.readOnly = view.state.readOnly
    this.scope = view.state.facet(livePreviewOptions).tableStorageKey
  }

  eq(other: TaskCheckboxWidget) {
    return other.checked === this.checked && other.from === this.from && other.to === this.to && other.readOnly === this.readOnly && other.label === this.label && other.scope === this.scope
  }

  toDOM() {
    // 外层只扩触区，input 继续提供原生 checkbox 的键盘和读屏语义。
    const control = document.createElement("span")
    control.className = "cm-md-task-control"
    control.dataset.taskFrom = String(this.from)
    const box = document.createElement("input")
    box.type = "checkbox"
    box.checked = this.checked
    box.className = "cm-md-task-checkbox"
    box.setAttribute("aria-label", this.label)
    control.appendChild(box)
    if (this.readOnly) {
      box.disabled = true
      control.setAttribute("aria-disabled", "true")
      return control
    }
    // 保留编辑焦点与选区；触屏默认动作不在 touchstart 上取消，仍由一次 click 激活。
    control.addEventListener("mousedown", (event) => event.preventDefault())
    let pointer: { id: number; x: number; y: number } | null = null
    let dragged = false
    control.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return
      pointer = null
      // 触屏可能把行间空隙的点吸附到最近控件；只接受实际落在本控件触区的起手。
      const hit = document.elementFromPoint?.(event.clientX, event.clientY)
      dragged = Boolean(typeof document.elementFromPoint === "function" && hit?.closest(".cm-md-task-control") !== control)
      if (dragged) return
      // 取消指针的默认夺焦/折叠选区，touchstart 仍放行，最终只处理浏览器 click。
      event.preventDefault()
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY }
      control.setPointerCapture?.(event.pointerId)
    })
    control.addEventListener("pointermove", (event) => {
      if (pointer?.id === event.pointerId && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 8) dragged = true
    })
    control.addEventListener("pointerup", (event) => { if (pointer?.id === event.pointerId) pointer = null })
    control.addEventListener("pointercancel", () => { pointer = null; dragged = true })
    control.addEventListener("click", (event) => {
      event.preventDefault()
      // 真正拖动后即使回到原控件也不勾选；detail=0 的键盘/程序激活不受旧指针状态影响。
      if (dragged && event.detail > 0) return
      if (!control.isConnected || this.view.state.readOnly) return
      const restoreFocus = this.view.root.activeElement === box
      const transaction = this.view.state.update({ changes: { from: this.from, to: this.to, insert: this.checked ? "[ ]" : "[x]" } })
      this.view.dispatch(transaction)
      // DOM 在 dispatch 内同步更新。仅把原控件持有的焦点交还给同任务的新控件，
      // 不安排延迟恢复；只读/会话更新或另一个控件取得焦点时直接放弃。
      if (!restoreFocus || this.view.state !== transaction.state || !this.view.dom.isConnected || this.view.state.readOnly) return
      const active = this.view.root.activeElement
      if (active !== box && active !== this.view.dom.ownerDocument.body) return
      const replacement = this.view.contentDOM.querySelector<HTMLInputElement>(`.cm-md-task-control[data-task-from="${this.from}"] > input`)
      if (replacement && !replacement.disabled) replacement.focus({ preventScroll: true })
    })
    return control
  }

  ignoreEvent() {
    // 扩展触区是交互控件，不能让 CodeMirror 把 padding 点按解释为源码标记选区。
    return true
  }
}

// 无序列表原来一直露着 `- `/`* `/`+ ` 源码：标题的 #、引用的 >、强调的 ** 都会在光标离开后
// 隐藏并换成最终样式，唯独列表标记从没走这条路，读起来像没做完。这里补上同一套处理，
// 换成一个不可编辑的圆点，光标进入该行时和其他标记一样还原成原始字符。
export class ListBulletWidget extends WidgetType {
  toDOM() {
    const bullet = document.createElement("span")
    bullet.className = "cm-md-bullet"
    bullet.setAttribute("aria-hidden", "true")
    return bullet
  }

  ignoreEvent() {
    return true
  }
}

const listBulletWidget = new ListBulletWidget()

// 实体在源码中可能是多个字符，但结果态只显示解码后的纯文本。Widget 只写 textContent，
// 即使实体解码结果形似 HTML，也不会被浏览器当成标签或事件属性执行。
export class MarkdownTextWidget extends WidgetType {
  constructor(readonly text: string) { super() }

  eq(other: MarkdownTextWidget) { return other.text === this.text }

  toDOM() {
    const span = document.createElement("span")
    span.className = "cm-md-decoded-text"
    span.textContent = this.text
    return span
  }

  ignoreEvent() { return true }
}

// 表单独占图片操作区，避免窄屏上键盘弹起后还要绕过尺寸、删除等按钮。
function openImageForm(view: EditorView, tools: HTMLElement, trigger: HTMLButtonElement, inputs: HTMLInputElement[], applyLabel: string, cancelLabel: string, save: () => void) {
  const actions = Array.from(tools.children)
  const form = document.createElement("span")
  form.className = "cm-md-image-form"
  const apply = document.createElement("button"), cancel = document.createElement("button")
  apply.type = cancel.type = "button"
  apply.textContent = applyLabel
  cancel.textContent = cancelLabel
  const original = inputs.map((input) => input.value)
  const dismiss = () => {
    tools.replaceChildren(...actions)
    view.requestMeasure()
    trigger.focus({ preventScroll: true })
  }
  const submit = () => {
    // 原样保存时不重写引用式图片，也不产生空的撤销记录。
    if (inputs.every((input, index) => input.value === original[index])) return dismiss()
    save()
    // 地址去掉首尾空格后也可能没有变化，此时旧表单不会随装饰重建卸载。
    if (form.isConnected && inputs.every((input) => input.validity.valid)) dismiss()
  }
  apply.addEventListener("click", submit)
  cancel.addEventListener("click", dismiss)
  for (const input of inputs) {
    input.enterKeyHint = "done"
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === "Enter") { event.preventDefault(); submit() }
      if (event.key === "Escape") { event.preventDefault(); dismiss() }
    })
  }
  form.append(...inputs, apply, cancel)
  tools.replaceChildren(form)
  view.requestMeasure()
  inputs[0].focus()
  inputs[0].select()
}

const pendingImageReads = new WeakMap<HTMLElement, IntersectionObserver>()

// 编辑态原本把 ![alt](src) 原样摊成源码，图多的笔记等于在看源文件。
// 光标不在这一行时换成真实图片，光标一进来立刻还原成可编辑的原文，源文件始终不变。
export class MarkdownImageWidget extends WidgetType {
  constructor(
    readonly alt: string,
    readonly source: string,
    readonly block: boolean,
    readonly options: LivePreviewOptions,
    readonly from?: number,
    readonly to?: number,
    readonly title?: string,
    readonly readOnly = false,
    readonly width?: ImageWidth,
  ) {
    super()
  }

  eq(other: MarkdownImageWidget) {
    // 同文笔记换库时源码位置相同，仍须换掉持有旧库解析器的图片 DOM。
    return other.source === this.source && other.alt === this.alt && other.block === this.block && other.from === this.from && other.to === this.to && other.title === this.title && other.readOnly === this.readOnly && other.width === this.width && (other.options.assetScope ?? other.options.tableStorageKey) === (this.options.assetScope ?? this.options.tableStorageKey)
  }

  toDOM(view: EditorView) {
    const host = document.createElement("span")
    host.className = this.block ? "cm-md-image cm-md-image-block" : "cm-md-image"
    host.title = unescapeMarkdownImageText(this.title ?? this.alt) || this.source
    const width = this.width === "auto" ? undefined : this.width
    if (width) { host.style.width = `${width}px`; host.style.maxWidth = "100%" }
    let imageState: MarkdownImageLoadState = "loading"
    let viewButton: HTMLButtonElement | undefined
    let retryButton: HTMLButtonElement | undefined
    let tools: HTMLSpanElement | undefined
    const syncImageTools = () => {
      host.dataset.imageStatus = imageState
      if (viewButton) viewButton.hidden = imageState !== "loaded"
      if (retryButton) retryButton.hidden = imageState !== "error"
    }
    const updateImageState = (state: MarkdownImageLoadState) => {
      imageState = state
      syncImageTools()
      // Blob 解析和图片解码都会异步改变块高，显式通知 CodeMirror 重测，避免下方光标看似卡在旧位置。
      if (host.isConnected) view.requestMeasure()
    }
    const openPreview = (image: HTMLImageElement, origin: HTMLElement) => {
      if (!image.src) return
      origin.focus({ preventScroll: true })
      openImageZoom(image.src, this.alt, origin, view.contentDOM)
    }
    // 图片本体也是主要查看入口；事件留在 widget 内处理，避免 CodeMirror 把点击误解为源码定位。
    host.addEventListener("click", (event) => {
      const image = event.target instanceof HTMLImageElement ? event.target : null
      if (image) openPreview(image, image)
    })
    host.addEventListener("keydown", (event) => {
      const image = event.target instanceof HTMLImageElement ? event.target : null
      if (!image || event.key !== "Enter" && event.key !== " ") return
      event.preventDefault()
      event.stopPropagation()
      openPreview(image, image)
    })
    host.addEventListener("load", (event) => {
      const image = event.target instanceof HTMLImageElement ? event.target : null
      if (!image) return
      image.tabIndex = 0
      image.setAttribute("role", "button")
      image.setAttribute("aria-label", `查看图片：${this.alt || this.source}`)
    }, true)
    if (this.from !== undefined && this.to !== undefined) {
      const sourceText = view.state.sliceDoc(this.from, this.to)
      const imageTools = document.createElement("span")
      tools = imageTools
      imageTools.className = "cm-md-image-tools"
      imageTools.dataset.imageFrom = String(this.from)
      imageTools.setAttribute("role", "group")
      imageTools.setAttribute("aria-label", "图片操作")
      const button = (label: string, run: () => void) => {
        const button = document.createElement("button")
        button.type = "button"; button.textContent = label
        button.dataset.imageAction = label
        button.addEventListener("mousedown", (event) => event.preventDefault())
        button.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); run() })
        imageTools.append(button)
        return button
      }
      const replace = (text: string, returnTo?: "说明" | "更换" | "图片宽度") => {
        // 浮层操作只作用于创建时的图片；源文本变化时拒绝覆盖新内容。
        if (!host.isConnected || view.state.readOnly || view.state.sliceDoc(this.from!, this.to!) !== sourceText) return
        if (text === sourceText) return
        const transaction = view.state.update({ changes: { from: this.from!, to: this.to!, insert: text }, userEvent: "input.image", annotations: isolateHistory.of("full") })
        view.dispatch(transaction)
        if (view.state !== transaction.state || !view.dom.isConnected) return
        // 手机回到正文会唤起键盘、滚向旧光标，优先把焦点交还原位置的图片操作。
        if (returnTo && view.state.facet(livePreviewOptions).compact) {
          const action = view.contentDOM.querySelector<HTMLElement>(`[data-image-from="${this.from}"] [data-image-action="${returnTo}"]`)
          if (action) { action.focus({ preventScroll: true }); return }
        }
        // select/button/input 会随装饰重建而卸载，主动把焦点交还编辑器，不能落到 body。
        view.focus()
      }
      viewButton = button("查看", () => { const image = host.querySelector("img"); if (image?.src) openPreview(image, viewButton!) })
      retryButton = button("重试", () => {
        const imageHost = document.createElement("span")
        host.querySelectorAll(":scope > img, :scope > .cm-md-table-asset-state, :scope > .cm-md-image-retry").forEach((element) => element.remove())
        imageHost.className = "cm-md-image-retry"
        host.prepend(imageHost)
        appendMarkdownImage(imageHost, this.alt, this.source, this.options, undefined, `${this.options.assetScope ?? this.options.tableStorageKey ?? "editor"}:retry:${Date.now()}`, updateImageState)
        // 键盘激活后按钮会在加载期隐藏；立刻把焦点交回原编辑器，避免落到 document.body。
        view.focus()
      })
      if (!this.readOnly) {
        button("编辑引用", () => {
          // live preview 只会为零宽光标还原源码；选中整段会保持图片态，导致按钮看似无响应。
          view.dispatch({ selection: { anchor: this.from! }, scrollIntoView: true })
          view.focus()
        })
        const sizes = document.createElement("select")
        sizes.setAttribute("aria-label", "图片宽度")
        sizes.dataset.imageAction = "图片宽度"
        for (const [value, label] of [["", "自适应"], ["240", "小 · 240"], ["480", "中 · 480"], ["720", "大 · 720"]]) {
          const option = document.createElement("option"); option.value = value; option.textContent = label; sizes.append(option)
        }
        if (width && ![240, 480, 720].includes(width)) {
          const custom = document.createElement("option"); custom.value = String(width); custom.textContent = `当前 · ${width}`; sizes.append(custom)
        }
        sizes.value = width ? String(width) : ""
        sizes.addEventListener("change", () => {
          // 改尺寸保留整条原始引用（含 title、转义和路径）；只替换独立的宽度注释。
          const reference = this.width === undefined ? sourceText : sourceText.slice(0, -imageWidthComment(this.width).length)
          replace(reference + imageWidthComment(sizes.value ? Number(sizes.value) : "auto"), "图片宽度")
        })
        imageTools.append(sizes)
        const captionButton = button("说明", () => {
          const altInput = document.createElement("input"), titleInput = document.createElement("input")
          altInput.value = unescapeMarkdownImageText(this.alt); altInput.setAttribute("aria-label", "图片替代文字")
          titleInput.value = unescapeMarkdownImageText(this.title ?? ""); titleInput.setAttribute("aria-label", "图片说明")
          altInput.placeholder = "替代文字"; titleInput.placeholder = "悬停说明"
          openImageForm(view, imageTools, captionButton, [altInput, titleInput], "保存说明", "取消说明", () => {
            replace(buildImageReference(altInput.value, this.source, titleInput.value, this.width), "说明")
          })
        })
        const replaceButton = button("更换", () => {
          const input = document.createElement("input")
          input.value = this.source
          input.setAttribute("aria-label", "图片地址或附件路径")
          input.autocapitalize = "none"
          input.spellcheck = false
          input.addEventListener("input", () => input.setCustomValidity(""))
          openImageForm(view, imageTools, replaceButton, [input], "应用", "取消", () => {
            const path = input.value.trim()
            if (!path || /[\n\r<>]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path) && !/^https?:/i.test(path)) {
              input.setCustomValidity("请输入附件路径或 HTTP(S) 地址")
              input.reportValidity()
              return
            }
            replace(buildImageReference(unescapeMarkdownImageText(this.alt), path, unescapeMarkdownImageText(this.title ?? ""), this.width), "更换")
          })
        })
        button("删除", () => replace(""))
      }
      syncImageTools()
    }
    // 资源身份优先作为缓存作用域；旧调用方仍可沿用 tableStorageKey，不同库的同名路径不会串。
    const observer = appendMarkdownImage(host, this.alt, this.source, this.options, undefined, this.options.assetScope ?? this.options.tableStorageKey ?? "editor", updateImageState, true)
    if (observer) pendingImageReads.set(host, observer)
    const immediateImage = host.querySelector("img")
    if (immediateImage) {
      immediateImage.tabIndex = 0
      immediateImage.setAttribute("role", "button")
      immediateImage.setAttribute("aria-label", `查看图片：${this.alt || this.source}`)
    }
    if (tools) host.append(tools)
    return host
  }

  destroy(host: HTMLElement) {
    pendingImageReads.get(host)?.disconnect()
    pendingImageReads.delete(host)
  }

  // 图片、工具栏和键盘入口都由 widget 自己处理，避免 CodeMirror 同时改动选区。
  ignoreEvent() {
    return true
  }
}

// 拖选（含触摸端长按选词）一旦让标记跟着选区显隐，行高行宽会实时变化，拖动中的选区落点、
// 贴着选区的操作条都会跟着跳，鼠标选区还会出现对不上可见文字的残影。
// 普通拖选保持渲染态，链接命令选中的地址单独处理。
function collectCursorPositions(state: EditorState) {
  const positions: number[] = []
  for (const range of state.selection.ranges) {
    if (range.empty) positions.push(range.head)
  }
  return positions
}

function collectCursorLines(state: EditorState) {
  const lines = new Set<number>()
  for (const position of collectCursorPositions(state)) {
    lines.add(state.doc.lineAt(position).number)
  }
  return lines
}

// 链接命令会精确选中 URL。若仍隐藏这段源码，浏览器会把输入追加到链接后面。
function selectedLinkUrlStart(state: EditorState) {
  const range = state.selection.main
  if (state.readOnly || range.empty) return
  const node = syntaxTree(state).resolveInner(range.from, 1)
  if (node.name === "URL" && node.parent?.name === "Link" && node.from === range.from && node.to === range.to) return node.from
}

function cursorPositionsKey(state: EditorState) {
  return `${collectCursorPositions(state).join(",")}:${selectedLinkUrlStart(state) ?? ""}`
}

function cursorLineChecker(state: EditorState) {
  const cursorLines = collectCursorLines(state)
  // 节点跨多行时，只要任一行处于选区就保持原样，避免只隐藏一半标记。
  return (from: number, to: number) => {
    const fromLine = state.doc.lineAt(from).number
    const toLine = state.doc.lineAt(to).number
    for (let number = fromLine; number <= toLine; number += 1) {
      if (cursorLines.has(number)) return true
    }
    return false
  }
}

// 行内标记（**、*、~~、`、链接括号等）按「相交才还原」收窄：光标落在构造范围内才还原，
// 只是扫过同一行的其他位置时标记保持隐藏，不再出现整行标记重现导致的行宽抖动。
// 边界算相交：光标贴着构造边缘继续输入时，标记必须保持可见。
function cursorRangeChecker(state: EditorState) {
  const positions = collectCursorPositions(state)
  return (from: number, to: number) => positions.some((position) => position >= from && position <= to)
}

// 列表 / 任务标记的还原判断用「左闭右开」：光标只有真正进入标记内部（含标记正前方，准备改标记）
// 才还原源码；停在标记后面的文字起点——回车续写出的新列表项光标正是落在这里——仍然显示
// 圆点 / 勾选框，连续记录时左侧不会每新增一行就闪出 `- ` 源码。
function cursorMarkChecker(state: EditorState) {
  const positions = collectCursorPositions(state)
  return (from: number, to: number) => positions.some((position) => position >= from && position < to)
}

type DocRange = { from: number; to: number }

// 隐藏标记时把紧随其后的空格一起收进去，行首才不会留下一个孤零零的缩进。
function skipSpacesAfter(state: EditorState, position: number) {
  const line = state.doc.lineAt(position)
  let end = position
  while (end < line.to && state.sliceDoc(end, end + 1) === " ") end += 1
  return end
}

// 逐层下探收集引用块里的全部 QuoteMark；嵌套的引用块留给它自己那一轮处理，
// 否则内层的标记会被隐藏两次，也会绕开内层自己的光标判断。
function hideQuoteMarks(blockquote: MdSyntaxNode, hide: (node: MdSyntaxNode) => void) {
  for (let child = blockquote.firstChild; child; child = child.nextSibling) {
    if (child.name === "QuoteMark") hide(child)
    else if (child.name !== "Blockquote") hideQuoteMarks(child, hide)
  }
}

// frontmatter 在 CommonMark 里没有对应节点：首行 --- 被解析成分割线，其余属性行被并入 SetextHeading2。
// 先单独识别整段范围，避免属性区被放大成标题、分隔线被隐藏，同时保持纯文本可编辑。
const frontmatterFencePattern = /^---\s*$/

function findFrontmatterRange(state: EditorState): DocRange | null {
  if (state.doc.lines < 2) return null
  const first = state.doc.line(1)
  if (!frontmatterFencePattern.test(first.text)) return null
  for (let number = 2; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number)
    if (frontmatterFencePattern.test(line.text)) return { from: first.from, to: line.to }
  }
  // 没有闭合分隔行时不算 frontmatter，按普通正文渲染。
  return null
}

// 以下双链逻辑只服务旧 Vault 的编辑显示；围栏代码块与行内代码必须保持原文，避免改变代码语义。
function isInsideCode(state: EditorState, position: number) {
  for (let node: MdSyntaxNode | null = syntaxTree(state).resolveInner(position, 1); node; node = node.parent) {
    if (node.name.includes("Code")) return true
  }
  return false
}

function isInsideParsedLinkOrCode(state: EditorState, position: number) {
  for (let node: MdSyntaxNode | null = syntaxTree(state).resolveInner(position, 1); node; node = node.parent) {
    // 图片的 URL 同样由图片装饰接管，裸链接扫描不能再往里插一层链接装饰。
    if (node.name.includes("Code") || node.name === "Link" || node.name === "Autolink" || node.name === "Image") return true
  }
  return false
}

// [[笔记|别名]] 不属于 CommonMark，语法树只会拆成普通文本与不带 URL 的 Link 节点，
// 因此按可见范围做正则扫描，跳过代码与 frontmatter 后单独装饰。
const wikiLinkPattern = /(!?)\[\[([^\[\]\n]+)\]\]/g

function decorateWikiLinks(
  state: EditorState,
  from: number,
  to: number,
  isLineActive: (from: number, to: number) => boolean,
  isCursorTouching: (from: number, to: number) => boolean,
  frontmatter: DocRange | null,
  push: (decoration: Range<Decoration>) => void,
) {
  for (const match of state.sliceDoc(from, to).matchAll(wikiLinkPattern)) {
    const start = from + (match.index ?? 0)
    const end = start + match[0].length
    if (frontmatter && start < frontmatter.to && end > frontmatter.from) continue
    if (isInsideCode(state, start + match[1].length + 2)) continue

    // 后接 Markdown 目标的是历史混合图片语法，由图片装饰器统一接管。
    if (match[1] && state.sliceDoc(end, end + 1) === "(") continue
    if (match[1]) {
      // ![[图.png|300]] 这类图片嵌入按图片渲染；别名部分只是显示尺寸，不参与路径解析。
      const embedTarget = match[2].split("|", 1)[0].trim()
      if (embedTarget && isImageAssetPath(embedTarget) && !isLineActive(start, end)) {
        const line = state.doc.lineAt(start)
        push(Decoration.replace({
          widget: new MarkdownImageWidget(embedTarget, embedTarget, line.text.trim() === match[0], state.facet(livePreviewOptions), undefined, undefined, undefined, state.readOnly),
        }).range(start, end))
        continue
      }
      // 笔记嵌入在编辑器里没有等价的渲染形态，只上色不隐藏标记，避免与普通链接混淆。
      push(Decoration.mark({ class: "cm-md-wiki-embed" }).range(start, end))
      continue
    }

    const value = match[2]
    const pipe = value.indexOf("|")
    const target = (pipe < 0 ? value : value.slice(0, pipe)).trim()
    if (!target) continue
    // 双链是行内构造：光标落在链接范围内才还原源码，同一行的其他位置不再触发显隐。
    const active = isCursorTouching(start, end)
    push(Decoration.mark({ class: "cm-md-wiki-link" }).range(start, end))

    const labelStart = pipe < 0 ? start + 2 : start + 2 + pipe + 1
    const labelEnd = end - 2
    if (labelStart >= labelEnd) continue
    // 只把可见文字设为跳转热区；编辑态仍可点击括号或目标源码定位修改。
    push(Decoration.mark({
      attributes: { "data-wiki-target": target, title: linkHint(true) },
      class: "cm-md-link-actionable",
    }).range(labelStart, labelEnd))

    if (active) continue
    // 有别名时连同目标与竖线一起隐藏，只留别名。
    push(Decoration.replace({}).range(start, labelStart))
    push(Decoration.replace({}).range(end - 2, end))
  }
}

// 只有明确的外链协议才挂可点击属性，相对路径与自定义协议留给源码编辑。
const externalHrefPattern = /^(?:https?|mailto):/i
const bareUrlPattern = /https?:\/\/[^\s<>]+/gi
const bareUrlTrailingPunctuation = /[.,;!?，。；！？、]+$/

function decorateBareUrls(
  state: EditorState,
  from: number,
  to: number,
  frontmatter: DocRange | null,
  push: (decoration: Range<Decoration>) => void,
) {
  for (const match of state.sliceDoc(from, to).matchAll(bareUrlPattern)) {
    const rawHref = match[0]
    const href = rawHref.replace(bareUrlTrailingPunctuation, "")
    if (!href) continue
    const start = from + (match.index ?? 0)
    const end = start + href.length
    if (frontmatter && start < frontmatter.to && end > frontmatter.from) continue
    // 正式 Markdown 链接和代码区域由语法树处理，裸 URL 扫描只补齐 GFM 自动链接。
    if (isInsideParsedLinkOrCode(state, start + 1)) continue
    push(Decoration.mark({
      attributes: { "data-md-href": href, title: linkHint() },
      class: "cm-md-link cm-md-link-actionable",
    }).range(start, end))
  }
}

function openExternalLink(href: string, options: LivePreviewOptions) {
  if (options.onOpenExternalLink) {
    options.onOpenExternalLink(href)
    return
  }
  void openExternalUrl(href)
}

// 桌面端 mousedown 与触屏合成的 click 会先后触发，去重避免一次点按跳转两次。
let lastLinkActivationAt = 0

// 移动端（宿主注册了 onLinkTap）点按 [文字](地址) 链接时不直接跳转，把链接结构与
// 跳转目标上抛给宿主弹出「打开 / 编辑 / 移除」菜单。裸 URL、[[双链]] 与图片没有可
// 编辑的链接节点，维持原有单击打开行为。
function interceptLinkTap(event: MouseEvent, view: EditorView) {
  const onLinkTap = view.state.facet(livePreviewOptions).onLinkTap
  if (!onLinkTap) return false
  const element = event.target instanceof Element ? event.target : null
  if (!element) return false
  const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false)
  if (position === null) return false
  const target = linkTargetAt(view.state, position, position)
  if (!target) return false
  const href = element.closest("[data-md-href]")?.getAttribute("data-md-href") ?? undefined
  const noteTarget = element.closest("[data-md-note-target]")?.getAttribute("data-md-note-target") ?? undefined
  return onLinkTap({ hadFocus: view.hasFocus, href, noteTarget, target })
}

function activateActionableLink(element: Element, options: LivePreviewOptions) {
  if (!openActionableLink(element, options)) return false
  lastLinkActivationAt = Date.now()
  return true
}

function openActionableLink(element: Element, options: LivePreviewOptions) {
  const noteTarget = element.closest("[data-wiki-target]")?.getAttribute("data-wiki-target")
    || element.closest("[data-md-note-target]")?.getAttribute("data-md-note-target")
  if (noteTarget) {
    options.onOpenWikiLink?.(noteTarget)
    return true
  }

  const href = element.closest("[data-md-href]")?.getAttribute("data-md-href")
  if (!href) return false
  openExternalLink(href, options)
  return true
}

// 未完成的语法树不能当成「不是链接」：basicSetup 的后续命令会改正文。
// 每个编辑器只留一个待处理请求，短时间片重试；切笔记的 setState 会销毁此插件。
const pendingLinkActivation = ViewPlugin.fromClass(class {
  pending: EditorState | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private attempts = 0

  constructor(private view: EditorView) {}

  defer(state: EditorState) {
    this.pending = state
    this.attempts = 0
    this.schedule()
  }

  cancel() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.pending = null
  }

  private schedule() {
    this.timer = setTimeout(() => this.retry(), 25)
  }

  private retry() {
    this.timer = undefined
    const request = this.pending
    const state = this.view.state
    if (!request || !this.view.dom.isConnected || !this.view.hasFocus
      || state.doc !== request.doc || !state.selection.eq(request.selection)
      || state.facet(livePreviewOptions) !== request.facet(livePreviewOptions)) {
      this.cancel()
      return
    }
    const tree = ensureSyntaxTree(state, Math.min(state.selection.main.head + 1, state.doc.length), 10)
    if (tree) {
      this.cancel()
      // 异步阶段只允许打开，确定为非链接后也不能补执行修改正文的默认命令。
      openParsedLinkAtCursor(state, tree)
    } else if (++this.attempts < 8) {
      this.schedule()
    } else {
      this.cancel()
      this.view.dispatch({ effects: EditorView.announce.of("内容仍在解析，请稍后再试") })
    }
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.selectionSet
      || update.state.readOnly !== update.startState.readOnly
      || update.state.facet(livePreviewOptions) !== update.startState.facet(livePreviewOptions)) this.cancel()
  }

  destroy() { this.cancel() }
}, {
  eventHandlers: { blur(_event, view) { view.plugin(pendingLinkActivation)?.cancel() } },
})

function openLinkAtCursor(view: EditorView) {
  const pending = view.plugin(pendingLinkActivation)
  // 自动重复按键复用同一次请求，不累积解析工作或多个晚到的打开动作。
  if (pending?.pending) return true
  const state = view.state
  const position = state.selection.main.head
  const frontmatter = findFrontmatterRange(state)
  if (frontmatter && position <= frontmatter.to) return false
  // 链接地址、括号和 title 都属于同一个语法节点，不能依赖仅覆盖标签的 DOM 热区。
  const tree = ensureSyntaxTree(state, Math.min(position + 1, state.doc.length), 50)
  if (!tree) {
    pending?.defer(state)
    return true
  }
  return openParsedLinkAtCursor(state, tree)
}

function openParsedLinkAtCursor(state: EditorState, tree: NonNullable<ReturnType<typeof ensureSyntaxTree>>) {
  const position = state.selection.main.head
  type Target = DocRange & { href?: string; noteTarget?: string }
  const candidates: Target[] = []
  const excluded = (at: number, parsedLinks = false) => {
    for (let node: MdSyntaxNode | null = tree.resolveInner(at, 1); node; node = node.parent) {
      if (node.name.includes("Code") || node.name === "Image") return true
      if (parsedLinks && (node.name === "Link" || node.name === "Autolink")) return true
    }
    return false
  }
  // 左右两侧都检查：链接首尾边界仍可打开；两个链接相接时，先选包含右侧字符的链接。
  for (const side of [1, -1] as const) {
    let link: MdSyntaxNode | null = null
    let blocked = false
    for (let node: MdSyntaxNode | null = tree.resolveInner(position, side); node; node = node.parent) {
      // 标签自身可以含行内代码；只有包住链接的代码区域或图片才禁止打开。
      if (node.name === "Image" || (link && node.name.includes("Code"))) { blocked = true; break }
      if (!link && (node.name === "Link" || node.name === "Autolink")) link = node
    }
    if (blocked || !link) continue
    const url = link.getChild("URL")
    const href = url ? markdownDestination(state.sliceDoc(url.from, url.to)) : resolveDocumentReference(link, state.doc)?.source
    if (!href) continue
    const noteTarget = parseMarkdownNoteHref(href)
    if (noteTarget) candidates.push({ from: link.from, to: link.to, noteTarget })
    else if (externalHrefPattern.test(href)) candidates.push({ from: link.from, to: link.to, href })
  }
  // wiki 与裸 URL 沿用显示层的范围、协议和代码排除规则；只扫描光标所在行。
  const line = state.doc.lineAt(position)
  for (const match of line.text.matchAll(wikiLinkPattern)) {
    const from = line.from + match.index
    const to = from + match[0].length
    if (match[1] || position < from || position > to || excluded(from + 2)) continue
    const noteTarget = match[2].split("|", 1)[0].trim()
    if (noteTarget) candidates.push({ from, to, noteTarget })
  }
  for (const match of line.text.matchAll(bareUrlPattern)) {
    const href = match[0].replace(bareUrlTrailingPunctuation, "")
    const from = line.from + match.index
    const to = from + href.length
    if (href && from <= position && position <= to && !excluded(from + 1, true)) candidates.push({ from, to, href })
  }
  const target = candidates.find(({ from, to }) => from <= position && position < to)
    ?? candidates.find(({ to }) => to === position)
  if (!target) return false
  const options = state.facet(livePreviewOptions)
  if (target.noteTarget) options.onOpenWikiLink?.(target.noteTarget)
  else openExternalLink(target.href!, options)
  return true
}

// basicSetup 的 Mod+Enter 会插入空行：链接与解析未知时消费按键；
// 已解析的普通段落返回 false，保留默认命令。两种修饰键沿用原有跨平台行为。
const markdownLinkKeymap = Prec.high(keymap.of([
  { key: "Cmd-Enter", run: openLinkAtCursor },
  { key: "Ctrl-Enter", run: openLinkAtCursor },
]))

// 表格整块替换属于块级装饰，CodeMirror 要求块级装饰由 StateField 提供，插件只能携带行内装饰。
type TableBlock = { from: number; source: string; to: number; displayTo: number; referenceDefinitions?: ReturnType<typeof documentReferenceDefinitions> }

function collectTableBlocks(state: EditorState): TableBlock[] {
  const blocks: TableBlock[] = []

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "Table") return
      // 块替换必须覆盖整行，范围取首行行首到末行行尾。
      const firstLine = state.doc.lineAt(node.from)
      const lastLine = state.doc.lineAt(node.to)
      const source = state.sliceDoc(firstLine.from, lastLine.to)
      if (!parseMarkdownTable(source)) return
      // 第一条空白行是 Markdown 结束表格所必需的结构，不作为可见正文行。
      // 文末唯一空行仍保留为输入入口；多余空行属于用户留白，不能一起隐藏。
      const separator = lastLine.number < state.doc.lines ? state.doc.line(lastLine.number + 1) : null
      const displayTo = separator && !separator.text.trim() && separator.number < state.doc.lines ? separator.to : lastLine.to
      blocks.push({ from: firstLine.from, source, to: lastLine.to, displayTo, referenceDefinitions: source.includes("[") ? documentReferenceDefinitions(state.doc) : undefined })
      return false
    },
  })

  return blocks
}

// 网格下方的空行是正文输入区，也是 Markdown 结束表格的唯一分隔。
// 输入占用它时补留一行，否则无竖线的后续段落也可能被 GFM 当作表格行。
// 与原输入合并成一个事务，光标随映射移动，撤销同时恢复原来的空行。
const preserveTableParagraphBoundary = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || !transaction.isUserEvent("input") || transaction.isUserEvent("input.table")) return transaction
  const state = transaction.startState
  const boundaries = new Set<number>()
  transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    if (!inserted.length) return
    const line = state.doc.lineAt(from)
    if (line.number === 1 || line.text.trim() || to > line.to) return
    const position = transaction.changes.mapPos(line.from, -1)
    if (!transaction.newDoc.lineAt(position).text.trim()) return
    const previous = state.doc.line(line.number - 1)
    let node = (ensureSyntaxTree(state, previous.to, 50) ?? syntaxTree(state)).resolveInner(previous.to, -1)
    for (;;) {
      if (node.name === "Table" && node.to === previous.to) {
        boundaries.add(position)
        break
      }
      if (!node.parent) break
      node = node.parent
    }
  })
  if (!boundaries.size) return transaction
  return [transaction, { changes: [...boundaries].sort((a, b) => a - b).map(from => ({ from, insert: "\n" })), sequential: true }]
})

// RangeSet 没有值相等接口，用位置加原文构成轻量 key；只比长度会漏掉同步合并、
// 撤销等带来的等长改写，导致表格继续渲染旧内容。
function tableBlocksKey(blocks: TableBlock[], readOnly: boolean, tableStorageKey?: string) {
  // 同文表格换笔记时资源与宽度偏好身份仍会改变，不能只靠源码判断是否刷新。
  return `${JSON.stringify(tableStorageKey)}|${readOnly ? "locked" : "editable"}|${blocks.map((block) => `${block.from}:${block.to}:${block.displayTo}:${block.source.length}:${block.source}:${JSON.stringify([...block.referenceDefinitions ?? []])}`).join("|")}`
}

// 块级替换会把紧贴它两端的插入并进自己的范围：在表格末尾换行或补空行后，
// 新起的一行会被留在 Widget 里，既看不见也落不下光标。原文没变时 key 是相同的，
// 因此还要比对装饰的实际范围，错位就重建。
function tableDecorationsDrifted(state: EditorState, blocks: TableBlock[]) {
  // 表格编辑被 Compartment 关掉时该字段不存在，此时没有可漂移的装饰。
  const current = state.field(tableDecorationsField, false)
  if (!current) return false
  const ranges: DocRange[] = []
  current.between(0, state.doc.length, (from, to) => {
    ranges.push({ from, to })
  })
  if (ranges.length !== blocks.length) return true
  return blocks.some((block, index) => ranges[index].from !== block.from || ranges[index].to !== block.displayTo)
}

function tableBlocksDecorations(blocks: TableBlock[], view: EditorView): DecorationSet {
  return Decoration.set(
    blocks.map((block, tableIndex) =>
      Decoration.replace({
        block: true,
        // 块级替换节点在不同浏览器中通过 posAtDOM 可能映射到范围末端，直接传递解析得到的源码起点。
        widget: new TableWidget(block.source, view, block.from, block.to, { ...view.state.facet(livePreviewOptions), referenceDefinitions: block.referenceDefinitions }, tableIndex),
      }).range(block.from, block.displayTo),
    ),
    true,
  )
}

const setTableDecorations = StateEffect.define<DecorationSet>()

const tableDecorationsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const effect = transaction.effects.find((candidate) => candidate.is(setTableDecorations))
    return effect ? effect.value : value.map(transaction.changes)
  },
  provide: (field) => EditorView.decorations.from(field),
})

type UnifiedBlockDescriptor =
  | { block: CompatibilityBlock; family: "compatibility" }
  | { block: UnifiedRichBlock; family: "rich" }
  | { block: AttachmentBlock; family: "attachment" }

const compatibilityBlockCache = new WeakMap<object, { blocks: CompatibilityBlock[]; tree: object }>()

function compatibilityBlocksFor(state: EditorState) {
  const tree = syntaxTree(state)
  const cached = compatibilityBlockCache.get(state.doc)
  if (cached?.tree === tree) return cached.blocks
  const blocks = collectCompatibilityBlocks(state)
  compatibilityBlockCache.set(state.doc, { blocks, tree })
  return blocks
}

function collectUnifiedBlocks(state: EditorState): UnifiedBlockDescriptor[] {
  const candidates: UnifiedBlockDescriptor[] = [
    ...collectAttachmentBlocks(state).filter((block) => !state.selection.ranges.some((range) => !range.empty && range.from <= block.from && range.to >= block.to)).map((block): UnifiedBlockDescriptor => ({ block, family: "attachment" })),
    ...collectUnifiedRichBlocks(state).map((block): UnifiedBlockDescriptor => ({ block, family: "rich" })),
    ...compatibilityBlocksFor(state).map((block): UnifiedBlockDescriptor => ({ block, family: "compatibility" })),
  ].sort((left, right) => left.block.from - right.block.from || right.block.to - left.block.to)
  const blocks: UnifiedBlockDescriptor[] = []
  for (const candidate of candidates) {
    if (!blocks.some((current) => candidate.block.from < current.block.to && candidate.block.to > current.block.from)) blocks.push(candidate)
  }
  return blocks
}

function richBlocksKey(blocks: readonly UnifiedBlockDescriptor[], readOnly: boolean, assetScope?: string) {
  // 同文笔记可能属于不同库；资源身份改变也必须重建附件与兼容块，释放旧库预览。
  return `${JSON.stringify(assetScope)}|${readOnly ? "locked" : "editable"}|${blocks.map(({ block, family }) => `${family}:${block.kind}:${block.from}:${block.to}:${block.source}:${family === "attachment" ? (block as AttachmentBlock).href : ""}`).join("|")}`
}

function richBlockDecorationsDrifted(state: EditorState, blocks: readonly UnifiedBlockDescriptor[]) {
  const ranges: DocRange[] = []
  state.field(richBlockDecorationsField).between(0, state.doc.length, (from, to) => {
    ranges.push({ from, to })
  })
  if (ranges.length !== blocks.length) return true
  return blocks.some(({ block }, index) => ranges[index].from !== block.from || ranges[index].to !== block.to)
}

function richBlocksDecorations(blocks: readonly UnifiedBlockDescriptor[], view: EditorView): DecorationSet {
  const options = view.state.facet(livePreviewOptions)
  return Decoration.set(blocks.map(({ block, family }) => Decoration.replace({
    block: true,
    widget: family === "rich"
      ? new UnifiedRichBlockWidget(block as UnifiedRichBlock, view, options.tableStorageKey)
      : family === "attachment" ? new AttachmentBlockWidget(block as AttachmentBlock, options, view)
        : new CompatibilityBlockWidget(block as CompatibilityBlock, options, view),
  }).range(block.from, block.to)), true)
}

const setRichBlockDecorations = StateEffect.define<DecorationSet>()

const richBlockDecorationsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const effect = transaction.effects.find((candidate) => candidate.is(setRichBlockDecorations))
    return effect ? effect.value : value.map(transaction.changes)
  },
  provide: (field) => EditorView.decorations.from(field),
})

// 装饰只在渲染出来的行上才有意义，但范围贴着视口切会让滚动时露出未渲染的源码。
// 上下各留一屏左右的缓冲，滚动落到缓冲区内时装饰已经就位，viewportChanged 再补下一批。
const DECORATION_BUFFER = 4000

// 块级替换（表格）会把可见范围切成好几段。各段再各自向外扩一屏缓冲后往往互相重叠，
// 不合并的话同一批节点会被遍历、装饰好几遍——一篇笔记里表格越多，倍数越高。
export function mergeDecorationRanges(ranges: readonly DocRange[], buffer: number, docLength: number): DocRange[] {
  const merged: DocRange[] = []
  // visibleRanges 本身按位置升序，单趟合并即可。
  for (const range of ranges) {
    const from = Math.max(0, range.from - buffer)
    const to = Math.min(docLength, range.to + buffer)
    const last = merged[merged.length - 1]
    if (last && from <= last.to) last.to = Math.max(last.to, to)
    else merged.push({ from, to })
  }
  return merged
}

function buildLivePreviewDecorations(view: EditorView, forcedRanges?: readonly DocRange[]): DecorationSet {
  const selectedUrlStart = selectedLinkUrlStart(view.state)
  const isCursorActive = cursorLineChecker(view.state)
  const isCursorTouching = cursorRangeChecker(view.state)
  const isMarkTouched = cursorMarkChecker(view.state)
  const frontmatter = findFrontmatterRange(view.state)
  const richBlocks = collectUnifiedRichBlocks(view.state)
  const compatibilityBlocks = compatibilityBlocksFor(view.state)
  // 早期这里按整篇文档计算，33KB 的笔记每敲一个字就要重建整篇装饰集，
  // 连带 CodeMirror 重新套用 RangeSet 与重算行高，实测占掉按键开销的九成。
  // 编辑器自身不滚动，但 CodeMirror 会跟着外层 ScrollArea 更新 viewport，
  // 因此按可见范围加缓冲计算即可，滚动时由 viewportChanged 续算。
  const doc = view.state.doc
  const decorationRanges = forcedRanges
    ? mergeDecorationRanges(forcedRanges, 0, doc.length)
    : view.visibleRanges.length > 0
    ? mergeDecorationRanges(view.visibleRanges, DECORATION_BUFFER, doc.length)
    : [{ from: 0, to: doc.length }]

  const decorations: Range<Decoration>[] = []
  const hide = (node: MdSyntaxNode) => {
    decorations.push(Decoration.replace({}).range(node.from, node.to))
  }
  const hideInlineRange = (from: number, to: number) => {
    for (let line = doc.lineAt(from); line.from < to; line = doc.line(line.number + 1)) {
      const start = Math.max(from, line.from), end = Math.min(to, line.to)
      if (start < end) decorations.push(Decoration.replace({}).range(start, end))
      if (line.to >= to || line.number === doc.lines) break
    }
  }
  const hideMarkChildren = (node: MdSyntaxNode, active: boolean, ...markNames: string[]) => {
    if (active) return
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (markNames.includes(child.name)) hide(child)
    }
  }
  const decorateLines = (from: number, to: number, className: string) => {
    const first = view.state.doc.lineAt(from).number
    const last = view.state.doc.lineAt(to).number
    for (let number = first; number <= last; number += 1) {
      const line = view.state.doc.line(number)
      decorations.push(Decoration.line({ class: className }).range(line.from))
    }
  }

  // frontmatter 很短，只要与视口有交集就整段装饰，不必按可见范围切分。
  if (frontmatter) {
    const firstLine = view.state.doc.lineAt(frontmatter.from).number
    const lastLine = view.state.doc.lineAt(frontmatter.to).number
    for (let number = firstLine; number <= lastLine; number += 1) {
      const fence = number === firstLine || number === lastLine
      decorations.push(
        Decoration.line({ class: fence ? "cm-md-frontmatter cm-md-frontmatter-fence" : "cm-md-frontmatter" })
          .range(view.state.doc.line(number).from),
      )
    }
  }

  for (const { from, to } of decorationRanges) {
    decorateWikiLinks(view.state, from, to, isCursorActive, isCursorTouching, frontmatter, (decoration) => decorations.push(decoration))
    decorateBareUrls(view.state, from, to, frontmatter, (decoration) => decorations.push(decoration))
    for (const formula of collectInlineMath(view.state, from, to, [...richBlocks, ...compatibilityBlocks])) {
      if (frontmatter && formula.from < frontmatter.to && formula.to > frontmatter.from) continue
      // 公式始终保持结果态，修改只经 Widget 内的明确入口进行；只读切换后即使旧光标仍在
      // 公式范围内，也不会重新露出 `$...$` 源码。
      decorations.push(Decoration.replace({
        widget: new InlineMathWidget(formula.source, formula.expression, formula.from, formula.to, view, view.state.facet(livePreviewOptions).tableStorageKey),
      }).range(formula.from, formula.to))
    }
    for (const match of view.state.sliceDoc(from, to).matchAll(/==([^=\n]+)==|\[\^([^\]\n]+)\]/g)) {
      const start = from + match.index!, end = start + match[0].length
      if (frontmatter && start < frontmatter.to || isInsideCode(view.state, start)) continue
      decorations.push(Decoration.mark({ class: match[1] ? "cm-md-highlight" : "cm-md-footnote" }).range(start, end))
      if (match[1] && !isCursorTouching(start, end)) {
        decorations.push(Decoration.replace({}).range(start, start + 2), Decoration.replace({}).range(end - 2, end))
      }
    }
    const firstLine = view.state.doc.lineAt(from).number
    const lastLine = view.state.doc.lineAt(to).number
    for (let number = firstLine; number <= lastLine; number++) {
      const line = view.state.doc.line(number)
      const callout = line.text.match(/^(\s*>\s*)\[!(\w+)\]([+-]?)/)
      if (callout && !isInsideCode(view.state, line.from)) {
        decorations.push(Decoration.line({ class: "cm-md-callout" }).range(line.from))
        if (!isCursorActive(line.from, line.to) && line.text.slice(callout[0].length).trim()) decorations.push(Decoration.replace({}).range(line.from + callout[1].length, line.from + callout[0].length))
      }
    }


    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        // frontmatter 内部不再套用正文规则（否则属性行会被当成 SetextHeading2 放大）。
        if (frontmatter && node.from >= frontmatter.from && node.to <= frontmatter.to) return false
        const active = isCursorActive(node.from, node.to)
        // 行内构造的标记按「光标与节点范围相交」判断，同一行的其他位置不再触发还原。
        // 锁定态没有可编辑光标，旧选区不能让 Markdown 源码重新露出。
        const touching = !view.state.readOnly && isCursorTouching(node.from, node.to)
        // 标题节点名带级别后缀（ATXHeading1..6 / SetextHeading1..2）。
        const heading = node.name.match(/^(?:ATX|Setext)Heading([1-6])$/)
        if (heading) {
          decorations.push(Decoration.line({ class: `cm-md-heading cm-md-h${heading[1]}` }).range(node.from))
          const headerMark = node.node.getChild("HeaderMark")
          if (headerMark) {
            // 只隐藏 # 会把它后面那个空格留在行首，标题左边缘比正文缩进一格，字号越大越明显。
            const hiddenEnd = skipSpacesAfter(view.state, headerMark.to)
            // 光标落在标题文字里时 # 保持隐藏（不再有整行还原的横向跳动）；
            // 只有移到行首标记处才还原，便于调整标题级别。
            if (!isCursorTouching(headerMark.from, hiddenEnd)) {
              decorations.push(Decoration.replace({}).range(headerMark.from, hiddenEnd))
            }
          }
          return
        }
        switch (node.name) {
          case "Escape": {
            // 只隐藏转义反斜杠，后面的字面字符仍由 CodeMirror 正常绘制；光标触及时
            // 恢复完整源码，用户可以删除或修改转义。
            if (!touching && view.state.sliceDoc(node.from, node.to).startsWith("\\")) {
              decorations.push(Decoration.replace({}).range(node.from, node.from + 1))
            }
            break
          }
          case "Entity": {
            if (!touching) {
              const source = view.state.sliceDoc(node.from, node.to)
              const parsed = new DOMParser().parseFromString(`<body>${source}</body>`, "text/html").body.textContent ?? source
              decorations.push(Decoration.replace({ widget: new MarkdownTextWidget(parsed) }).range(node.from, node.to))
            }
            break
          }
          case "HardBreak": {
            if (!touching) {
              const source = view.state.sliceDoc(node.from, node.to)
              // 换行本身必须留给编辑器维持行结构，只隐藏它前面的反斜杠或两个空格。
              const markerLength = source.startsWith("\\") ? 1 : Math.min(2, source.match(/^ +/)?.[0].length ?? 0)
              if (markerLength > 0) decorations.push(Decoration.replace({}).range(node.from, node.from + markerLength))
            }
            break
          }
          case "StrongEmphasis": {
            decorations.push(Decoration.mark({ class: "cm-md-strong" }).range(node.from, node.to))
            hideMarkChildren(node.node, touching, "EmphasisMark")
            break
          }
          case "Emphasis": {
            decorations.push(Decoration.mark({ class: "cm-md-em" }).range(node.from, node.to))
            hideMarkChildren(node.node, touching, "EmphasisMark")
            break
          }
          case "Strikethrough": {
            decorations.push(Decoration.mark({ class: "cm-md-strike" }).range(node.from, node.to))
            hideMarkChildren(node.node, touching, "StrikethroughMark")
            break
          }
          case "InlineCode": {
            decorations.push(Decoration.mark({ class: "cm-md-inline-code" }).range(node.from, node.to))
            hideMarkChildren(node.node, touching, "CodeMark")
            break
          }
          case "FencedCode": {
            // Mermaid 围栏由块级 Widget 接管；普通代码围栏继续沿用源码高亮路径。
            if (fencedCodeLanguage(view.state, node.from, node.to) === "mermaid") return false
            decorateLines(node.from, node.to, "cm-md-codeblock")
            if (!active) {
              for (let child = node.node.firstChild; child; child = child.nextSibling) {
                if (child.name === "CodeMark" || child.name === "CodeInfo") hide(child)
              }
            }
            break
          }
          case "CodeBlock": {
            // 四空格缩进的代码块此前没有任何装饰，在编辑态里和普通段落长得一样。
            decorateLines(node.from, node.to, "cm-md-codeblock")
            break
          }
          case "Blockquote": {
            decorateLines(node.from, node.to, "cm-md-quote")
            // 只有首行的 QuoteMark 是 Blockquote 的直接子节点，后续行的会被并进段落等子节点里，
            // 按直接子节点找会漏掉它们，第二行开始的 > 就一直露在外面。
            // 连 `>` 后的空格一起隐藏，引用文字才贴着左边线，不会多缩进一格——
            // 与列表圆点、任务勾选框吞掉标记后空格的处理保持一致。
            if (!active) {
              hideQuoteMarks(node.node, (mark) => {
                decorations.push(Decoration.replace({}).range(mark.from, skipSpacesAfter(view.state, mark.to)))
              })
            }
            break
          }
          case "ListItem": {
            // 任务项的标记交给下面的 TaskMarker 分支处理（换成勾选框），这里再隐藏一遍
            // 会把同一段源码替换两次；有序列表的数字是内容本身，只弱化颜色，不能隐藏。
            if (node.node.getChild("Task")) break
            const mark = node.node.getChild("ListMark")
            if (!mark) break
            if (node.node.parent?.name === "OrderedList") {
              // 编号就是显示内容，光标进入该行时恢复正文字色即可，从不隐藏。
              if (!isCursorActive(mark.from, mark.to)) {
                decorations.push(Decoration.mark({ class: "cm-md-list-ordinal" }).range(mark.from, mark.to))
              }
              break
            }
            // 光标进入标记内部才还原 `- ` 源码（便于改标记）；只是落在标记后的文字上——
            // 包括回车续写出的空列表项——继续显示圆点，不再按整行还原。
            const bulletEnd = skipSpacesAfter(view.state, mark.to)
            if (!isMarkTouched(mark.from, bulletEnd)) {
              decorations.push(Decoration.replace({ widget: listBulletWidget }).range(mark.from, bulletEnd))
            }
            break
          }
          case "TaskMarker": {
            // TaskMarker 的前一个语法兄弟并不稳定，直接按当前行定位列表标记；仅隐藏 `- ` 等标记并保留嵌套缩进。
            const line = view.state.doc.lineAt(node.from)
            const prefix = view.state.sliceDoc(line.from, node.from)
            const listMarker = prefix.match(/(?:[-+*]|\d+[.)])\s+$/)
            const markStart = listMarker?.index !== undefined ? line.from + listMarker.index : node.from
            // 与无序列表同一套判断：光标进入标记内部才还原 `- [ ] ` 源码，
            // 停在任务文字上（含续写出的空任务）继续显示勾选框。
            const markerEnd = skipSpacesAfter(view.state, node.to)
            if (isMarkTouched(markStart, markerEnd)) break
            const checked = view.state.sliceDoc(node.from, node.to).toLocaleLowerCase().includes("x")
            // 连 `[ ]` 后的空格一起替换，勾选框与任务文字之间才只剩 CSS 给的间距，
            // 不会再多一个源码空格——和无序列表圆点吞掉标记后空格的处理保持一致。
            // widget 的 from/to 仍指向 `[ ]` 本身，点击切换状态只改写这三个字符。
            decorations.push(
              Decoration.replace({
                widget: new TaskCheckboxWidget(checked, node.from, node.to, view, taskBodyText(node.node.parent ?? node.node, view.state).replace(/\s+/g, " ").trim() || "切换任务状态"),
              }).range(node.from, markerEnd),
            )
            if (listMarker?.index !== undefined) {
              decorations.push(Decoration.replace({}).range(line.from + listMarker.index, node.from))
            }
            break
          }
          case "Link":
          case "Autolink": {
            const url = node.node.getChild("URL")
            const reference = !url ? resolveDocumentReference(node.node, view.state.doc) : undefined
            if (!url && !reference) break
            const href = url ? markdownDestination(view.state.sliceDoc(url.from, url.to)) : reference!.source
            const noteTarget = parseMarkdownNoteHref(href)
            const linkAttributes: Record<string, string> | undefined = noteTarget
              ? { "data-md-note-target": noteTarget, title: linkHint(true) }
              : externalHrefPattern.test(href)
                ? { "data-md-href": href, title: linkHint() }
                : undefined
            const marks: MdSyntaxNode[] = []
            for (let child = node.node.firstChild; child; child = child.nextSibling) {
              if (child.name === "LinkMark") marks.push(child)
            }
            const open = marks[0]
            const close = marks.find((mark) => view.state.sliceDoc(mark.from, mark.to) === "]")
            decorations.push(
              Decoration.mark({ class: "cm-md-link" }).range(node.from, node.to),
            )
            const actionFrom = node.name === "Autolink" ? url?.from : open?.to
            const actionTo = node.name === "Autolink" ? url?.to : close?.from
            if (linkAttributes && actionFrom !== undefined && actionTo !== undefined && actionFrom < actionTo) {
              decorations.push(Decoration.mark({
                attributes: linkAttributes,
                class: "cm-md-link-actionable",
              }).range(actionFrom, actionTo))
            }
            if (touching || (url && url.from === selectedUrlStart)) break
            if (node.name === "Autolink") {
              hideMarkChildren(node.node, touching, "LinkMark")
              break
            }
            // 链接文本为空时隐藏会让整行看不见内容，保持原样。
            if (!open || !close || close.from <= open.to) break
            decorations.push(Decoration.replace({}).range(open.from, open.to))
            // ViewPlugin 替换不能吞换行；分别隐藏每行元数据，保留文档行结构。
            hideInlineRange(close.from, node.to)
            break
          }
          case "Image": {
            const url = node.node.getChild("URL")
            // 锁定后旧光标只是一段会话位置，不代表用户仍在编辑；图片应始终保持渲染态。
            if (active && !view.state.readOnly) break
            const reference = !url ? resolveDocumentReference(node.node, view.state.doc) : undefined
            const source = url ? markdownDestination(view.state.sliceDoc(url.from, url.to)) : reference?.source
            if (!source) break
            const marks: MdSyntaxNode[] = []
            for (let child = node.node.firstChild; child; child = child.nextSibling) {
              if (child.name === "LinkMark") marks.push(child)
            }
            // alt 文本没有独立节点，取 ![ 与 ] 之间的原文。
            const alt = marks.length >= 2 ? view.state.sliceDoc(marks[0].to, marks[1].from) : ""
            const line = view.state.doc.lineAt(node.from)
            const presentation = readImageWidthComment(view.state.sliceDoc(node.to, Math.min(node.to + 80, view.state.doc.length)))
            const imageTo = node.to + (presentation?.length ?? 0)
            // 行内替换不能跨越换行。跨行 alt、标题或尺寸注释保留原文，避免整个编辑器初始化失败。
            if (imageTo > line.to) return false
            const alone = line.text.trim() === view.state.sliceDoc(node.from, imageTo).trim()
            decorations.push(Decoration.replace({
              widget: new MarkdownImageWidget(alt, source, alone, view.state.facet(livePreviewOptions), node.from, imageTo, (() => { const title = node.node.getChild("LinkTitle"); return title ? view.state.sliceDoc(title.from + 1, title.to - 1) : reference?.title })(), view.state.readOnly, presentation?.width),
            }).range(node.from, imageTo))
            break
          }
          case "HorizontalRule": {
            decorateLines(node.from, node.to, "cm-md-hr")
            if (!active) hide(node.node)
            break
          }
          case "Table": {
            // 表格由可编辑 Widget 始终接管，避免光标进入后整块退回 Markdown 源码。
            return false
          }
        }
      },
    })
  }

  // 兼容块已经由块级 Widget 递归渲染，内部的旧行内/行装饰必须一并去除，避免两个装饰源重叠。
  const visibleDecorations = decorations.filter((decoration) => !compatibilityBlocks.some((block) => block.kind !== "frontmatter" && (
    decoration.from === decoration.to
      ? decoration.from >= block.from && decoration.from < block.to
      : decoration.from < block.to && decoration.to > block.from
  ),
  ))
  return Decoration.set(visibleDecorations, true)
}

// 剪贴板语义需要知道选区首尾行的源码标记当前是否会被即时预览隐藏；
// 这里复用同一套装饰规则，只把计算范围收窄到指定行，避免受当前 viewport 裁剪影响。
export function buildLivePreviewDecorationsForRanges(view: EditorView, ranges: readonly DocRange[]): DecorationSet {
  return buildLivePreviewDecorations(view, ranges)
}

const markdownLivePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    destroyed = false
    tableBlocksKey = ""
    richBlocksKey = ""
    cursorKey: string

    constructor(view: EditorView) {
      this.cursorKey = cursorPositionsKey(view.state)
      this.decorations = buildLivePreviewDecorations(view)
      // 初次构建即提交表格装饰（构造期 dispatch 延迟到挂载后执行）。
      this.syncTableDecorations(view)
      this.syncRichBlockDecorations(view)
    }

    update(update: ViewUpdate) {
      // 语法树是后台增量解析出来的。编辑器如果在外层容器已经滚到深处时挂载（切回编辑态、
      // 恢复上次阅读位置、从大纲跳转都会这样），可见范围所在的那一段还没被解析，装饰算出来是空的；
      // 而解析器随后追上来时的更新既没有 docChanged 也没有 viewportChanged，
      // 不把它算进来的话，那一屏就会一直停在没有渲染的 Markdown 源码上。
      const parsed = syntaxTree(update.startState) !== syntaxTree(update.state)
      const readOnlyChanged = update.startState.readOnly !== update.state.readOnly
      const optionsChanged = update.startState.facet(livePreviewOptions) !== update.state.facet(livePreviewOptions)
      if (!update.docChanged && !update.viewportChanged && !update.selectionSet && !parsed && !readOnlyChanged && !optionsChanged) return
      // 只在光标位置或选中的链接地址变化时重算，普通拖选沿用上一次的结果。
      if (!update.docChanged && !update.viewportChanged && !parsed && !readOnlyChanged && !optionsChanged) {
        const nextCursorKey = cursorPositionsKey(update.state)
        if (nextCursorKey === this.cursorKey) return
        this.cursorKey = nextCursorKey
      } else {
        this.cursorKey = cursorPositionsKey(update.state)
      }
      this.decorations = buildLivePreviewDecorations(update.view)
      // 表格块只在文档变化或语法树推进时才可能增减；滚动不会改变它们，没必要跟着重扫一遍语法树。
      if (update.docChanged || parsed || readOnlyChanged || optionsChanged) {
        this.syncTableDecorations(update.view, update.transactions.some(transaction => transaction.isUserEvent("input.table.navigate")))
      }
      if (update.docChanged || parsed || readOnlyChanged || optionsChanged) this.syncRichBlockDecorations(update.view)
    }

    destroy() {
      this.destroyed = true
    }

    // 表格装饰变化时经 effect 写入 StateField，内容不变则跳过，避免无意义的重绘。
    // 插件 update 期间不允许同步 dispatch，延迟到当前更新结束后提交。
    syncTableDecorations(view: EditorView, beforeNextInput = false) {
      // 表格编辑关闭时不注册该字段，装饰也无处安放——直接不产出。
      if (view.state.field(tableDecorationsField, false) === undefined) return
      const current = collectTableBlocks(view.state)
      // 空文档与普通长文没有块替换，跳过空 effect 及定时器内的第二次全树扫描。
      if (!current.length && !view.state.field(tableDecorationsField).size) {
        this.tableBlocksKey = ""
        return
      }
      if (tableBlocksKey(current, view.state.readOnly, view.state.facet(livePreviewOptions).tableStorageKey) === this.tableBlocksKey && !tableDecorationsDrifted(view.state, current)) return
      const sync = () => {
        if (this.destroyed) return
        // 等待期间文档可能已被同步合并或撤销改写，必须按当前状态重算，
        // 否则会把基于旧文档的位置派发到新文档上。
        const blocks = collectTableBlocks(view.state)
        this.tableBlocksKey = tableBlocksKey(blocks, view.state.readOnly, view.state.facet(livePreviewOptions).tableStorageKey)
        view.dispatch({ effects: setTableDecorations.of(tableBlocksDecorations(blocks, view)) })
      }
      // 切格提交后须在下一次按键之前重建 DOM；微任务避开插件 update 的同步 dispatch 限制，
      // 又不会像定时器一样留下焦点空窗，让紧随的全选/输入落到整篇正文。
      if (beforeNextInput) queueMicrotask(sync)
      else window.setTimeout(sync, 0)
    }

    // 块级公式与 Mermaid 和表格一样由 StateField 提供。延迟期间始终重读当前文档，
    // 避免旧笔记异步任务把过期位置派发到已经切换的新源码。
    syncRichBlockDecorations(view: EditorView) {
      const current = collectUnifiedBlocks(view.state)
      if (!current.length && !view.state.field(richBlockDecorationsField).size) {
        this.richBlocksKey = ""
        return
      }
      if (richBlocksKey(current, view.state.readOnly, view.state.facet(livePreviewOptions).assetScope) === this.richBlocksKey && !richBlockDecorationsDrifted(view.state, current)) return
      window.setTimeout(() => {
        if (this.destroyed || !view.dom.isConnected) return
        const blocks = collectUnifiedBlocks(view.state)
        this.richBlocksKey = richBlocksKey(blocks, view.state.readOnly, view.state.facet(livePreviewOptions).assetScope)
        view.dispatch({ effects: setRichBlockDecorations.of(richBlocksDecorations(blocks, view)) })
      }, 0)
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    // 编辑态与阅读态都直接点击打开，避免 Mac 的修饰键门槛让已有链接失去响应。
    eventHandlers: {
      mousedown(event: MouseEvent, view: EditorView) {
        if (event.button !== 0) return false
        if (interceptLinkTap(event, view)) {
          event.preventDefault()
          lastLinkActivationAt = Date.now()
          return true
        }
        const element = event.target instanceof Element ? event.target : null
        if (!element) return false
        if (!activateActionableLink(element, view.state.facet(livePreviewOptions))) return false
        event.preventDefault()
        return true
      },
      // iOS WebView 的点按不一定合成 mousedown，触屏端靠 click 兜底；桌面端 mousedown
      // 已经跳转过的话，紧随的 click 直接吞掉。
      click(event: MouseEvent, view: EditorView) {
        if (event.button !== 0) return false
        const element = event.target instanceof Element ? event.target : null
        if (!element) return false
        if (Date.now() - lastLinkActivationAt < 500) {
          event.preventDefault()
          return true
        }
        if (interceptLinkTap(event, view)) {
          event.preventDefault()
          lastLinkActivationAt = Date.now()
          return true
        }
        if (!activateActionableLink(element, view.state.facet(livePreviewOptions))) return false
        event.preventDefault()
        return true
      },
    },
  },
)

export { markdownLivePreviewPlugin, richBlockDecorationsField, tableDecorationsField }

// 表格块替换必须经 StateField 提供，与行内装饰插件一起注册。
export function markdownLivePreview(options: LivePreviewOptions = {}) {
  return [livePreviewOptions.of(options), pendingLinkActivation, markdownLinkKeymap, markdownLivePreviewPlugin, tableDecorationsField, preserveTableParagraphBoundary, richBlockDecorationsField]
}

/**
 * 只有即时预览本身（离开该分组表格仍按源码编辑）。
 * 与 markdownLivePreview 的区别是拆开了 tableDecorationsField，
 * 使「实时预览」与「表格编辑」能各自独立地经 Compartment 开关。
 */
export function markdownLivePreviewBase(options: LivePreviewOptions = {}) {
  return [livePreviewOptions.of(options), pendingLinkActivation, markdownLinkKeymap, markdownLivePreviewPlugin, richBlockDecorationsField]
}

/** 表格网格 widget。注册它才会出现可编辑的表格；不注册则表格保持 Markdown 源码。 */
export function markdownTableEditing() {
  return [tableDecorationsField, preserveTableParagraphBoundary]
}
