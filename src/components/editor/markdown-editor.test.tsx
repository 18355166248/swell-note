// @vitest-environment jsdom
import { act, createRef } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { undoDepth } from "@codemirror/commands"
import { ensureSyntaxTree } from "@codemirror/language"
import { EditorSelection, EditorState } from "@codemirror/state"
import { EditorView, getDrawSelectionConfig } from "@codemirror/view"

import type { BookmarkInsertion, MarkdownEditorHandle } from "./markdown-editor"
import MarkdownEditor, { findPlainTextMatches, findTableWrapperAtLine, formatToolbarText, paragraphSeparatorAtEnd, selectedMarkdownRange, shouldPasteAsPlainText } from "./markdown-editor"
import { markdownLivePreview } from "./live-preview"
import { createAttachmentQueue } from "@/services/vault/attachment-queue"

// React 19 在测试里要求显式打开 act 环境标记。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 的 Range 缺少布局 API；焦点回到 CodeMirror 时会读取它来刷新选区层。
if (!Range.prototype.getClientRects) {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] })
}

let container: HTMLElement | null = null
let root: Root | null = null
const originalNavigator = {
  maxTouchPoints: Object.getOwnPropertyDescriptor(Navigator.prototype, "maxTouchPoints"),
  platform: Object.getOwnPropertyDescriptor(Navigator.prototype, "platform"),
  userAgent: Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent"),
}

function mount(element: React.ReactElement) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root!.render(element) })
}

/**
 * 需要「同一棵树里换 props」的用例（切换笔记、只读开关）。
 * mount 每次都会新建根节点，看不出视图是否被复用，因此单列一个返回 rerender 的版本。
 */
function mountWithRerender(element: React.ReactElement) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root!.render(element) })
  return {
    rerender(next: React.ReactElement) {
      act(() => { root!.render(next) })
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  const selection = document.getSelection()
  if (selection && "removeAllRanges" in selection) selection.removeAllRanges()
  act(() => { root?.unmount() })
  container?.remove()
  root = null
  container = null
  restoreNavigatorPlatform()
})

function setNavigatorPlatform(platform: { maxTouchPoints: number; platform: string; userAgent: string }) {
  Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => platform.maxTouchPoints })
  Object.defineProperty(Navigator.prototype, "platform", { configurable: true, get: () => platform.platform })
  Object.defineProperty(Navigator.prototype, "userAgent", { configurable: true, get: () => platform.userAgent })
}

function restoreNavigatorPlatform() {
  for (const [key, descriptor] of Object.entries(originalNavigator)) {
    if (descriptor) Object.defineProperty(Navigator.prototype, key, descriptor)
    else Reflect.deleteProperty(Navigator.prototype, key)
  }
}

describe("MarkdownEditor", () => {
  function editorView() {
    const view = EditorView.findFromDOM(container!.querySelector<HTMLElement>(".cm-editor")!)
    if (!view) throw new Error("编辑器未挂载")
    return view
  }

  it("桌面端实际组件使用自绘选区，并保持范围尾部额外光标关闭", () => {
    setNavigatorPlatform({
      maxTouchPoints: 0,
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)",
    })
    mount(<MarkdownEditor onChange={() => {}} value={"第一行\n第二行"} />)
    const view = editorView()

    expect(view.dom.dataset.selectionRendering).toBe("drawn")
    expect(view.dom.querySelector(".cm-selectionLayer")).not.toBeNull()
    expect(view.dom.querySelector(".cm-cursorLayer")).not.toBeNull()
    expect(getDrawSelectionConfig(view.state).drawRangeCursor).toBe(false)
  })

  it("正式包沿用启动样式 nonce，切换笔记与源码模式后仍保留", () => {
    const bootstrapStyle = document.createElement("style")
    bootstrapStyle.nonce = "native-style-nonce"
    document.head.prepend(bootstrapStyle)
    try {
      const { rerender } = mountWithRerender(<MarkdownEditor sessionKey="nonce-a" onChange={() => {}} value="第一篇" />)
      const view = editorView()
      expect(view.state.facet(EditorView.cspNonce)).toBe("native-style-nonce")

      rerender(<MarkdownEditor sessionKey="nonce-b" sourceMode onChange={() => {}} value="第二篇" />)
      expect(editorView()).toBe(view)
      expect(view.state.facet(EditorView.cspNonce)).toBe("native-style-nonce")
    } finally {
      bootstrapStyle.remove()
    }
  })

  it("iOS 实际组件使用自绘光标和选区", () => {
    setNavigatorPlatform({
      maxTouchPoints: 5,
      platform: "iPhone",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    })
    mount(<MarkdownEditor onChange={() => {}} value={"第一行\n第二行"} />)
    const view = editorView()

    expect(view.dom.dataset.selectionRendering).toBe("drawn")
    expect(view.dom.querySelector(".cm-selectionLayer")).not.toBeNull()
    expect(view.dom.querySelector(".cm-cursorLayer")).not.toBeNull()
  })

  function pasteEvent(data: { files?: File[]; html?: string; itemFiles?: File[]; text?: string }) {
    const event = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "clipboardData", { value: {
      files: data.files ?? [],
      getData: (type: string) => type === "text/plain" ? data.text ?? "" : type === "text/html" ? data.html ?? "" : "",
      items: (data.itemFiles ?? []).map((file) => ({ getAsFile: () => file, kind: "file" })),
    } })
    return event
  }

  function clipboardEvent(type: "copy" | "cut") {
    const data = new Map<string, string>()
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, "clipboardData", { value: {
      clearData: (format?: string) => { format ? data.delete(format) : data.clear() },
      getData: (format: string) => data.get(format) ?? "",
      setData: (format: string, value: string) => { data.set(format, value) },
    } })
    return { data, event }
  }

  function markdownRangeText(content: string, from: number, to: number, reverse = false, livePreview = true) {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: content,
        extensions: livePreview ? [markdown({ base: markdownLanguage }), markdownLivePreview({})] : [markdown({ base: markdownLanguage })],
        selection: reverse ? { anchor: to, head: from } : { anchor: from, head: to },
      }),
    })
    ensureSyntaxTree(view.state, content.length, 1000)
    const selected = selectedMarkdownRange(view)
    view.destroy()
    return selected?.text ?? ""
  }

  it("点击图片本体打开预览，Esc 关闭后焦点回到图片", async () => {
    mount(<MarkdownEditor onChange={() => {}} value={"正文\n\n![截图](data:image/png;base64,cG5n)"} />)
    await act(async () => {
      // 全量并发时图片装饰的异步解析可能超过固定 30ms；等待真实节点就绪并设置上限，
      // 让测试验证组件状态而不是机器调度速度。
      for (let attempt = 0; attempt < 30 && !container?.querySelector(".cm-md-image img"); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })
    const image = container!.querySelector<HTMLImageElement>(".cm-md-image img")!
    expect(image).not.toBeNull()

    await act(async () => { image.click(); await Promise.resolve() })
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(document.activeElement).toBe(document.querySelector(".image-zoom-close"))

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))
      for (let attempt = 0; attempt < 30 && document.activeElement !== image; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(image)

    await act(async () => { image.click(); await Promise.resolve() })
    act(() => { editorView().dispatch({ selection: { anchor: editorView().state.doc.toString().indexOf("![截图]") } }) })
    expect(image.isConnected).toBe(false)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }))
      for (let attempt = 0; attempt < 30 && !editorView().hasFocus; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })
    expect(editorView().hasFocus).toBe(true)
  })

  it("Cmd-V 可从 items.getAsFile 插入截图，files/items 重复时只插入一次", () => {
    const image = new File(["png"], "截图.png", { type: "image/png" })
    const onInsertFiles = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} value="正文" />)
    const event = pasteEvent({ files: [image], itemFiles: [image] })
    act(() => { editorView().contentDOM.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(onInsertFiles).toHaveBeenCalledWith([image])
  })

  it("网页混合文字/HTML/图片时保留网页内容，不误选附件", () => {
    const image = new File(["png"], "网页图片.png", { type: "image/png" })
    const onInsertFiles = vi.fn()
    const onChange = vi.fn()
    mount(<MarkdownEditor onChange={onChange} onInsertFiles={onInsertFiles} value="正文" />)
    act(() => { editorView().contentDOM.dispatchEvent(pasteEvent({ files: [image], html: "<strong>网页文字</strong>", text: "网页文字" })) })
    expect(onInsertFiles).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenLastCalledWith("**网页文字**正文", expect.anything())
  })

  it("本地图片的富文本同时带文件时，正文留 alt、图片交给附件队列且只插入一次", () => {
    // Word / 飞书复制出来的混合剪贴板：HTML 里的 src 是本地地址，正文用不了，但同时给了真实图片文件。
    const image = new File(["png"], "本地图片.png", { type: "image/png" })
    const onInsertFiles = vi.fn()
    const onChange = vi.fn()
    mount(<MarkdownEditor onChange={onChange} onInsertFiles={onInsertFiles} value="正文" />)
    act(() => { editorView().contentDOM.dispatchEvent(pasteEvent({ files: [image], html: '<p><img src="file:///tmp/a.png" alt="示意图"></p>' })) })
    // 图片本体只通过附件队列进来一次，不会既走 HTML 又走文件。
    expect(onInsertFiles).toHaveBeenCalledTimes(1)
    expect(onInsertFiles).toHaveBeenCalledWith([image], undefined, { slots: [expect.objectContaining({ text: expect.stringContaining("示意图") })] })
    expect(onChange).toHaveBeenLastCalledWith(expect.stringContaining("示意图"), expect.anything())
    expect(onChange).toHaveBeenLastCalledWith(expect.not.stringContaining("file:///tmp/a.png"), expect.anything())
  })

  it("只读状态不接管图片粘贴", () => {
    const image = new File(["png"], "截图.png", { type: "image/png" })
    const onInsertFiles = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} readOnly value="正文" />)
    const event = pasteEvent({ itemFiles: [image] })
    act(() => { editorView().contentDOM.dispatchEvent(event) })
    expect(onInsertFiles).not.toHaveBeenCalled()
  })

  it("无 alt 的本地图片留下可搜索的占位，并把位置交给附件队列", () => {
    // 回归点：入队调用原先写在 if (markdown) 里。只有一张无 alt 的本地图片时，
    // 转换结果因为图片节点被换成引用而变成 null，于是文件不入队、默认粘贴也照常发生——
    // 图片和占位一起消失，用户看不到任何东西。
    //
    // 现在图片节点换成**可见占位**而不是消失：正文里看得出这里原本有一张图，
    // 写入完成后引用就替换掉它，位置由 slots 精确给出（不靠事后搜文字）。
    const image = new File(["png"], "本地图片.png", { type: "image/png" })
    const onInsertFiles = vi.fn()
    const onChange = vi.fn()
    mount(<MarkdownEditor onChange={onChange} onInsertFiles={onInsertFiles} value="正文" />)
    const event = pasteEvent({ files: [image], html: '<p><img src="file:///tmp/a.png"></p>' })
    act(() => { editorView().contentDOM.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    const doc = editorView().state.doc.toString()
    expect(doc).toContain("（图片写入中…）")
    const from = doc.indexOf("（图片写入中…）")
    expect(onInsertFiles).toHaveBeenCalledWith([image], undefined, { slots: [{ from, text: "（图片写入中…）" }] })
  })

  describe("混合粘贴的图片占位落点", () => {
    /** 粘一段带本地图片的富文本，返回占位在正文里的坐标与交给队列的落点。 */
    function pasteMixedImage(html: string, files: File[], name = "本地图片.png") {
      const handle = createRef<MarkdownEditorHandle>()
      const image = new File(["png"], name, { type: "image/png" })
      const onInsertFiles = vi.fn()
      mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} ref={handle} sessionKey="vault:A" storageKey="vault:A" value="正文" />)
      act(() => { editorView().contentDOM.dispatchEvent(pasteEvent({ files: [image, ...files], html })) })
      const [, , options] = onInsertFiles.mock.calls[0]
      return { handle, onInsertFiles, options, view: editorView() }
    }

    it("写入完成后引用原位替换占位，位置仍是原顺序（文字 A → 图 → 文字 B）", () => {
      const { handle, options } = pasteMixedImage(
        '<p>文字 A</p><p><img src="file:///tmp/a.png" alt="示意图"></p><p>文字 B</p>',
        [],
      )
      const slots = options?.slots ?? []
      expect(slots).toHaveLength(1)
      // 粘贴前占位就已经落在两段文字之间：这正是「写入中」期间用户看到的东西。
      const before = editorView().state.doc.toString()
      expect(before).toContain("示意图（图片写入中…）")
      expect(before.indexOf("文字 A")).toBeLessThan(before.indexOf("示意图（图片写入中…）"))
      expect(before.indexOf("示意图（图片写入中…）")).toBeLessThan(before.indexOf("文字 B"))

      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: slots })!
      const outcome = insertion.place([{ markdown: "![示意图](attachments/示意图.png)" }])

      expect(outcome.placed).toBe(1)
      // 关键断言：引用落在两段文字**之间**，没有被追加到末尾——这正是这一项 P1 的全部意义。
      const after = editorView().state.doc.toString()
      expect(after).not.toContain("图片写入中")
      expect(after.indexOf("文字 A")).toBeLessThan(after.indexOf("![示意图](attachments/示意图.png)"))
      expect(after.indexOf("![示意图](attachments/示意图.png)")).toBeLessThan(after.indexOf("文字 B"))
      act(() => handle.current!.undo())
      expect(editorView().state.doc.toString()).toBe("正文")
      act(() => handle.current!.redo())
      expect(editorView().state.doc.toString()).toBe(after)
    })

    it("图片完成前的输入单独保留，逐次撤销和重做都没有临时提示", () => {
      const { handle, options, view } = pasteMixedImage('<p>说明</p><img src="file:///tmp/a.png" alt="示意图">', [])
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: options?.slots })!
      act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "追加" }, userEvent: "input.type" }))
      insertion.place([{ markdown: "![示意图](a.png)" }])
      const after = view.state.doc.toString()
      expect(after).toContain("![示意图](a.png)")
      act(() => handle.current!.undo())
      expect(view.state.doc.toString()).toContain("追加")
      expect(view.state.doc.toString()).not.toContain("图片写入中")
      act(() => handle.current!.undo())
      expect(view.state.doc.toString()).not.toContain("追加")
      act(() => handle.current!.undo())
      expect(view.state.doc.toString()).toBe("正文")
      for (let i = 0; i < 3; i++) {
        act(() => handle.current!.redo())
        expect(view.state.doc.toString()).not.toContain("图片写入中")
      }
      expect(view.state.doc.toString()).toBe(after)
    })

    it("先撤销再完成上传不回填正文，主动重做时插入已完成的图片", () => {
      const { handle, options, view } = pasteMixedImage('<p>说明</p><img src="file:///tmp/a.png" alt="示意图">', [])
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: options?.slots })!
      act(() => handle.current!.undo())
      const result = insertion.place([{ markdown: "![示意图](a.png)" }])
      expect(result.dropped).toBe(1)
      expect(view.state.doc.toString()).toBe("正文")
      act(() => handle.current!.redo())
      expect(view.state.doc.toString()).toContain("![示意图](a.png)")
      expect(view.state.doc.toString()).not.toContain("图片写入中")
    })

    it("先撤销再粘相同说明时，第一批的结果不能占用第二批的位置", () => {
      const html = '<p>说明</p><img src="file:///tmp/a.png" alt="相同">'
      const { handle, options, view, onInsertFiles } = pasteMixedImage(html, [])
      const first = handle.current!.captureAttachmentInsertion({ placeholders: options.slots })!
      act(() => handle.current!.undo())
      const files = [new File(["b"], "b.png", { type: "image/png" })]
      act(() => { view.contentDOM.dispatchEvent(pasteEvent({ files, html: html.replace("a.png", "b.png") })) })
      const second = handle.current!.captureAttachmentInsertion({ placeholders: onInsertFiles.mock.calls[1][2].slots })!
      const result = first.place([{ markdown: "![甲](a.png)" }])
      expect(result.dropped).toBe(1)
      expect(result.leftover).toEqual([])
      second.place([{ markdown: "![乙](b.png)" }])
      expect(view.state.doc.toString()).toContain("![乙](b.png)")
      expect(view.state.doc.toString()).not.toContain("a.png")
    })

    it("连续粘贴时，后一个文件的插入点仍在整段图文之后", () => {
      const { handle, options, view } = pasteMixedImage('<p>说明</p><img src="file:///tmp/a.png" alt="图"><p>尾段</p>', [])
      const first = handle.current!.captureAttachmentInsertion({ placeholders: options.slots })!
      const second = handle.current!.captureInsertion()!
      first.place([{ markdown: "![甲](a.png)" }])
      second.insert("![乙](b.png)")
      expect(view.state.doc.toString()).toMatch(/说明[\s\S]+a.png[\s\S]+尾段[\s\S]+b.png/)
    })

    it("先续写再撤销两次，图片完成后仍能逐次重做粘贴和续写", () => {
      const { handle, options, view } = pasteMixedImage('<p>说明</p><img src="file:///tmp/a.png" alt="图">', [])
      const insertion = handle.current!.captureAttachmentInsertion({ placeholders: options.slots })!
      act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "补充" }, userEvent: "input.type" }))
      act(() => handle.current!.undo())
      act(() => handle.current!.undo())
      insertion.place([{ markdown: "![甲](a.png)" }])
      act(() => handle.current!.redo())
      expect(view.state.doc.toString()).toContain("说明")
      expect(view.state.doc.toString()).not.toContain("图片写入中")
      act(() => handle.current!.redo())
      expect(view.state.doc.toString()).toContain("补充")
      expect(view.state.doc.toString()).toContain("![甲](a.png)")
      act(() => handle.current!.undo())
      act(() => handle.current!.undo())
      expect(view.state.doc.toString()).toBe("正文")
    })

    it("写失败时就地把占位换成失败说明并保留 alt，不留一句「写入中」", () => {
      const { handle, options } = pasteMixedImage(
        '<p>文字 A</p><p><img src="file:///tmp/a.png" alt="示意图"></p>',
        [],
      )
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: options?.slots })!
      insertion.place([{ markdown: null, reason: "远端拒绝" }])

      const doc = editorView().state.doc.toString()
      expect(doc).toContain("示意图（图片写入失败：远端拒绝）")
      expect(doc).not.toContain("图片写入中")
    })

    it("占位处的文字被用户改过就绝不覆盖，引用交回队列走降级", () => {
      const { handle, options } = pasteMixedImage('<p><img src="file:///tmp/a.png" alt="示意图"></p>', [])
      const from = options!.slots![0]!.from
      const view = editorView()
      // 用户把占位改成了自己的字：那是他的正文，不能被一张图顶掉。
      act(() => {
        const slot = options!.slots![0]!
        view.dispatch({ changes: { from, insert: "我自己写的", to: from + slot.text.length } })
      })
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: options?.slots })!
      const outcome = insertion.place([{ markdown: "![示意图](attachments/示意图.png)" }])

      expect(outcome.placed).toBe(0)
      expect(outcome.unplaced).toContain("![示意图](attachments/示意图.png)")
      expect(view.state.doc.toString()).toContain("我自己写的")
    })

    it("撤销掉这次粘贴后不往笔记末尾硬塞，如实报成 dropped", () => {
      const { handle, options } = pasteMixedImage('<p><img src="file:///tmp/a.png" alt="示意图"></p>', [])
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: options?.slots })!
      // 撤销把占位整段删掉了（模拟用户撤销这次粘贴）。
      const view = editorView()
      act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "正文" } }))
      const outcome = insertion.place([{ markdown: "![示意图](attachments/示意图.png)" }])

      expect(outcome).toEqual({ results: ["dropped"], dropped: 1, leftover: [], placed: 0, slots: [null], unplaced: "" })
    })

    it("这一批还没轮到这一项时占位原样留着，不写成凭空的失败说明", () => {
      const { handle, options } = pasteMixedImage('<p><img src="file:///tmp/a.png" alt="示意图"></p>', [])
      const before = editorView().state.doc.toString()
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: options?.slots })!
      // null = 这次没有它的结果（重试批次里不含已成功的项）：正文一个字都不能动。
      const outcome = insertion.place([null])

      expect(outcome.placed).toBe(0)
      expect(editorView().state.doc.toString()).toBe(before)
      expect(before).toContain("示意图（图片写入中…）")
    })

    it.each([undefined, () => false])("宿主未提供或拒绝写入时保留图文并标明无法导入（%s）", (onInsertFiles) => {
      const image = new File(["png"], "本地图片.png", { type: "image/png" })
      // onInsertFiles 返回 false = 只读/库不支持写附件：占位必须自己收拾干净，
      // 否则正文里留下一句永远不会兑现的「图片写入中…」。
      mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} value="正文" />)
      act(() => { editorView().contentDOM.dispatchEvent(pasteEvent({ files: [image], html: '<p>文字 A</p><p><img src="file:///tmp/a.png" alt="示意图"></p>' })) })

      const doc = editorView().state.doc.toString()
      expect(doc).not.toContain("图片写入中")
      expect(doc).toContain("图片无法导入")
      expect(doc).toContain("文字 A")
    })

    it("多张图片的落点各自独立，替换其中一张不会挪动另一张", () => {
      const first = new File(["png"], "甲.png", { type: "image/png" })
      const second = new File(["png"], "乙.png", { type: "image/png" })
      const handle = createRef<MarkdownEditorHandle>()
      const onInsertFiles = vi.fn()
      mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} ref={handle} sessionKey="vault:A" storageKey="vault:A" value="" />)
      act(() => {
        editorView().contentDOM.dispatchEvent(pasteEvent({
          files: [first, second],
          html: '<p><img src="file:///tmp/a.png" alt="甲"></p><p><img src="file:///tmp/b.png" alt="乙"></p>',
        }))
      })
      const slots = onInsertFiles.mock.calls[0][2]!.slots!
      expect(slots).toHaveLength(2)
      const insertion = handle.current!.captureAttachmentInsertion({ ownerSessionKey: "vault:A", placeholders: slots })!
      // 第一张写失败、第二张成功：失败那处只换掉自己的占位，第二张仍落在原位。
      const outcome = insertion.place([
        { markdown: null, reason: "拒绝" },
        { markdown: "![乙](attachments/乙.png)" },
      ])

      expect(outcome.placed).toBe(1)
      const doc = editorView().state.doc.toString()
      expect(doc.indexOf("甲（图片写入失败：拒绝）")).toBeLessThan(doc.indexOf("![乙](attachments/乙.png)"))
    })
  })

  it("附件书签的归属笔记与当前笔记不一致时拒绝取书签", () => {
    // 身份，书签自己的守卫也会通过，引用就写进了错误的笔记。发起式必须一路带下来。
    const handle = createRef<MarkdownEditorHandle>()
    mount(<MarkdownEditor onChange={() => {}} ref={handle} sessionKey="cache-1:session-a" value="正文" />)
    expect(handle.current!.captureInsertion(undefined, "cache-1:session-a")).not.toBeNull()
    expect(handle.current!.captureInsertion(undefined, "cache-1:session-b")).toBeNull()
  })

  it("菜单粘贴可读取浏览器图片，并绑定触发时的插入位置", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    const image = new Blob(["png"], { type: "image/png" })
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn().mockResolvedValue([{ getType: vi.fn().mockResolvedValue(image), types: ["image/png"] }]),
    } })
    const onInsertFiles = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} ref={handle} value="正文" />)
    act(() => { handle.current!.findText("正文") })
    await act(async () => { expect(await handle.current!.pasteAtSelection()).toBe(true) })
    expect(onInsertFiles).toHaveBeenCalledWith([expect.objectContaining({ type: "image/png" })])
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("菜单读取到网页文字与图片时优先粘贴文字", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    const blobs = {
      "image/png": new Blob(["png"], { type: "image/png" }),
      "text/plain": { text: vi.fn().mockResolvedValue("网页正文") },
    }
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn().mockResolvedValue([{
        getType: vi.fn((type: keyof typeof blobs) => Promise.resolve(blobs[type] as Blob)),
        types: ["text/plain", "image/png"],
      }]),
    } })
    const onChange = vi.fn()
    const onInsertFiles = vi.fn()
    mount(<MarkdownEditor onChange={onChange} onInsertFiles={onInsertFiles} ref={handle} value="原文" />)
    const pending = handle.current!.captureInsertion()!
    await act(async () => { expect(await handle.current!.pasteAtSelection()).toBe(true) })
    expect(onChange).toHaveBeenLastCalledWith("网页正文原文", expect.anything())
    expect(onInsertFiles).not.toHaveBeenCalled()
    // 菜单粘入的文字也在先前发起的截图之后。
    act(() => { pending.insert("![图](a.png)\n") })
    expect(editorView().state.doc.toString()).toBe("![图](a.png)\n网页正文原文")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("复制从即时预览结构行可见文字起点开始的选区时补回 Markdown 前缀", async () => {
    const content = [
      "- 第一项",
      "  - [x] 子任务",
      "> 1. 引用有序",
    ].join("\n")
    expect(markdownRangeText(content, content.indexOf("第一项"), content.indexOf("\n  - [x]"))).toBe("- 第一项")
    expect(markdownRangeText(content, content.indexOf("第一项"), content.indexOf("第一项") + 1)).toBe("第")
    expect(markdownRangeText(content, content.indexOf("子任务"), content.indexOf("\n>"))).toBe("  - [x] 子任务")
    expect(markdownRangeText(content, content.indexOf("1. "), content.length, true)).toBe("> 1. 引用有序")
    expect(markdownRangeText("1. 第一项", 3, 6)).toBe("第一项")
    expect(markdownRangeText("- **粗体**", 4, 6)).toBe("- **粗体**")
    expect(markdownRangeText("- 第一项\n- **粗体**", 2, 12)).toBe("- 第一项\n- **粗体**")
    expect(markdownRangeText("- 第一项\n- **粗体** 后续", 2, 12)).toBe("- 第一项\n- **粗体")
    expect(markdownRangeText("# 一级标题", 2, 6)).toBe("# 一级标题")
    expect(markdownRangeText("# 一级标题", 2, 4)).toBe("一级")
    expect(markdownRangeText("Setext\n===", 0, 6)).toBe("Setext")
    expect(markdownRangeText("- &amp;word", 7, 11)).toBe("word")
    expect(markdownRangeText(content, content.indexOf("一项"), content.indexOf("一项") + 2)).toBe("一项")
    expect(markdownRangeText("    - code", 6, 10)).toBe("code")
  })

  it("结构行复制不依赖当前行还在 live-preview 可见装饰范围内", async () => {
    const content = `- 第一项\n\n${"长段落".repeat(2000)}\n\n- 最后一项`
    const from = content.indexOf("第一项")
    const to = content.indexOf("最后一项") + "最后一项".length
    expect(markdownRangeText(content, from, to, false, false)).toBe(content)
  })

  it("空光标停在结构标记上时按即时预览可见源码处理，不补未选前缀", () => {
    const content = "- 第一项"
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: content,
        extensions: [markdown({ base: markdownLanguage }), markdownLivePreview({}), EditorState.allowMultipleSelections.of(true)],
        selection: EditorSelection.create([
          EditorSelection.cursor(0),
          EditorSelection.range(2, content.length),
        ]),
      }),
    })
    ensureSyntaxTree(view.state, content.length, 1000)
    expect(selectedMarkdownRange(view)?.text).toBe("第一项")
    view.destroy()
  })

  it("结构前缀只有部分被隐藏时不补可见且未选中的源码", () => {
    const content = "> - body"
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: content,
        extensions: [markdown({ base: markdownLanguage }), markdownLivePreview({}), EditorState.allowMultipleSelections.of(true)],
        selection: EditorSelection.create([
          EditorSelection.cursor(0),
          EditorSelection.range(4, content.length),
        ]),
      }),
    })
    ensureSyntaxTree(view.state, content.length, 1000)
    expect(selectedMarkdownRange(view)?.text).toBe("body")
    view.destroy()
  })

  it("组合阶段的系统历史和快捷键不会越过候选词撤销正文", () => {
    mount(<MarkdownEditor onChange={() => {}} value="原文" />)
    const view = editorView()
    act(() => {
      view.dispatch({ changes: { from: 2, insert: "A" }, userEvent: "input.type" })
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true }))
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(view.state.doc.toString()).toBe("原文A")
    act(() => {
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true }))
    })
    expect(view.state.doc.toString()).toBe("原文")
  })

  it.each(["delete.cut", "input.paste"])("%s 后紧接着输入时可以单独撤销并重做", (userEvent) => {
    const handle = createRef<MarkdownEditorHandle>()
    mount(<MarkdownEditor ref={handle} onChange={() => {}} value="甲乙" />)
    const view = editorView()
    const insert = userEvent === "delete.cut" ? "" : "丙"
    act(() => {
      view.dispatch({ changes: { from: 1, to: 2, insert }, userEvent })
      view.dispatch({ changes: { from: view.state.doc.length, insert: "续写" }, userEvent: "input.type" })
      handle.current!.undo()
    })
    expect(view.state.doc.toString()).toBe("甲" + insert)
    act(() => handle.current!.undo())
    expect(view.state.doc.toString()).toBe("甲乙")
    act(() => handle.current!.redo())
    expect(view.state.doc.toString()).toBe("甲" + insert)
  })

  it("工具栏复制与剪切使用同一份带 Markdown 前缀的选区文本", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    mount(<MarkdownEditor onChange={() => {}} ref={handle} value={"- 第一项\n- 第二项"} />)
    const view = editorView()
    const from = view.state.doc.toString().indexOf("第一项")
    act(() => { view.dispatch({ selection: { anchor: from, head: view.state.doc.length } }) })

    await act(async () => { expect(await handle.current!.copySelection()).toBe(true) })
    expect(writeText).toHaveBeenLastCalledWith("- 第一项\n- 第二项")

    await act(async () => { expect(await handle.current!.cutSelection()).toBe(true) })
    expect(writeText).toHaveBeenLastCalledWith("- 第一项\n- 第二项")
    expect(editorView().state.doc.toString()).toBe("")
    act(() => { handle.current!.undo() })
    expect(editorView().state.doc.toString()).toBe("- 第一项\n- 第二项")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it.each(["剪切", "粘贴"])("菜单%s等待授权时开始中文组词，不改写选区", async (action) => {
    const handle = createRef<MarkdownEditorHandle>()
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const clipboard = { writeText: () => pending, readText: async () => { await pending; return "新文字" } }
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard })
    mount(<MarkdownEditor compact onChange={() => {}} ref={handle} value="保留选区" />)
    const view = editorView()
    try {
      act(() => { view.dispatch({ selection: { anchor: 0, head: 2 } }) })
      const done = action === "剪切" ? handle.current!.cutSelection() : handle.current!.pasteAtSelection()
      act(() => { view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })) })
      finish()
      await expect(done).resolves.toBe(false)
      expect(view.state.doc.toString()).toBe("保留选区")
      expect(view.state.selection.main).toMatchObject({ from: 0, to: 2 })
    } finally {
      act(() => { view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })) })
      Reflect.deleteProperty(navigator, "clipboard")
    }
  })

  it("工具栏复制与剪切支持多个选区并按同一批范围删除", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    mount(<MarkdownEditor onChange={() => {}} ref={handle} value={"- 第一项\n- 第二项\n- 第三项"} />)
    const view = editorView()
    const doc = view.state.doc.toString()
    const first = doc.indexOf("第一项")
    const third = doc.indexOf("第三项")
    act(() => {
      view.dispatch({
        selection: EditorSelection.create([
          EditorSelection.range(first, doc.indexOf("\n")),
          EditorSelection.range(third, doc.length),
        ]),
      })
    })

    await act(async () => { expect(await handle.current!.copySelection()).toBe(true) })
    expect(writeText).toHaveBeenLastCalledWith("- 第一项\n- 第三项")

    await act(async () => { expect(await handle.current!.cutSelection()).toBe(true) })
    expect(writeText).toHaveBeenLastCalledWith("- 第一项\n- 第三项")
    expect(editorView().state.doc.toString()).toBe("\n- 第二项\n")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("原生 copy/cut 与工具栏保持同样的 Markdown 选区语义", () => {
    mount(<MarkdownEditor onChange={() => {}} value={"- 第一项\n- 第二项"} />)
    const view = editorView()
    const from = view.state.doc.toString().indexOf("第一项")
    act(() => { view.focus(); view.dispatch({ selection: { anchor: from, head: view.state.doc.length } }) })

    const copy = clipboardEvent("copy")
    act(() => { view.contentDOM.dispatchEvent(copy.event) })
    expect(copy.event.defaultPrevented).toBe(true)
    expect(copy.data.get("text/plain")).toBe("- 第一项\n- 第二项")

    const cut = clipboardEvent("cut")
    act(() => { view.contentDOM.dispatchEvent(cut.event) })
    expect(cut.event.defaultPrevented).toBe(true)
    expect(cut.data.get("text/plain")).toBe("- 第一项\n- 第二项")
    expect(view.state.doc.toString()).toBe("")
  })

  it("原生复制多个选区时逐段补齐结构前缀并用换行拼接", () => {
    mount(<MarkdownEditor onChange={() => {}} value={"- 第一项\n- 第二项"} />)
    const view = editorView()
    const doc = view.state.doc.toString()
    const first = doc.indexOf("第一项")
    const second = doc.indexOf("第二项")
    act(() => {
      view.focus()
      view.dispatch({
        selection: EditorSelection.create([
          EditorSelection.range(first, doc.indexOf("\n")),
          EditorSelection.range(second, doc.length),
        ]),
      })
    })

    const copy = clipboardEvent("copy")
    act(() => { view.contentDOM.dispatchEvent(copy.event) })
    expect(copy.event.defaultPrevented).toBe(true)
    expect(copy.data.get("text/plain")).toBe("- 第一项\n- 第二项")
  })

  it("原生剪切写剪贴板失败时不删除编辑器内容", () => {
    mount(<MarkdownEditor onChange={() => {}} value="- 第一项" />)
    const view = editorView()
    act(() => { view.focus(); view.dispatch({ selection: { anchor: 2, head: view.state.doc.length } }) })

    const event = new Event("cut", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "clipboardData", { value: {
      clearData: vi.fn(),
      setData: vi.fn(() => { throw new Error("denied") }),
    } })
    act(() => { view.contentDOM.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe("- 第一项")
  })

  it("编辑器失焦时原生复制不截获页面其它 DOM 选区", () => {
    mount(<MarkdownEditor onChange={() => {}} value="- 第一项" />)
    const view = editorView()
    act(() => { view.dispatch({ selection: { anchor: 2, head: view.state.doc.length } }) })
    const input = document.createElement("input")
    document.body.append(input)
    input.focus()

    const copy = clipboardEvent("copy")
    act(() => { view.contentDOM.dispatchEvent(copy.event) })
    expect(copy.event.defaultPrevented).toBe(false)
    expect(copy.data.get("text/plain")).toBeUndefined()
  })

  it("页面真实 DOM 选区不完全属于编辑器时不接管原生复制", () => {
    mount(<MarkdownEditor onChange={() => {}} value="- 第一项" />)
    const view = editorView()
    act(() => { view.focus(); view.dispatch({ selection: { anchor: 2, head: view.state.doc.length } }) })
    const outside = document.createElement("div")
    outside.textContent = "外部文字"
    document.body.append(outside)
    const selection = vi.spyOn(document, "getSelection").mockReturnValue({
      anchorNode: outside.firstChild,
      focusNode: outside.firstChild,
      isCollapsed: false,
      rangeCount: 1,
    } as Selection)

    const copy = clipboardEvent("copy")
    act(() => { view.contentDOM.dispatchEvent(copy.event) })
    expect(copy.data.get("text/plain")).not.toBe("- 第一项")
    selection.mockRestore()
  })

  it("原生复制不接管表格单元格 textarea 自己的选区", () => {
    mount(<MarkdownEditor onChange={() => {}} value={"| A | B |\n| --- | --- |\n| 1 | 2 |"} />)
    const view = editorView()
    const textarea = document.createElement("textarea")
    textarea.value = "cell"
    view.contentDOM.append(textarea)
    textarea.setSelectionRange(0, 4)

    const copy = clipboardEvent("copy")
    act(() => { textarea.dispatchEvent(copy.event) })
    expect(copy.event.defaultPrevented).toBe(false)
    expect(copy.data.get("text/plain")).toBeUndefined()
  })

  it("菜单图片使用默认书签，附件完成后光标落到图片引用之后", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn().mockResolvedValue([{
        getType: vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" })),
        types: ["image/png"],
      }]),
    } })
    const markdown = "![截图](../attachments/截图.png)\n"
    const onInsertFiles = vi.fn(() => {
      handle.current!.captureInsertion()!.insert(markdown)
    })
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} ref={handle} value="正文" />)
    act(() => { handle.current!.findText("正文") })
    await act(async () => { expect(await handle.current!.pasteAtSelection()).toBe(true) })
    expect(onInsertFiles).toHaveBeenCalledWith([expect.objectContaining({ type: "image/png" })])
    expect(editorView().state.selection.main.head).toBe(markdown.length)
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("Cmd-Shift-V 走 paste 事件的 text/plain，不做 HTML 转 Markdown", async () => {
    // 剪贴板里同时有富文本与纯文本：默认粘贴会把 HTML 转成 Markdown，
    // 纯文本粘贴必须原样落地 text/plain。优先用 paste 事件里现成的文本，
    // 不申请剪贴板读取权限——这里把 clipboard.read 设成会失败，一旦被迫走读取就会暴露。
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: () => Promise.reject(new Error("不应读取剪贴板")),
      readText: () => Promise.reject(new Error("不应读取剪贴板")),
    } })
    mount(<MarkdownEditor onChange={() => {}} value="原文" />)
    const view = editorView()
    act(() => { view.dispatch({ selection: { anchor: view.state.doc.length } }) })

    // 按键序列与真实一致：Meta → Shift → v，中途不能被当成「新按键」清掉标记。
    const held = () => ({ bubbles: true, cancelable: true, metaKey: true, shiftKey: true })
    act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { ...held(), key: "Meta" })) })
    act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { ...held(), key: "Shift" })) })
    const event = new KeyboardEvent("keydown", { ...held(), key: "v" })
    act(() => { view.contentDOM.dispatchEvent(event) })
    // 不能吞掉按键：拦掉之后 paste 事件根本不会派发，剪贴板里的 text/plain 就浪费了。
    expect(event.defaultPrevented).toBe(false)

    // html 与 text 刻意写成不同内容：走了 HTML 转换会落地「加粗内容」，
    // 只有真的取 text/plain 才会是下面这串字面星号。
    const paste = pasteEvent({ html: "<p><strong>加粗内容</strong></p>", text: "原样**星号**文字" })
    act(() => { view.contentDOM.dispatchEvent(paste) })
    expect(paste.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe("原文原样**星号**文字")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("没有 paste 事件时由 keyup 兜底读取剪贴板", async () => {
    // macOS 的 ⌘⇧V 不是粘贴命令，浏览器不会派发 paste 事件；此时只能主动读剪贴板。
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn().mockResolvedValue([{
        getType: vi.fn((type: string) => Promise.resolve(type === "text/plain" ? { text: () => Promise.resolve("**不转义** 的字面文字") } : new Blob(["<strong>不转义</strong> 的字面文字"], { type: "text/html" }))),
        types: ["text/html", "text/plain"],
      }]),
    } })
    mount(<MarkdownEditor onChange={() => {}} value="原文" />)
    const view = editorView()
    act(() => { view.dispatch({ selection: { anchor: view.state.doc.length } }) })

    act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "v", metaKey: true, shiftKey: true })) })
    // 没有 paste 事件，直接松开按键。
    act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "v", metaKey: true, shiftKey: true })) })

    await act(async () => { for (let attempt = 0; attempt < 30 && !view.state.doc.toString().includes("字面文字"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10)) })
    expect(view.state.doc.toString()).toBe("原文**不转义** 的字面文字")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("剪贴板里没有纯文本时提示，不改动正文", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn().mockResolvedValue([{ getType: vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" })), types: ["image/png"] }]),
    } })
    const onPasteError = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onPasteError={onPasteError} value="原文" />)
    const view = editorView()
    // 同上：走 keyup 兜底这条会真正读剪贴板的路径。
    act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "v", metaKey: true, shiftKey: true })) })
    act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "v", metaKey: true, shiftKey: true })) })

    await act(async () => { for (let attempt = 0; attempt < 30 && !onPasteError.mock.calls.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10)) })
    expect(onPasteError).toHaveBeenCalledWith("剪贴板里没有纯文本内容")
    expect(view.state.doc.toString()).toBe("原文")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("剪贴板被拒时普通粘贴仍走 paste 事件，不依赖 Clipboard API", async () => {
    // 审阅指出的退化路径：Web / Windows / iOS 上 Clipboard API 可能被拒或不可用。
    // 只要 paste 事件带着 text/plain 到达，默认粘贴就必须照常工作。
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: () => Promise.reject(new DOMException("denied", "NotAllowedError")),
      readText: () => Promise.reject(new DOMException("denied", "NotAllowedError")),
    } })
    mount(<MarkdownEditor onChange={() => {}} value="原文" />)
    const view = editorView()
    act(() => { view.dispatch({ selection: { anchor: view.state.doc.length } }) })

    act(() => { view.contentDOM.dispatchEvent(pasteEvent({ text: "贴进来的纯文字" })) })
    expect(view.state.doc.toString()).toBe("原文贴进来的纯文字")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("菜单异步读取期间选区变化会取消图片插入", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    let resolveRead!: (value: ClipboardItem[]) => void
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn(() => new Promise<ClipboardItem[]>((resolve) => { resolveRead = resolve })),
    } })
    const onInsertFiles = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} ref={handle} value="甲乙" />)
    const pending = handle.current!.pasteAtSelection()
    act(() => { handle.current!.findText("乙") })
    resolveRead([{ getType: vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" })), types: ["image/png"] } as unknown as ClipboardItem])
    await act(async () => { expect(await pending).toBe(false) })
    expect(onInsertFiles).not.toHaveBeenCalled()
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("菜单图片与快捷粘贴一致，不把附件插进代码范围", async () => {
    const handle = createRef<MarkdownEditorHandle>()
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn().mockResolvedValue([{
        getType: vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" })),
        types: ["image/png"],
      }]),
    } })
    const onInsertFiles = vi.fn()
    const onPasteError = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} onPasteError={onPasteError} ref={handle} value="正文 `code`" />)
    act(() => { handle.current!.findText("code") })
    await act(async () => { expect(await handle.current!.pasteAtSelection()).toBe(false) })
    expect(onInsertFiles).not.toHaveBeenCalled()
    expect(onPasteError).toHaveBeenCalledWith("代码范围内不能插入图片，请移到正文后再粘贴")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it.each([false, true])("在代码块选区粘贴截图保留代码并提示（事件需读剪贴板：%s）", async (emptyEvent) => {
    const image = new File(["png"], "截图.png", { type: "image/png" })
    const read = vi.fn().mockResolvedValue([{ types: ["image/png"], getType: () => Promise.resolve(image) }])
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { read } })
    const handle = createRef<MarkdownEditorHandle>()
    const onInsertFiles = vi.fn()
    const onPasteError = vi.fn()
    const code = ["```js", "const a = 1", "```"].join("\n")
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} onPasteError={onPasteError} ref={handle} value={code} />)
    act(() => { handle.current!.findText("const") })
    const view = editorView()
    const selection = view.state.selection
    const event = pasteEvent(emptyEvent ? {} : { files: [image] })
    await act(async () => { view.contentDOM.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(read).toHaveBeenCalledTimes(emptyEvent ? 1 : 0)
    expect(onPasteError).toHaveBeenCalledWith("代码范围内不能插入图片，请移到正文后再粘贴")
    expect(onInsertFiles).not.toHaveBeenCalled()
    expect(view.state.doc.toString()).toBe(code)
    expect(view.state.selection.eq(selection)).toBe(true)
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("DOM 空事件异步兜底期间切换会话和附件处理器会取消迟到图片", async () => {
    let resolveRead!: (value: ClipboardItem[]) => void
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: vi.fn(() => new Promise<ClipboardItem[]>((resolve) => { resolveRead = resolve })),
    } })
    const first = vi.fn()
    const second = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onInsertFiles={first} sessionKey="note-a" value="相同正文" />)
    act(() => { editorView().contentDOM.dispatchEvent(pasteEvent({})) })
    act(() => { root!.render(<MarkdownEditor onChange={() => {}} onInsertFiles={second} sessionKey="note-b" value="相同正文" />) })
    resolveRead([{ getType: vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" })), types: ["image/png"] } as unknown as ClipboardItem])
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("代码范围粘贴始终走纯文本路径，不把 URL 或 HTML 转成 Markdown", () => {
    const fenced = EditorState.create({
      doc: "```ts\nconst url = old\n```",
      extensions: [markdown({ base: markdownLanguage })],
      selection: { anchor: 14, head: 17 },
    })
    expect(shouldPasteAsPlainText(fenced)).toBe(true)

    const inline = EditorState.create({
      doc: "正文 `old` 结尾",
      extensions: [markdown({ base: markdownLanguage })],
      selection: { anchor: 4, head: 7 },
    })
    expect(shouldPasteAsPlainText(inline)).toBe(true)

    const paragraph = EditorState.create({
      doc: "正文 old 结尾",
      extensions: [markdown({ base: markdownLanguage })],
      selection: { anchor: 3, head: 6 },
    })
    expect(shouldPasteAsPlainText(paragraph)).toBe(false)
  })
  it("keeps an attachment bookmark while the cursor moves and earlier text changes", () => {
    const handle = createRef<MarkdownEditorHandle>()
    const onChange = vi.fn()
    mount(<MarkdownEditor onChange={onChange} ref={handle} value="开头 目标 结尾" />)
    act(() => { handle.current!.findText("目标") })
    const insertion = handle.current!.captureInsertion()!
    act(() => {
      handle.current!.findText("开头", "next", true)
      handle.current!.insertText("更长的开头")
      expect(insertion.insert("附件")).toBe(true)
    })
    expect(onChange).toHaveBeenLastCalledWith("更长的开头 附件目标 结尾", expect.anything())
  })

  it("rejects a late attachment after its editor was unmounted", () => {
    const handle = createRef<MarkdownEditorHandle>()
    mount(<MarkdownEditor onChange={() => {}} ref={handle} value="正文" />)
    const insertion = handle.current!.captureInsertion()!
    act(() => { root!.render(<div />) })
    expect(insertion.insert("附件")).toBe(false)
  })

  // 附件书签（captureInsertion → 异步完成后 insert）的行为约定，逐条对应审计场景。
  describe("附件插入书签", () => {
    it.each([false, true])("连续粘贴两张截图后继续打字，保持操作顺序和光标（写入中续写=%s）", (typeWhileWriting) => {
      const handle = createRef<MarkdownEditorHandle>()
      const pending: BookmarkInsertion[] = []
      const onInsertFiles = () => { pending.push(handle.current!.captureInsertion()!) }
      mount(<MarkdownEditor onChange={() => {}} onInsertFiles={onInsertFiles} ref={handle} value="" />)
      const view = editorView()
      const typeText = () => view.dispatch(view.state.replaceSelection("继续写"), { userEvent: "input.type" })
      act(() => {
        for (const name of ["甲", "乙"]) {
          view.contentDOM.dispatchEvent(pasteEvent({ files: [new File(["png"], name + ".png", { type: "image/png" })] }))
        }
        if (typeWhileWriting) typeText()
        pending[0].insert("![甲](a.png)\n")
        pending[1].insert("![乙](b.png)\n")
        if (!typeWhileWriting) typeText()
      })
      expect(view.state.doc.toString()).toBe("![甲](a.png)\n![乙](b.png)\n继续写")
      expect(view.state.selection.main.head).toBe(view.state.doc.length)
    })

    it.each(["cursor", "drop"] as const)("排队中的附件保留发起位置（%s），随正文变化映射且不抢新光标", async (mode) => {
      const handle = createRef<MarkdownEditorHandle>()
      const original = "开头\n\n目标段落\n\n结尾"
      mount(<MarkdownEditor onChange={() => {}} ref={handle} sessionKey="vault:A" storageKey="vault:A" value={original} />)
      const view = editorView()
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let calls = 0
      const queue = createAttachmentQueue({
        fallback: () => ({ placed: false, notice: "不应走降级" }),
        write: async () => {
          if (++calls === 1) { await gate; return { errors: ["首批失败"], markdown: "" } }
          return { errors: [], markdown: "![图](x.png)" }
        },
      })
      const target = { cacheId: "vault", editorSessionKey: "A", noteId: "A", noteTitle: "甲" }
      queue.enqueue({ target, files: [new File(["a"], "first.png")], insertions: { capture: () => null } })
      act(() => view.dispatch({ selection: { anchor: original.indexOf("目标") } }))
      const position = mode === "drop" ? original.indexOf("目标") : undefined
      // 没有占位（拖入/文件选择器）走书签路径。聚合与「所有结果一次性落笔」这一步
      // 属于编辑器，这里按它的契约调用 insert，段落分隔由编辑器自己补。
      const id = queue.enqueue({ target, files: [new File(["b"], "second.png")], insertions: {
        capture: () => {
          const bookmark = handle.current?.captureInsertion(position, "vault:A") ?? null
          if (!bookmark) return null
          return {
            dispose: bookmark.dispose,
            place: (placements) => {
              const snippets = placements.map((placement) => placement?.markdown?.trimEnd() ?? "").filter(Boolean)
              const markdown = snippets.length > 0 ? `${snippets.join("\n\n")}\n` : ""
              return {
                results: placements.map((p) => p?.markdown ? "inserted" : null),
                dropped: 0,
                leftover: [],
                placed: markdown && bookmark.insert(markdown) ? 1 : 0,
                slots: placements.map(() => null),
                unplaced: "",
              }
            },
          }
        },
      } })!
      act(() => view.dispatch({ changes: { from: 0, insert: "新增前缀" }, selection: { anchor: original.length + 4 } }))
      await act(async () => {
        release()
        for (let count = 0; count < 100 && queue.getSnapshot().find((batch) => batch.id === id)?.status !== "done"; count++) {
          await new Promise((resolve) => setTimeout(resolve, 0))
        }
      })
      expect(queue.getSnapshot().find((batch) => batch.id === id)?.insertion).toBe("inserted")
      expect(view.state.doc.toString()).toBe("新增前缀开头\n\n![图](x.png)\n目标段落\n\n结尾")
      expect(view.state.selection.main.head).toBe(view.state.doc.length)
    })

    it("有文字选区时插入图片不删除选中文字，插入点在选区起点", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const onChange = vi.fn()
      mount(<MarkdownEditor onChange={onChange} ref={handle} value="甲乙丙丁" />)
      act(() => { handle.current!.findText("乙丙") })
      const insertion = handle.current!.captureInsertion()!
      act(() => { expect(insertion.insert("![图](x.png)\n")).toBe(true) })
      expect(onChange).toHaveBeenLastCalledWith("甲![图](x.png)\n乙丙丁", expect.anything())
    })

    it("等待期间光标移到别处继续写作，插入完成不打断当前光标", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} value={"开头 目标 结尾\n\n第二段"} />)
      act(() => { handle.current!.findText("目标") })
      const insertion = handle.current!.captureInsertion()!
      act(() => { handle.current!.findText("第二段", "next", true) })
      const before = editorView().state.selection.main.head
      act(() => { expect(insertion.insert("![图](x.png)\n")).toBe(true) })
      const state = editorView().state
      // 光标留在「第二段」所在行（位置随插入映射前移），不跳回插入点。
      expect(state.doc.lineAt(state.selection.main.head).text).toBe("第二段")
      expect(state.selection.main.head).toBeGreaterThan(before)
    })

    it("光标仍停在插入点时，完成后光标落在图片之后", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} value="开头 目标 结尾" />)
      act(() => { handle.current!.findText("目标") })
      const insertion = handle.current!.captureInsertion()!
      const text = "![图](x.png)\n"
      act(() => { expect(insertion.insert(text)).toBe(true) })
      expect(editorView().state.selection.main.head).toBe(3 + text.length)
    })

    it("等待期间删除原目标段落，插入落在映射后的原位置", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const onChange = vi.fn()
      mount(<MarkdownEditor onChange={onChange} ref={handle} value="开头 目标 结尾" />)
      act(() => { handle.current!.findText("目标") })
      const insertion = handle.current!.captureInsertion()!
      act(() => { editorView().dispatch({ changes: { from: 3, to: 6 } }) })
      act(() => { expect(insertion.insert("![图](x.png)\n")).toBe(true) })
      expect(onChange).toHaveBeenLastCalledWith("开头 ![图](x.png)\n结尾", expect.anything())
    })

    it("多张图片一次插入作为一步撤销与重做", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} value="正文" />)
      act(() => { handle.current!.findText("正文") })
      const insertion = handle.current!.captureInsertion()!
      const images = "![甲](a.png)\n\n![乙](b.png)\n"
      act(() => { expect(insertion.insert(images)).toBe(true) })
      act(() => { handle.current!.undo() })
      expect(editorView().state.doc.toString()).toBe("正文")
      act(() => { handle.current!.redo() })
      expect(editorView().state.doc.toString()).toBe(`${images}正文`)
    })

    it("撤销插入不连带撤销插入前的输入", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} value="正文" />)
      // 模拟用户在插图前刚敲过一个字（与随后的附件插入落在同一撤销时间窗内）。
      act(() => { editorView().dispatch({ changes: { from: 2, insert: "新" }, selection: { anchor: 3 }, userEvent: "input.type" }) })
      const insertion = handle.current!.captureInsertion()!
      act(() => { expect(insertion.insert("![图](x.png)\n")).toBe(true) })
      act(() => { handle.current!.undo() })
      expect(editorView().state.doc.toString()).toBe("正文新")
    })

    it("图片刚插入就续写，撤销先退文字，再退图片，重做顺序相同", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} value="" />)
      const view = editorView()
      const image = "![图](image.png)\n"
      act(() => {
        handle.current!.captureInsertion()!.insert(image)
        view.dispatch(view.state.replaceSelection("说明"), { userEvent: "input.type" })
      })
      act(() => handle.current!.undo())
      expect(view.state.doc.toString()).toBe(image)
      act(() => handle.current!.undo())
      expect(view.state.doc.toString()).toBe("")
      act(() => handle.current!.redo())
      expect(view.state.doc.toString()).toBe(image)
      act(() => handle.current!.redo())
      expect(view.state.doc.toString()).toBe(image + "说明")
    })

    it("同一个书签只能落笔一次，迟到的重复回调不会重复插入", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const onChange = vi.fn()
      mount(<MarkdownEditor onChange={onChange} ref={handle} value="正文" />)
      const insertion = handle.current!.captureInsertion()!
      act(() => { expect(insertion.insert("![图](x.png)\n")).toBe(true) })
      expect(insertion.insert("![图](x.png)\n")).toBe(false)
      expect(onChange).toHaveBeenLastCalledWith("![图](x.png)\n正文", expect.anything())
    })

    it("支持显式插入位置（文件拖入的落点），与旧光标无关", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const onChange = vi.fn()
      mount(<MarkdownEditor onChange={onChange} ref={handle} value={"第一段\n\n第二段"} />)
      act(() => { handle.current!.findText("第一段") })
      const insertion = handle.current!.captureInsertion(5)!
      act(() => { expect(insertion.insert("![图](x.png)\n")).toBe(true) })
      expect(onChange).toHaveBeenLastCalledWith("第一段\n\n![图](x.png)\n第二段", expect.anything())
    })
  })

  it("separates an image from a table even with following document content", () => {
    const handle = createRef<MarkdownEditorHandle>()
    const onChange = vi.fn()
    mount(<MarkdownEditor onChange={onChange} ref={handle} value={"| A | B |\n| --- | --- |\n| 1 | 2 |\n\n后续正文"} />)
    act(() => { handle.current!.revealLine(4); handle.current!.insertText("![图](image.png)\n") })
    expect(onChange.mock.calls[onChange.mock.calls.length - 1]?.[0]).toContain("| 1 | 2 |\n\n![图](image.png)")
  })

  it("finds plain text without case sensitivity and keeps offsets", () => {
    expect(findPlainTextMatches("Swell note SWELL", "swell")).toEqual([
      { from: 0, to: 5 },
      { from: 11, to: 16 },
    ])
    expect(findPlainTextMatches("aaaa", "aa")).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ])
    expect(findPlainTextMatches("正文", "")).toEqual([])
  })

  it("finds and replaces through the editor handle", () => {
    const handle = createRef<MarkdownEditorHandle>()
    const onChange = vi.fn()
    mount(<MarkdownEditor onChange={onChange} ref={handle} value="第一处 TODO，第二处 todo" />)

    expect(handle.current!.findText("todo", "next", true)).toEqual({ current: 1, total: 2 })
    expect(handle.current!.replaceCurrent("todo", "完成")).toEqual({ current: 1, total: 1, replaced: 1 })
    expect(handle.current!.replaceAll("todo", "完成")).toBe(1)
    expect(onChange).toHaveBeenLastCalledWith("第一处 完成，第二处 完成", expect.anything())
  })

  it("formats the current selection instead of discarding it", () => {
    expect(formatToolbarText("**加粗文字**", "重点").text).toBe("**重点**")
    expect(formatToolbarText("\n> ", "第一行\n第二行").text).toBe("> 第一行\n> 第二行")
    expect(formatToolbarText("\n```\n\n```\n", "const value = 1").text)
      .toBe("\n```\nconst value = 1\n```\n")
    expect(formatToolbarText("[链接](https://)", "官网")).toEqual({
      selection: { from: 5, to: 13 },
      text: "[官网](https://)",
    })
  })

  it("places the caret inside new code blocks and selects a new link URL", () => {
    expect(formatToolbarText("[链接](https://)", "")).toEqual({
      text: "[链接](https://)", selection: { from: 5, to: 13 },
    })
    expect(formatToolbarText("\n```\n\n```\n", "")).toEqual({
      text: "\n```\n\n```\n", selection: { from: 5, to: 5 },
    })
  })

  it("reports the cursor position through the latest callback", () => {
    const handle = createRef<MarkdownEditorHandle>()
    const first = vi.fn()
    mount(<MarkdownEditor onChange={() => {}} onCursorChange={first} ref={handle} value={"第一行\n第二行"} />)

    // 换成新的内联回调后仍要生效：扩展经 ref 中转，不随回调身份重建。
    const second = vi.fn()
    act(() => {
      root!.render(<MarkdownEditor onChange={() => {}} onCursorChange={second} ref={handle} value={"第一行\n第二行"} />)
    })

    act(() => { handle.current!.insertText("补充") })

    expect(second).toHaveBeenCalledWith(1, 3)
    expect(first).not.toHaveBeenCalled()
  })

  // 插入新表格后，光标此前停在整段 Markdown 之后，用户还得再点一次单元格才能改表头，
  // 比其它模板慢一拍；现在会自动点开第一个表头格。真的挂起完整 CodeMirror 视图再触发
  // 点击会牵出 jsdom 对文本测量的已知缺口（getClientRects 不完整），所以只单测「按插入
  // 位置的行首找到对应表格 wrapper」这段容易出错的定位逻辑，点击本身沿用既有的单元格编辑路径。
  it("按插入位置的行首能在多张表格里定位到刚插入的那一张", () => {
    const root = document.createElement("div")
    root.innerHTML = `
      <div class="cm-md-table-wrap" data-table-from="0"><table><thead><tr><th>旧表格</th></tr></thead></table></div>
      <div class="cm-md-table-wrap" data-table-from="42"><table><thead><tr><th>列 1</th></tr></thead></table></div>
    `
    expect(findTableWrapperAtLine(root, 42)?.querySelector("th")?.textContent).toBe("列 1")
    expect(findTableWrapperAtLine(root, 999)).toBeNull()
  })

  // 稳定 EditorView 的组件层契约：切换笔记不再经 key 重建，
  // 因此焦点、输入法状态、滚动容器与 DOM 都必须是同一份。
  describe("稳定 EditorView", () => {
    it("切换笔记复用同一个 EditorView 与 DOM 节点", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="第一篇正文" />,
      )
      const view = editorView()
      const dom = view.dom
      const contentDOM = view.contentDOM

      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="第二篇正文" />)

      expect(editorView().dom).toBe(dom)
      expect(editorView().contentDOM).toBe(contentDOM)
      expect(editorView().state.doc.toString()).toBe("第二篇正文")
    })

    it("切换笔记不把上一篇正文写回宿主（避免旧正文闪现后被存成新内容）", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="第一篇正文" />,
      )
      onChange.mockClear()
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="第二篇正文" />)
      // 外部更新（切换笔记）标记为 external，宿主据此跳过「用户输入」的副作用。
      expect(onChange).not.toHaveBeenCalled()
      expect(editorView().state.doc.toString()).toBe("第二篇正文")
    })

    it("在多篇笔记之间快速切换，每一帧都只显示目标笔记的正文", () => {
      const onChange = vi.fn()
      const notes = [["cache:a", "A 正文"], ["cache:b", "B 正文"], ["cache:c", "C 正文"]] as const
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey={notes[0][0]} value={notes[0][1]} />,
      )
      const view = editorView()
      // 每次切换后立刻读 DOM 文本与视图正文：两者都必须已是新笔记，
      // 不能出现「上一篇正文还挂在屏幕上一帧」的中间态。
      for (let round = 0; round < 3; round += 1) {
        for (const [sessionKey, content] of notes) {
          rerender(<MarkdownEditor onChange={onChange} sessionKey={sessionKey} value={content} />)
          expect(editorView()).toBe(view)
          expect(editorView().state.doc.toString()).toBe(content)
          expect(editorView().contentDOM.textContent).toBe(content)
        }
      }
      // 允许切换补发的 external 事件，但用户输入路径不应被这些切换触发。
      expect(onChange).not.toHaveBeenCalled()
    })

    it("只读与主题变化不重建 EditorView", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly={false} value="正文" />,
      )
      const view = editorView()
      const dom = view.dom

      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly value="正文" />)
      expect(editorView().dom).toBe(dom)
      expect(editorView().state.readOnly).toBe(true)

      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly={false} value="正文" />)
      expect(editorView().dom).toBe(dom)
      expect(editorView().state.readOnly).toBe(false)
    })

    it("重复挂载/卸载十次不残留编辑器 DOM", () => {
      for (let round = 0; round < 10; round += 1) {
        mount(<MarkdownEditor onChange={() => {}} sessionKey="cache:a" value="正文" />)
        expect(container!.querySelectorAll(".cm-editor")).toHaveLength(1)
        act(() => { root!.unmount() })
        expect(container!.querySelectorAll(".cm-editor")).toHaveLength(0)
        // 重新挂载下一个实例，复用同一容器。
        root = createRoot(container!)
      }
    })

    it("切换笔记的正文同步走 layout effect，绘制前即已落到目标正文", () => {
      // jsdom 里 act + rerender 会同步冲刷所有 effect，无法观测真实的 paint 时序，
      // 本用例只能验证「正文同步经 layout effect 路径、切换本身不触发用户 onChange」。
      // 真实浏览器的无闪现保证依赖 useLayoutEffect 在绘制前同步执行——这属于 React 语义，
      // 测试环境无法直接断言 paint，但可断言 layout effect 路径产生的副作用与 external 语义。
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="第一篇正文" />,
      )
      const view = editorView()
      onChange.mockClear()
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="第二篇正文" />)

      // 正文已同步；且切换是 external 更新，绝不调用用户 onChange 保存回调。
      expect(view.state.doc.toString()).toBe("第二篇正文")
      expect(onChange).not.toHaveBeenCalled()
    })

    it("快速 A→B→C 切换不把 A 或 B 的正文写进 C，也不触发保存", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="A 正文" />,
      )
      const view = editorView()
      onChange.mockClear()

      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="B 正文" />)
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:c" value="C 正文" />)

      expect(view.state.doc.toString()).toBe("C 正文")
      expect(onChange).not.toHaveBeenCalled()
    })

    it("切换会话后立即刷新历史、光标、格式与表格编辑状态", () => {
      const onHistoryChange = vi.fn()
      const onCursorChange = vi.fn()
      const onFormatStateChange = vi.fn()
      const onEditingTargetChange = vi.fn()
      const props = { onCursorChange, onEditingTargetChange, onFormatStateChange, onHistoryChange }
      const { rerender } = mountWithRerender(
        <MarkdownEditor {...props} onChange={() => {}} sessionKey="cache:a" value="# 标题" />,
      )

      // A 产生一条可撤销历史；切换时应保存并与 B 隔离。
      act(() => { editorView().dispatch({ changes: { from: editorView().state.doc.length, insert: "新" } }) })
      const editedA = editorView().state.doc.toString()
      onHistoryChange.mockClear()
      onCursorChange.mockClear()
      onFormatStateChange.mockClear()
      onEditingTargetChange.mockClear()

      rerender(<MarkdownEditor {...props} onChange={() => {}} sessionKey="cache:b" value="普通段落" />)

      expect(onHistoryChange).toHaveBeenLastCalledWith(false, false)
      expect(onCursorChange).toHaveBeenLastCalledWith(1, 1)
      expect(onFormatStateChange.mock.calls[onFormatStateChange.mock.calls.length - 1]?.[0]).toMatchObject({ heading: 0 })
      expect(onEditingTargetChange).toHaveBeenLastCalledWith(false)

      onHistoryChange.mockClear()
      rerender(<MarkdownEditor {...props} onChange={() => {}} sessionKey="cache:a" value={editedA} />)
      expect(onHistoryChange).toHaveBeenLastCalledWith(true, false)
    })

    it("返回原笔记时选区与撤销历史按会话恢复", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value={"甲\n乙\n丙"} />,
      )
      // 在 A 里产生一次可撤销的编辑。
      act(() => { editorView().dispatch({ changes: { from: 0, insert: "新" } }) })
      const editedA = editorView().state.doc.toString()
      expect(editedA).toBe("新甲\n乙\n丙")

      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="另一篇" />)
      expect(editorView().state.doc.toString()).toBe("另一篇")
      expect(undoDepth(editorView().state)).toBe(0)

      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" value={editedA} />)
      expect(editorView().state.doc.toString()).toBe(editedA)
      // 撤销历史随会话恢复，但绝不能串到 B 上。
      expect(undoDepth(editorView().state)).toBe(1)
      act(() => { editorView().dispatch({ changes: { from: 0, insert: "" } }) })
    })
  })

  describe("同会话回写 origin 区分", () => {
    function beginComposition() {
      editorView().contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    }
    function endComposition() {
      editorView().contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
    }

    it("组合期间同会话远端合并被挂起，结束后正文不丢", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="本地正文" />,
      )
      beginComposition()

      // 同会话、正文确实变化（远端合并 / 版本恢复 / 重新加载）：origin 必须是 external 而非 echo，
      // 否则 flush 时被当作 echo 短路、只补身份与设置，远端正文会被悄悄丢掉。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" value="远端合并正文" />)
      expect(editorView().state.doc.toString()).toBe("本地正文")

      endComposition()
      expect(editorView().state.doc.toString()).toBe("远端合并正文")
      // 外部回写不发用户 onChange，宿主不会把合并结果再存一遍。
      expect(onChange).not.toHaveBeenCalled()
    })

    it("组合期间同会话 echo 回传不覆盖 IME 已提交的正文", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="拼音" />,
      )
      beginComposition()

      // IME 提交最终字符：onChange 把最终正文发出去，lastEmittedDocRef 随之更新为 "你好"。
      act(() => { editorView().dispatch({ changes: { from: 0, to: 2, insert: "你好" }, userEvent: "input.type.compose" }) })
      expect(onChange).toHaveBeenLastCalledWith("你好", expect.anything())

      // 宿主 setState 后原样回传（echo）：正文早已在状态里，组合结束后不得覆盖。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" value="你好" />)
      expect(editorView().state.doc.toString()).toBe("你好")

      endComposition()
      expect(editorView().state.doc.toString()).toBe("你好")
    })

    it("echo 凭证只消费一次且不跨会话误认相同正文", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="A 正文" />,
      )

      // A 发出一个尚未回传的 echo 凭证。
      act(() => {
        editorView().dispatch({
          changes: { from: 0, to: editorView().state.doc.length, insert: "相同正文" },
          userEvent: "input.type",
        })
      })
      expect(onChange).toHaveBeenLastCalledWith("相同正文", expect.anything())

      // 切到 B 会使 A 的凭证失效；B 随后的外部正文即使字符串相同，也不能当成 echo 丢弃。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="B 正文" />)
      beginComposition()
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="相同正文" />)
      expect(editorView().state.doc.toString()).toBe("B 正文")

      endComposition()
      expect(editorView().state.doc.toString()).toBe("相同正文")
    })
  })

  describe("异步附件不写入已切走的笔记", () => {
    it("长笔记等待图片时，短笔记的输入正常保存，返回后图片仍落在原处", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const onChange = vi.fn()
      const note = (key: string, value: string) => <MarkdownEditor onChange={onChange} ref={handle} sessionKey={key} storageKey={key} value={value} />
      const original = "第一篇笔记的前段和后段"
      const { rerender } = mountWithRerender(note("a", original))
      const position = original.indexOf("后段")
      const insertion = handle.current!.captureInsertion(position)!

      rerender(note("b", "乙"))
      onChange.mockClear()
      act(() => { editorView().dispatch({ changes: { from: 1, insert: "续写" }, userEvent: "input.type" }) })
      expect(onChange).toHaveBeenCalledWith("乙续写", expect.anything())
      rerender(note("a", original))
      act(() => { expect(insertion.insert("![图](a.png)\n")).toBe(true) })
      expect(editorView().state.doc.toString()).toContain("![图](a.png)\n后段")
    })

    it("切回时原笔记已被改写，图片不会插到旧光标对应的新文字里", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const note = (key: string, value: string) => <MarkdownEditor onChange={() => {}} ref={handle} sessionKey={key} value={value} />
      const { rerender } = mountWithRerender(note("a", "第一段文字"))
      const insertion = handle.current!.captureInsertion(2)!
      rerender(note("b", "第二篇"))
      rerender(note("a", "完全不同的新正文"))
      expect(insertion.insert("![图](a.png)\n")).toBe(false)
      expect(editorView().state.doc.toString()).toBe("完全不同的新正文")
    })

    it("书签属于切换前的笔记时拒绝插入", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={() => {}} ref={handle} sessionKey="cache:a" storageKey="note-a" value="第一篇" />,
      )
      const insertion = handle.current!.captureInsertion()!

      rerender(<MarkdownEditor onChange={() => {}} ref={handle} sessionKey="cache:b" storageKey="note-b" value="第二篇" />)

      // 返回 false 让调用方走「追加到原笔记末尾」的安全降级，而不是污染当前笔记。
      expect(insertion.insert("![图](x.png)\n")).toBe(false)
      expect(editorView().state.doc.toString()).toBe("第二篇")
    })

    it("上传期间笔记被同步合并过（revision 变化）时拒绝插入", () => {
      const handle = createRef<MarkdownEditorHandle>()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={() => {}} ref={handle} revision={'"r1"'} sessionKey="cache:a" storageKey="note-a" value="第一篇" />,
      )
      const insertion = handle.current!.captureInsertion()!

      // 同一篇笔记，但远端 revision 已经变了：偏移映射不再可信。
      rerender(<MarkdownEditor onChange={() => {}} ref={handle} revision={'"r2"'} sessionKey="cache:a" storageKey="note-a" value="第一篇" />)

      expect(insertion.insert("![图](x.png)\n")).toBe(false)
      expect(editorView().state.doc.toString()).toBe("第一篇")
    })

    it("revision 未变化时正常插入", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} revision={'"r1"'} sessionKey="cache:a" storageKey="note-a" value="第一篇" />)
      const insertion = handle.current!.captureInsertion()!
      expect(insertion.insert("![图](x.png)\n")).toBe(true)
    })

    it("书签仍属于当前笔记时正常插入", () => {
      const handle = createRef<MarkdownEditorHandle>()
      mount(<MarkdownEditor onChange={() => {}} ref={handle} sessionKey="cache:a" storageKey="note-a" value="第一篇" />)
      const insertion = handle.current!.captureInsertion()!
      expect(insertion.insert("![图](x.png)\n")).toBe(true)
      expect(editorView().state.doc.toString()).toContain("![图](x.png)")
    })
  })

  describe("Markdown 源码模式", () => {
    // 正文里同时放了标题、行内格式、图片与表格：源码模式要一次性证明「预览装饰全没了」，
    // 只测一个装饰类型会漏掉「只关掉一半」这种回归（两个 Compartment 是分开配的）。
    const richDoc = "# 标题\n\n**加粗** 与 `代码`\n\n![图](http://a.com/x.png)\n\n| 列 A | 列 B |\n| --- | --- |\n| 1 | 2 |\n"

    function decorationCount(view: EditorView) {
      return view.dom.querySelectorAll(".cm-md-heading, .cm-md-strong, .cm-md-inline-code, .cm-md-image, .cm-md-table-wrap").length
    }

    async function settleDecorations(view: EditorView) {
      // 装饰经延迟事务提交，等一拍再看，避免把「还没渲染」误判成「已关闭」。
      for (let attempt = 0; attempt < 30 && decorationCount(view) === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    it("切换源码模式不改正文、不重建 EditorView、撤销栈保持可用", async () => {
      const onChange = vi.fn()
      const handle = createRef<MarkdownEditorHandle>()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} ref={handle} sessionKey="cache:a" value={richDoc} />,
      )
      const view = editorView()
      await act(async () => { await settleDecorations(view) })
      expect(decorationCount(view)).toBeGreaterThan(0)

      // 先造一段可撤销的历史，切换后必须还在。
      act(() => { view.dispatch({ changes: { from: 0, insert: "前缀 " }, userEvent: "input.type" }) })
      const withHistory = view.state.doc.toString()
      const depthBefore = undoDepth(view.state)
      expect(depthBefore).toBeGreaterThan(0)

      rerender(<MarkdownEditor onChange={onChange} ref={handle} sessionKey="cache:a" sourceMode value={withHistory} />)
      // 同一个 EditorView 实例与同一个 DOM 节点：切换只 reconfigure，不重建。
      expect(editorView()).toBe(view)
      // 正文逐字节相同（含前面插入的前缀），一个字符都没动。
      expect(view.state.doc.toString()).toBe(withHistory)
      expect(undoDepth(view.state)).toBe(depthBefore)
      for (const selector of [".cm-md-heading", ".cm-md-strong", ".cm-md-inline-code", ".cm-md-image", ".cm-md-table-wrap"]) {
        expect(view.dom.querySelector(selector)).toBeNull()
      }
      // 源码模式仍可编辑：语法高亮（语言扩展）与文本输入能力保留。
      expect(view.state.readOnly).toBe(false)
      act(() => { view.dispatch({ changes: { from: view.state.doc.length, insert: "尾注" }, userEvent: "input.type" }) })
      expect(view.state.doc.toString()).toBe(`${withHistory}尾注`)
      // 撤销只回退这一笔用户输入，绝不把模式切换变成一次可撤销的文档改动。
      act(() => { handle.current!.undo() })
      expect(view.state.doc.toString()).toBe(withHistory)

      rerender(<MarkdownEditor onChange={onChange} ref={handle} sessionKey="cache:a" sourceMode={false} value={withHistory} />)
      expect(editorView()).toBe(view)
      expect(view.state.doc.toString()).toBe(withHistory)
      await act(async () => { await settleDecorations(view) })
      expect(decorationCount(view)).toBeGreaterThan(0)
    })

    it("源码模式下只读仍然生效，且不重建视图", () => {
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={() => {}} sessionKey="cache:a" sourceMode value="正文" />,
      )
      const view = editorView()
      expect(view.state.readOnly).toBe(false)
      rerender(<MarkdownEditor onChange={() => {}} sessionKey="cache:a" sourceMode readOnly value="正文" />)
      expect(editorView()).toBe(view)
      expect(view.state.readOnly).toBe(true)
      expect(view.contentDOM.getAttribute("contenteditable")).toBe("false")
      // 退出源码模式时序不变：先解锁再离开，避免源码/预览任一侧留下半套设置。
      rerender(<MarkdownEditor onChange={() => {}} sessionKey="cache:a" readOnly={false} value="正文" />)
      expect(editorView()).toBe(view)
      expect(view.state.readOnly).toBe(false)
    })

    it("挂载时即为源码模式：不渲染预览装饰，也不改正文", () => {
      mount(<MarkdownEditor onChange={() => {}} sessionKey="cache:a" sourceMode value={richDoc} />)
      const view = editorView()
      expect(decorationCount(view)).toBe(0)
      expect(view.state.doc.toString()).toBe(richDoc)
    })

    it("IME 组合期间切换源码模式被挂起，组合结束后落地且不丢字符", async () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value={richDoc} />,
      )
      const view = editorView()
      await act(async () => { await settleDecorations(view) })

      act(() => { view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })) })
      // 用户正在拼字，此时点了「Markdown 源码模式」。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" sourceMode value={richDoc} />)
      // 组合期间不重配置：装饰仍在，候选词不会被拆掉。
      expect(view.dom.querySelector(".cm-md-heading")).not.toBeNull()

      // IME 提交最终字符。
      act(() => { view.dispatch({ changes: { from: 0, insert: "中文" }, userEvent: "input.type.compose" }) })
      const composed = view.state.doc.toString()
      expect(composed.startsWith("中文")).toBe(true)

      act(() => { view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })) })
      await act(async () => { await settleDecorations(view) })
      // 挂起的切换在 compositionend 落地：装饰关掉，且刚提交的中文一个字符都没丢、没重复。
      expect(view.state.doc.toString()).toBe(composed)
      expect(view.dom.querySelector(".cm-md-heading")).toBeNull()
      expect(editorView()).toBe(view)
    })

    it("切到源码模式前先提交表格单元格草稿，草稿进入正文而不是被静默丢弃", async () => {
      const tableDoc = "前段。\n\n| 名称 | 状态 |\n| --- | --- |\n| 苹果 | 新鲜 |\n"
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={() => {}} sessionKey="cache:a" storageKey="note-a" value={tableDoc} />,
      )
      const view = editorView()
      await act(async () => { await settleDecorations(view) })
      const wrap = view.dom.querySelector<HTMLElement>(".cm-md-table-wrap")
      expect(wrap).not.toBeNull()

      // 进入单元格编辑并改草稿（尚未提交）。
      const cell = wrap!.querySelectorAll<HTMLTableCellElement>(".cm-md-table tr")[1].children[0]
      act(() => {
        cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }))
        cell.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
      })
      for (let attempt = 0; attempt < 30 && !wrap!.querySelector(".cm-md-table-cell-input"); attempt += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
      }
      const input = wrap!.querySelector<HTMLTextAreaElement>(".cm-md-table-cell-input")
      expect(input).not.toBeNull()
      act(() => {
        input!.setRangeText("草稿值", 0, input!.value.length, "end")
        input!.dispatchEvent(new Event("input", { bubbles: true }))
      })

      rerender(<MarkdownEditor onChange={() => {}} sessionKey="cache:a" sourceMode storageKey="note-a" value={view.state.doc.toString()} />)
      // 草稿必须已经在正文里（当作已提交的内容），而不是随 Widget 一起消失。
      expect(view.state.doc.toString()).toContain("草稿值")
      expect(view.dom.querySelector(".cm-md-table-wrap")).toBeNull()
    })
  })

  describe("composition 期间的正文保护", () => {
    function beginComposition() {
      act(() => {
        editorView().contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
      })
    }
    function endComposition() {
      act(() => {
        editorView().contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
      })
    }

    it("外部 value 回写不覆盖正在组合的中文，组合结束后旧 value 不覆盖最终正文", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="拼音" />,
      )
      const view = editorView()
      beginComposition()

      // 用户组合输入：CodeMirror 正文被 IME 改写（真实浏览器里这是 mutation 观察驱动的）。
      act(() => {
        view.dispatch({ changes: { from: 0, to: 2, insert: "你好" }, userEvent: "input.type.compose" })
      })

      // 保存回写此刻到达，正文是「慢一拍」的旧值：不得覆盖用户正在输入的中文。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" value="拼音" />)
      expect(view.state.doc.toString()).toBe("你好")

      endComposition()
      // 组合结束后最终正文仍包含完整输入，旧 value 不得覆盖。
      expect(view.state.doc.toString()).toBe("你好")
    })

    it("composition 期间 readOnly 改变，结束后 EditorState 与 contenteditable 一致", () => {
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={() => {}} sessionKey="cache:a" readOnly={false} value="正文" />,
      )
      beginComposition()
      rerender(<MarkdownEditor onChange={() => {}} sessionKey="cache:a" readOnly value="正文" />)

      // 组合未结束，只读切换被挂起，此刻仍可编辑。
      expect(editorView().state.readOnly).toBe(false)
      expect(editorView().contentDOM.getAttribute("contenteditable")).toBe("true")

      endComposition()
      // 组合结束后只读落地，EditorState 与 DOM 不再分裂。
      expect(editorView().state.readOnly).toBe(true)
      expect(editorView().contentDOM.getAttribute("contenteditable")).toBe("false")
    })

    it("composition 期间切换笔记，旧 pending 不会覆盖新笔记", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" value="第一篇正文" />,
      )
      beginComposition()
      // 组合期间挂起一次旧笔记的外部回写，再切走。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" value="外部回写旧正文" />)
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:b" value="第二篇正文" />)

      endComposition()
      // 旧 pending 不得反扑：新笔记正文保持第二篇。
      expect(editorView().state.doc.toString()).toBe("第二篇正文")
    })

    it("composition 期间多次 value/settings 更新，只应用正确的最终状态", () => {
      const onChange = vi.fn()
      const { rerender } = mountWithRerender(
        <MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly={false} value="初始正文" />,
      )
      beginComposition()
      // 多次挂起：同会话外部正文回写（value 变化且不等于上次发出的正文，故是 external 而非 echo）、
      // 只读切换来回，最终只读落定、正文落到最后一次挂起的外部正文。
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly value="回写一" />)
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly={false} value="回写二" />)
      rerender(<MarkdownEditor onChange={onChange} sessionKey="cache:a" readOnly value="回写三" />)

      endComposition()
      // 只读取最后一次挂起的值：正文落到最后一次外部回写，不丢内容。
      expect(editorView().state.readOnly).toBe(true)
      expect(editorView().state.doc.toString()).toBe("回写三")
    })
  })

  describe("在正文末尾补落点", () => {
    const table = "| 列 A | 列 B |\n| --- | --- |\n| 1 | 2 |"

    function stateOf(doc: string) {
      return EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] })
    }

    it("在表格正下方补一个空行，新写的内容才不会被并进表格", () => {
      expect(paragraphSeparatorAtEnd(stateOf(table))).toBe("\n\n")
      expect(paragraphSeparatorAtEnd(stateOf(`${table}\n`))).toBe("\n")
      expect(paragraphSeparatorAtEnd(stateOf(`${table}\n\n`))).toBe("")
    })

    it("正文以普通段落结尾时不改动文档", () => {
      expect(paragraphSeparatorAtEnd(stateOf("第一段\n\n第二段"))).toBe("")
      expect(paragraphSeparatorAtEnd(stateOf(`${table}\n\n表格后的段落`))).toBe("")
    })
  })
})
