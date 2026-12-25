// @vitest-environment jsdom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { history, undo } from "@codemirror/commands"
import { forceParsing, syntaxTree } from "@codemirror/language"
import { EditorState } from "@codemirror/state"
import { DecorationSet, EditorView } from "@codemirror/view"
import { describe, expect, it, vi } from "vitest"

import type { LivePreviewOptions } from "./live-preview"
import { buildLivePreviewDecorationsForRanges, ListBulletWidget, markdownLivePreview, markdownLivePreviewPlugin, MarkdownImageWidget, MarkdownTextWidget, mergeDecorationRanges, tableDecorationsField, TableWidget, TaskCheckboxWidget } from "./live-preview"

const doc = [
  "# 标题",
  "",
  "**加粗**正文",
  "",
  "- [ ] 待办",
  "- [x] 完成",
  "",
  "> 引用",
].join("\n")

const tableDoc = [
  "# 表格示例",
  "",
  "| 列 A | 列 B |",
  "| --- | :---: |",
  "| **重点** | `code` |",
  "| 普通 | 2 |",
].join("\n")

const linkDoc = [
  "---",
  "title: 属性",
  "tags: [a, b]",
  "---",
  "",
  "外链 [文档](https://example.com) 内链 [[产品灵感|灵感]] 与 [[原样]]",
  "",
  "嵌入 ![[封面.png]]",
  "",
  "---",
  "",
  "```js",
  'const a = "[[代码里的]]"',
  "```",
].join("\n")

function createView(selection?: { anchor: number; head?: number }, content = doc, options: LivePreviewOptions = {}) {
  return new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: content,
      extensions: [markdown({ base: markdownLanguage }), markdownLivePreview(options)],
      selection,
    }),
  })
}

// 语法解析与表格装饰的延迟提交都需要事件循环空转，短暂等待后装饰已就绪。
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

async function settleInlineDecorations(view: EditorView): Promise<DecorationSet> {
  await settle()
  const decorations = view.plugin(markdownLivePreviewPlugin)?.decorations
  view.destroy()
  expect(decorations).toBeDefined()
  return decorations!
}

async function settleTableDecorations(view: EditorView): Promise<DecorationSet> {
  const initialDecorations = view.state.field(tableDecorationsField)
  let decorations = initialDecorations
  // 表格装饰通过延迟 transaction 提交；首次渲染等非空结果，编辑后则等旧装饰被新版本替换。
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    decorations = view.state.field(tableDecorationsField)
    if (decorations !== initialDecorations && decorations.size > 0) break
  }
  view.destroy()
  return decorations
}

type DecorationSpec = { attributes?: Record<string, string>; class?: string; widget?: unknown }

function collect(decorations: DecorationSet) {
  const classes: string[] = []
  const hidden: Array<{ from: number; to: number }> = []
  const checkboxes: Array<{ checked: boolean; from: number; to: number }> = []
  const tables: Array<{ from: number; to: number }> = []
  const images: Array<{ alt: string; block: boolean; from: number; source: string; to: number }> = []
  const marks: Array<{ attributes?: Record<string, string>; class: string; from: number; to: number }> = []
  const bullets: Array<{ from: number; to: number }> = []
  const decoded: Array<{ from: number; text: string; to: number }> = []
  const cursor = decorations.iter()
  while (cursor.value) {
    const spec = (cursor.value.spec ?? {}) as DecorationSpec
    if (spec.class) classes.push(...spec.class.split(" "))
    if (spec.class && !spec.widget) marks.push({ attributes: spec.attributes, class: spec.class, from: cursor.from, to: cursor.to })
    if (!spec.class && !spec.widget && cursor.from < cursor.to) hidden.push({ from: cursor.from, to: cursor.to })
    // from 取 widget 内部指向 `[ ]` 的位置（点击切换状态用它）；to 取装饰实际覆盖的范围，
    // 包含被一起吞掉的标记后空格。
    if (spec.widget instanceof TaskCheckboxWidget) checkboxes.push({ checked: spec.widget.checked, from: spec.widget.from, to: cursor.to })
    if (spec.widget instanceof TableWidget) tables.push({ from: cursor.from, to: cursor.to })
    if (spec.widget instanceof ListBulletWidget) bullets.push({ from: cursor.from, to: cursor.to })
    if (spec.widget instanceof MarkdownTextWidget) decoded.push({ from: cursor.from, text: spec.widget.text, to: cursor.to })
    if (spec.widget instanceof MarkdownImageWidget) {
      images.push({ alt: spec.widget.alt, block: spec.widget.block, from: cursor.from, source: spec.widget.source, to: cursor.to })
    }
    cursor.next()
  }
  return { bullets, checkboxes, classes, decoded, hidden, images, marks, tables }
}

function markOf(marks: ReturnType<typeof collect>["marks"], className: string) {
  return marks.filter((mark) => mark.class.split(" ").includes(className))
}

describe("markdown live preview", () => {
  const imageDoc = [
    "正文",
    "",
    "![标准图](../attachments/standard.png)",
    "![[截图.png|300]](../attachments/legacy.png)",
    "",
    "句中还有 ![小图标](../attachments/icon.png) 后面接着写。",
    "",
    "```md",
    "![代码图片](../attachments/code.png)",
    "```",
  ].join("\n")

  it("renders images away from the cursor", async () => {
    const view = createView({ anchor: 0 }, imageDoc)
    const { images } = collect(await settleInlineDecorations(view))

    expect(images.map((image) => image.source)).toEqual([
      "../attachments/standard.png",
      "../attachments/legacy.png",
      "../attachments/icon.png",
    ])
    // 独占一行的按块排版，夹在文字里的保持行内。
    expect(images.map((image) => image.block)).toEqual([true, true, false])
    expect(images[0].alt).toBe("标准图")
    // 代码块里的图片语法属于代码内容，不参与渲染。
    const inCode = imageDoc.indexOf("![代码图片]")
    expect(images.some((image) => image.from <= inCode && image.to >= inCode)).toBe(false)
    // 源文件始终是纯文本：装饰只是替换显示，光标进入该行即还原。
    expect(imageDoc).toContain("![标准图](../attachments/standard.png)")
  })

  it("restores image source on the cursor line", async () => {
    const standard = imageDoc.indexOf("![标准图]")
    const view = createView({ anchor: standard + 3 }, imageDoc)
    const { images } = collect(await settleInlineDecorations(view))

    expect(images.map((image) => image.source)).not.toContain("../attachments/standard.png")
    // 同一段里的其他图片不受影响，仍然是渲染态。
    expect(images.map((image) => image.source)).toContain("../attachments/icon.png")
  })

  it("locked mode renders an image even when the old cursor remains inside its source", async () => {
    const content = "![截图](../attachments/screenshot.png)"
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: content,
        extensions: [markdown({ base: markdownLanguage }), markdownLivePreview({}), EditorState.readOnly.of(true)],
        selection: { anchor: 3 },
      }),
    })
    const { images } = collect(await settleInlineDecorations(view))
    expect(images.map((image) => image.source)).toEqual(["../attachments/screenshot.png"])
  })

  // 图片工具条（查看/重试/编辑引用/尺寸/更换/删除）直接改写当前引用的源码，
  // 以下用例锁定「只动目标引用、操作可撤销」的约定。jsdom 不加载真实图片，
  // 工具条不依赖图片加载成功即可出现。
  it("引用式图片及链接使用定义，修改定义后刷新且不改正文", async () => {
    const original = '正文\n\n![图][PIC]\n\n[文档][docs]\n\n[PIC]: <a b.png> "数字2026"\n[docs]: https://example.com/docs'
    const view = createView({ anchor: 0 }, original)
    try {
      await settle()
      const { images } = collect(view.plugin(markdownLivePreviewPlugin)!.decorations)
      expect(images.map((image) => image.source)).toEqual(["a b.png"])
      expect(view.dom.querySelector(".cm-md-image")?.getAttribute("title")).toBe("数字2026")
      expect(view.dom.querySelector('[data-md-href]')?.getAttribute("data-md-href")).toBe("https://example.com/docs")
      expect(view.state.doc.toString()).toBe(original)
      const from = original.indexOf("a b.png")
      view.dispatch({ changes: { from, to: from + 7, insert: "new.png" } })
      await settle()
      expect(collect(view.plugin(markdownLivePreviewPlugin)!.decorations).images[0].source).toBe("new.png")
    } finally { view.destroy() }
  })

  describe("图片工具条操作", () => {
    const imageRefDoc = "正文\n\n![图](a.png)\n\n同图第二处 ![图](a.png) 结尾"

    async function createImageView(content = imageRefDoc) {
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: content,
          extensions: [markdown({ base: markdownLanguage }), history(), markdownLivePreview({})],
          selection: { anchor: 0 },
        }),
      })
      await settle()
      return view
    }

    function toolButton(view: EditorView, label: string, hostIndex = 0) {
      const host = view.dom.querySelectorAll(".cm-md-image")[hostIndex]
      const button = Array.from(host.querySelectorAll<HTMLButtonElement>(".cm-md-image-tools button"))
        .find((candidate) => candidate.textContent === label)
      if (!button) throw new Error(`未找到工具按钮：${label}`)
      return button
    }

    it("删除只移除当前引用，同图其他引用保留，一步撤销恢复", async () => {
      const view = await createImageView()
      toolButton(view, "删除").click()
      expect(view.state.doc.toString()).toBe("正文\n\n\n\n同图第二处 ![图](a.png) 结尾")
      undo(view)
      expect(view.state.doc.toString()).toBe(imageRefDoc)
      view.destroy()
    })

    it("编辑引用把光标折叠到源码并退出图片预览态", async () => {
      const view = await createImageView()
      const imageFrom = imageRefDoc.indexOf("![图]")
      toolButton(view, "编辑引用").click()

      expect(view.state.selection.main).toMatchObject({ anchor: imageFrom, head: imageFrom })
      expect(view.dom.querySelectorAll(".cm-md-image")).toHaveLength(1)
      expect(view.hasFocus).toBe(true)
      view.destroy()
    })

    it("键盘重试进入加载态后把焦点交还编辑器", async () => {
      let attempt = 0
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: "正文\n\n![图](a.png)",
          extensions: [markdown({ base: markdownLanguage }), markdownLivePreview({
            onResolveAsset: () => ++attempt === 1 ? Promise.resolve(null) : new Promise(() => {}),
          })],
          selection: { anchor: 0 },
        }),
      })
      vi.spyOn(view, "requestMeasure").mockImplementation(() => {})
      await settle()
      const retry = toolButton(view, "重试")
      retry.focus()
      retry.click()

      expect(retry.hidden).toBe(true)
      expect(view.hasFocus).toBe(true)
      view.destroy()
    })

    it("调整尺寸写入独立宽度注释，一步撤销恢复", async () => {
      const view = await createImageView()
      const host = view.dom.querySelector(".cm-md-image")!
      const sizes = host.querySelector<HTMLSelectElement>(".cm-md-image-tools select")!
      sizes.value = "480"
      sizes.focus()
      sizes.dispatchEvent(new Event("change"))
      expect(view.state.doc.toString()).toBe('正文\n\n![图](a.png)<!-- swell-image:width=480 -->\n\n同图第二处 ![图](a.png) 结尾')
      expect(view.hasFocus).toBe(true)
      undo(view)
      expect(view.state.doc.toString()).toBe(imageRefDoc)
      view.destroy()
    })

    it.each(["480", ""])("改尺寸 %s 保留说明和转义，重绘后尺寸正确且可撤销", async (value) => {
      const original = '正文\n\n![架构\\[图\\]](a.png "原始\\\"说明")\n\n末尾'
      const view = await createImageView(original)
      try {
        const sizes = view.dom.querySelector<HTMLSelectElement>('.cm-md-image-tools select')!
        sizes.value = value; sizes.dispatchEvent(new Event("change"))
        expect(view.state.doc.toString()).toContain('![架构\\[图\\]](a.png "原始\\\"说明")')
        await settle()
        const image = view.dom.querySelector<HTMLElement>(".cm-md-image")!
        expect(image.title).toBe('原始"说明')
        expect(image.style.width).toBe(value ? `${value}px` : "")
        expect(image.textContent).not.toContain("swell-image")
        undo(view)
        expect(view.state.doc.toString()).toBe(original)
      } finally { view.destroy() }
    })

    it("数字说明不作为尺寸，视觉编辑说明仍保持宽度和同图其他引用", async () => {
      const view = await createImageView('正文\n\n![图](a.png "320")\n\n![其他](a.png)')
      try {
        const sizes = view.dom.querySelector<HTMLSelectElement>('.cm-md-image-tools select')!
        expect(sizes.value).toBe("")
        sizes.value = ""; sizes.dispatchEvent(new Event("change")); await settle()
        expect(view.dom.querySelector<HTMLElement>(".cm-md-image")!.style.width).toBe("")
        toolButton(view, "说明").click()
        view.dom.querySelector<HTMLInputElement>('[aria-label="图片替代文字"]')!.value = "新[图]"
        view.dom.querySelector<HTMLInputElement>('[aria-label="图片说明"]')!.value = '说明"文字'
        toolButton(view, "保存说明").click()
        expect(view.state.doc.toString()).toContain('![新\\[图\\]](a.png "说明\\\"文字")<!-- swell-image:width=auto -->')
        expect(view.state.doc.toString()).toContain('![其他](a.png)')
      } finally { view.destroy() }
    })

    it("原样保存说明保留引用式源码、关闭表单并归还按钮焦点", async () => {
      const original = "正文\n\n![旧图][图标]\n\n[图标]: a.png"
      const view = await createImageView(original)
      try {
        const trigger = toolButton(view, "说明")
        trigger.click()
        expect(view.dom.querySelector(".cm-md-image-form")).not.toBeNull()
        toolButton(view, "保存说明").click()
        expect(view.dom.querySelector(".cm-md-image-form")).toBeNull()
        expect(document.activeElement).toBe(trigger)
        expect(view.state.doc.toString()).toBe(original)
        expect(undo(view)).toBe(false)
      } finally { view.destroy() }
    })

    it("取消更换或按 Esc 后把焦点归还更换按钮", async () => {
      const view = await createImageView()
      const replaceButton = toolButton(view, "更换")
      replaceButton.click()
      let input = view.dom.querySelector<HTMLInputElement>(".cm-md-image-tools input")!
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }))
      expect(document.activeElement).toBe(replaceButton)

      replaceButton.click()
      input = view.dom.querySelector<HTMLInputElement>(".cm-md-image-tools input")!
      const cancel = toolButton(view, "取消")
      cancel.click()
      expect(input.isConnected).toBe(false)
      expect(document.activeElement).toBe(replaceButton)
      view.destroy()
    })

    it("加载成功后图片可点击和键盘聚焦，重试只在失败时出现", async () => {
      const view = await createImageView("正文\n\n![图](data:image/png;base64,cG5n)")
      const host = view.dom.querySelector<HTMLElement>(".cm-md-image")!
      const image = host.querySelector<HTMLImageElement>("img")!
      const viewButton = toolButton(view, "查看")
      const retryButton = toolButton(view, "重试")
      const measure = vi.spyOn(view, "requestMeasure").mockImplementation(() => {})

      expect(image).toMatchObject({ tabIndex: 0 })
      expect(image.getAttribute("role")).toBe("button")
      expect(viewButton.hidden).toBe(true)
      expect(retryButton.hidden).toBe(true)
      image.dispatchEvent(new Event("load"))
      expect(measure).toHaveBeenCalled()
      expect(viewButton.hidden).toBe(false)
      expect(retryButton.hidden).toBe(true)
      image.dispatchEvent(new Event("error"))
      expect(viewButton.hidden).toBe(true)
      expect(retryButton.hidden).toBe(false)
      view.destroy()
    })

    it("更换路径只改当前引用，非法协议被拒绝，撤销恢复", async () => {
      const view = await createImageView()
      toolButton(view, "更换").click()
      const host = view.dom.querySelector(".cm-md-image")!
      const input = host.querySelector<HTMLInputElement>(".cm-md-image-tools input")!
      input.value = "javascript:alert(1)"
      toolButton(view, "应用").click()
      expect(view.state.doc.toString()).toBe(imageRefDoc)

      input.value = "b 图.png"
      toolButton(view, "应用").click()
      // 空格与括号按 URL 规则编码，其余字符保持标准 Markdown 相对引用。
      expect(view.state.doc.toString()).toBe("正文\n\n![图](b%20图.png)\n\n同图第二处 ![图](a.png) 结尾")
      undo(view)
      expect(view.state.doc.toString()).toBe(imageRefDoc)
      view.destroy()
    })

    it("只读笔记不提供编辑入口，仅保留查看与重试", async () => {
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: imageRefDoc,
          extensions: [markdown({ base: markdownLanguage }), history(), markdownLivePreview({}), EditorState.readOnly.of(true)],
          selection: { anchor: 0 },
        }),
      })
      await settle()
      const labels = Array.from(view.dom.querySelector<HTMLElement>(".cm-md-image")!.querySelectorAll<HTMLButtonElement>(".cm-md-image-tools button"))
        .map((button) => button.textContent)
      expect(labels).toEqual(["查看", "重试"])
      view.destroy()
    })
  })


  it("styles headings, quotes and hides inline marks away from the cursor", async () => {
    const view = createView({ anchor: 0 })
    const { checkboxes, classes, hidden } = collect(await settleInlineDecorations(view))

    expect(classes).toContain("cm-md-h1")
    expect(classes).toContain("cm-md-strong")
    expect(classes).toContain("cm-md-quote")
    expect(hidden).toContainEqual({ from: doc.indexOf("**"), to: doc.indexOf("**") + 2 })
    expect(hidden).not.toContainEqual({ from: 0, to: 1 })
    // 勾选框替换范围一直延伸到 `[ ]` 后那个空格，任务文字前不再多一个源码空格。
    expect(checkboxes).toEqual([
      { checked: false, from: doc.indexOf("[ ]"), to: doc.indexOf("待办") },
      { checked: true, from: doc.indexOf("[x]"), to: doc.indexOf("完成") },
    ])
    expect(hidden).toContainEqual({ from: doc.indexOf("- [ ]"), to: doc.indexOf("[ ]") })
    expect(hidden).toContainEqual({ from: doc.indexOf("- [x]"), to: doc.indexOf("[x]") })
    // 引用标记 `>` 同样连同后面的空格一起隐藏。
    expect(hidden).toContainEqual({ from: doc.indexOf("> 引用"), to: doc.indexOf("> 引用") + 2 })
  })

  it("reveals raw syntax when the cursor lands inside the construct", async () => {
    const boldLine = doc.indexOf("**加粗**")
    const view = createView({ anchor: boldLine + 3 })
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).not.toContainEqual({ from: boldLine, to: boldLine + 2 })
  })

  it("keeps inline marks hidden when the cursor stays elsewhere on the same line", async () => {
    // 标记级还原：光标落在加粗节点之后的「正文」里，没有碰到构造范围，
    // ** 不再像整行还原那样重新出现，行宽保持不动。
    const boldLine = doc.indexOf("**加粗**")
    const view = createView({ anchor: doc.indexOf("正文") + 1 })
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).toContainEqual({ from: boldLine, to: boldLine + 2 })
    expect(hidden).toContainEqual({ from: boldLine + 4, to: boldLine + 6 })
  })

  it("reveals inline marks when the cursor touches the construct boundary", async () => {
    // 光标贴着加粗节点右边界（继续输入的位置）算相交，标记保持可见。
    const boldLine = doc.indexOf("**加粗**")
    const view = createView({ anchor: boldLine + "**加粗**".length })
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).not.toContainEqual({ from: boldLine, to: boldLine + 2 })
    expect(hidden).not.toContainEqual({ from: boldLine + 4, to: boldLine + 6 })
  })

  it("keeps the heading mark hidden while the cursor edits the title text", async () => {
    // 光标在标题文字中间：# 保持隐藏，标题不再因整行还原横向跳动。
    const view = createView({ anchor: doc.indexOf("标题") + 1 })
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).toContainEqual({ from: 0, to: 2 })
  })

  it("reveals the heading mark when the cursor reaches the line start", async () => {
    // 移到行首标记处才还原，方便调整标题级别。
    const view = createView({ anchor: 0 })
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).not.toContainEqual({ from: 0, to: 2 })
  })

  it("keeps marks hidden across a non-empty drag selection instead of revealing raw syntax", async () => {
    // 拖选跨行时如果逐行展开源码，标记显隐会实时改变行高，选区落点和贴着选区的操作条都会跟着跳，
    // 鼠标选区还会出现对不上可见文字的残影。非空选区因此不应触发任何一行还原为原始 Markdown。
    const headingMark = { from: 0, to: 2 }
    const boldLine = doc.indexOf("**加粗**")
    const view = createView({ anchor: 0, head: boldLine + 3 })
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).toContainEqual(headingMark)
    expect(hidden).toContainEqual({ from: boldLine, to: boldLine + 2 })
  })

  const listDoc = [
    "- 要点一",
    "  - 嵌套项",
    "",
    "1. 第一",
    "2. 第二",
    "",
    "- [ ] 待办",
  ].join("\n")

  it("hides bullet markers away from the cursor and renders a bullet widget", async () => {
    // 光标放在两组列表之间的空行上，两级列表的标记都不在光标所在行。
    const blankLine = listDoc.indexOf("\n\n") + 1
    const view = createView({ anchor: blankLine }, listDoc)
    const { bullets } = collect(await settleInlineDecorations(view))

    // 顶层项和嵌套项各出一个圆点，标记连同后面的空格一起被换掉（widget 装饰本身就是替换，不落进 hidden）。
    expect(bullets).toEqual([
      { from: listDoc.indexOf("- 要点一"), to: listDoc.indexOf("要点一") },
      { from: listDoc.indexOf("- 嵌套项"), to: listDoc.indexOf("嵌套项") },
    ])
  })

  it("only reveals the list item whose own marker has the cursor, not its nested children", async () => {
    // 光标停在父项标记正前方（准备改标记）：父项标记还原成源码，不出现在圆点列表里；
    // 嵌套子项「嵌套项」不受影响，仍然渲染成圆点。
    const view = createView({ anchor: 0 }, listDoc)
    const { bullets } = collect(await settleInlineDecorations(view))

    expect(bullets).toEqual([{ from: listDoc.indexOf("- 嵌套项"), to: listDoc.indexOf("嵌套项") }])
  })

  it("keeps the bullet while the cursor edits the item text", async () => {
    // 回车续写列表时新行的光标正好落在标记后面：此前按「光标所在行还原源码」，
    // 每新增一行左侧圆点都会变回 `- `，像列表格式失效。现在只有光标进入标记内部才还原。
    const textStart = listDoc.indexOf("要点一")
    const view = createView({ anchor: textStart }, listDoc)
    const { bullets } = collect(await settleInlineDecorations(view))

    expect(bullets).toContainEqual({ from: listDoc.indexOf("- 要点一"), to: textStart })
  })

  it("keeps the bullet on the empty item continued by Enter", async () => {
    // insertNewlineContinueMarkup 续写出的空列表项：光标停在行尾（标记后一个字符），
    // 此时再回车应退出列表，行内必须仍显示圆点而不是 `- ` 源码。
    const continued = "- 要点一\n- "
    const view = createView({ anchor: continued.length }, continued)
    const { bullets, hidden } = collect(await settleInlineDecorations(view))

    expect(bullets).toContainEqual({ from: continued.indexOf("- "), to: continued.indexOf("要点一") })
    expect(bullets).toContainEqual({ from: continued.lastIndexOf("- "), to: continued.length })
    expect(hidden).toHaveLength(0)
  })

  it("keeps the checkbox while the cursor edits the task text", async () => {
    const textStart = listDoc.indexOf("待办")
    const view = createView({ anchor: textStart }, listDoc)
    const { checkboxes, hidden } = collect(await settleInlineDecorations(view))

    expect(checkboxes).toEqual([{ checked: false, from: listDoc.indexOf("[ ]"), to: textStart }])
    expect(hidden).toContainEqual({ from: listDoc.indexOf("- [ ]"), to: listDoc.indexOf("[ ]") })
  })

  it("renders the checkbox for an empty task with the cursor at its content position", async () => {
    const emptyTask = "- [ ] "
    const view = createView({ anchor: emptyTask.length }, emptyTask)
    const { checkboxes } = collect(await settleInlineDecorations(view))

    expect(checkboxes).toEqual([{ checked: false, from: emptyTask.indexOf("[ ]"), to: emptyTask.length }])
  })

  it("reveals the task marker source when the cursor enters the marker itself", async () => {
    // 光标落在 `- ` 与 `[ ]` 之间：用户要改的是标记本身，还原源码。
    const view = createView({ anchor: listDoc.indexOf("[ ]") }, listDoc)
    const { checkboxes } = collect(await settleInlineDecorations(view))

    expect(checkboxes).toHaveLength(0)
  })

  it("keeps the ordered list number visible but styles it", async () => {
    const view = createView({ anchor: 0 }, listDoc)
    const { hidden, marks } = collect(await settleInlineDecorations(view))

    const ordinals = markOf(marks, "cm-md-list-ordinal")
    expect(ordinals.map((mark) => listDoc.slice(mark.from, mark.to))).toEqual(["1.", "2."])
    // 数字本身是内容，不能像 bullet 一样被隐藏掉。
    expect(hidden).not.toContainEqual({ from: listDoc.indexOf("1."), to: listDoc.indexOf("1.") + 2 })
  })

  it("does not add a bullet on task list items (checkbox already covers it)", async () => {
    const view = createView({ anchor: 0 }, listDoc)
    const { bullets, checkboxes } = collect(await settleInlineDecorations(view))

    expect(checkboxes).toEqual([{ checked: false, from: listDoc.indexOf("[ ]"), to: listDoc.indexOf("待办") }])
    expect(bullets.some((bullet) => bullet.from === listDoc.indexOf("- [ ]"))).toBe(false)
  })

  it("renders tables as block widgets away from the cursor", async () => {
    const view = createView({ anchor: 0 }, tableDoc)
    const { tables } = collect(await settleTableDecorations(view))

    expect(tables).toHaveLength(1)
    expect(tables[0].from).toBe(tableDoc.indexOf("| 列 A"))
    expect(tables[0].to).toBe(tableDoc.indexOf("| 普通 | 2 |") + "| 普通 | 2 |".length)
  })

  it("keeps a paragraph appended after the table out of the widget range", async () => {
    const view = createView({ anchor: 0 }, tableDoc)
    // 首次装饰同样延迟提交，等它落地后再模拟“在表格后面补空行”。
    for (let attempt = 0; attempt < 40 && view.state.field(tableDecorationsField).size === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const tableEnd = view.state.doc.length
    view.dispatch({ changes: { from: tableEnd, insert: "\n\n" } })

    let tables: Array<{ from: number; to: number }> = []
    // 装饰只纳入第一条结构空行，文末输入行必须留在网格之外。
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      tables = collect(view.state.field(tableDecorationsField)).tables
      if (tables.length === 1 && tables[0].to === tableEnd + 1) break
    }
    view.destroy()

    expect(tables).toEqual([{ from: tableDoc.indexOf("| 列 A"), to: tableEnd + 1 }])
  })

  it.each(["\n", "\n\n", "\n\n正文", "\n\n\n正文"])("结构分隔不成为多余可见行，且不进入表格编辑源码：%j", async (suffix) => {
    const view = createView({ anchor: 0 }, tableDoc + suffix)
    const decorations = await settleTableDecorations(view)
    const cursor = decorations.iter()
    const widget = cursor.value!.spec.widget as TableWidget
    expect(cursor.to).toBe(tableDoc.length + (suffix === "\n" ? 0 : 1))
    expect(widget.to).toBe(tableDoc.length)
    expect(widget.source).toBe(tableDoc.slice(tableDoc.indexOf("| 列 A")))
    expect(view.state.doc.toString()).toBe(tableDoc + suffix)
    view.destroy()
  })

  it("keeps the rendered table when the cursor enters its source range", async () => {
    const view = createView({ anchor: tableDoc.indexOf("| 普通") + 2 }, tableDoc)
    const { tables } = collect(await settleTableDecorations(view))

    expect(tables).toHaveLength(1)
  })

  it("renders table widget dom with alignment and inline syntax", async () => {
    const view = createView({ anchor: 0 }, tableDoc)
    const decorations = await settleTableDecorations(view)

    let widget: TableWidget | undefined
    const cursor = decorations.iter()
    while (cursor.value) {
      if (cursor.value.spec.widget instanceof TableWidget) widget = cursor.value.spec.widget
      cursor.next()
    }
    expect(widget).toBeDefined()

    const dom = widget!.toDOM()
    const headerCells = Array.from(dom.querySelectorAll("th"))
    expect(headerCells).toHaveLength(2)
    expect(headerCells[1].style.textAlign).toBe("center")
    // 单元格内行内语法以真实元素渲染，而非原始 Markdown 文本。
    const firstBodyCell = dom.querySelector("tbody tr td")!
    expect(firstBodyCell.querySelector("strong")?.textContent).toBe("重点")
    expect(dom.querySelectorAll("tbody tr")).toHaveLength(2)
  })
})

describe("markdown live preview table cells", () => {
  const cellDoc = [
    "正文",
    "",
    "| 字段 | 说明 |",
    "| --- | --- |",
    "| snake_case_name | 管道 a \\| b |",
    "| _强调_ | **重点** |",
  ].join("\n")

  async function tableDom(content: string, selection = { anchor: 0 }) {
    const view = createView(selection, content)
    const decorations = await settleTableDecorations(view)
    let widget: TableWidget | undefined
    const cursor = decorations.iter()
    while (cursor.value) {
      if (cursor.value.spec.widget instanceof TableWidget) widget = cursor.value.spec.widget
      cursor.next()
    }
    expect(widget).toBeDefined()
    return widget!.toDOM()
  }

  it("keeps identifiers with underscores intact", async () => {
    const cells = [...(await tableDom(cellDoc)).querySelectorAll("tbody td")]

    // 词内下划线不是强调，snake_case_name 必须原样保留。
    expect(cells[0].textContent).toBe("snake_case_name")
    expect(cells[0].querySelector("em")).toBeNull()
    // 词边界上的下划线仍然是强调。
    expect(cells[2].querySelector("em")?.textContent).toBe("强调")
    expect(cells[3].querySelector("strong")?.textContent).toBe("重点")
  })

  it("unescapes pipes inside cells", async () => {
    const cells = [...(await tableDom(cellDoc)).querySelectorAll("tbody td")]

    expect(cells[1].textContent).toBe("管道 a | b")
  })

  it("re-renders after an equal-length edit inside the table", async () => {
    const source = ["正文", "", "| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    // 同步合并与撤销都可能带来等长改写，位置和长度都不变，必须靠原文判断是否重绘。
    const from = source.indexOf("| 1 | 2 |")
    view.dispatch({ changes: { from, to: from + "| 1 | 2 |".length, insert: "| 8 | 9 |" } })
    const decorations = await settleTableDecorations(view)

    let widget: TableWidget | undefined
    const cursor = decorations.iter()
    while (cursor.value) {
      if (cursor.value.spec.widget instanceof TableWidget) widget = cursor.value.spec.widget
      cursor.next()
    }
    expect(widget?.toDOM().querySelector("tbody tr")?.textContent).toBe("89")
  })

  it("edits a cell in place without removing the rendered table", async () => {
    const source = ["正文", "", "| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const wrapper = view.contentDOM.querySelector(".cm-md-table-wrap")
    expect(wrapper).not.toBeNull()
    const firstCell = wrapper!.querySelector("tbody td") as HTMLTableCellElement
    firstCell.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    const input = firstCell.querySelector("textarea") as HTMLTextAreaElement
    expect(input).not.toBeNull()
    input.value = "9"
    input.dispatchEvent(new FocusEvent("blur"))
    await settle()

    expect(view.state.doc.toString()).toContain("| 9 | 2 |")
    expect(view.contentDOM.querySelector(".cm-md-table-wrap")).not.toBeNull()
    view.destroy()
  })

  it("keeps the toolbar collapsed when a coarse pointer selects a cell", async () => {
    // 触屏点按单元格不再带开工具条：展开会推移下方单元格，同一次点按的落点会错。
    // 精确指针（鼠标/触控板）维持原行为——选中期间保持展开。
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const originalMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes("coarse"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
    try {
      const coarseView = createView({ anchor: 0 }, source)
      await settle()
      const coarseWrapper = coarseView.contentDOM.querySelector(".cm-md-table-wrap") as HTMLElement
      ;(coarseWrapper.querySelector("tbody td") as HTMLTableCellElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }))
      expect(coarseWrapper.dataset.tableActive).toBeUndefined()
      expect(coarseWrapper.dataset.selectedRow).toBe("0")
      coarseView.destroy()
    } finally {
      window.matchMedia = originalMatchMedia
    }

    const fineView = createView({ anchor: 0 }, source)
    await settle()
    const fineWrapper = fineView.contentDOM.querySelector(".cm-md-table-wrap") as HTMLElement
    ;(fineWrapper.querySelector("tbody td") as HTMLTableCellElement)
      .dispatchEvent(new MouseEvent("click", { bubbles: true }))
    expect(fineWrapper.dataset.tableActive).toBe("true")
    fineView.destroy()
  })

  it("keeps the rendered cell height when long content enters edit mode", async () => {
    const source = ["| 较长的表头内容 |", "| --- |", "| 较长的正文单元格内容 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const cell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    const display = cell.querySelector(".cm-md-table-cell-display") as HTMLDivElement
    vi.spyOn(display, "getBoundingClientRect").mockReturnValue({ height: 64 } as DOMRect)
    const scrollHeight = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockReturnValue(120)
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, "focus")
    cell.click()

    const editor = cell.querySelector("textarea") as HTMLTextAreaElement
    const stack = cell.querySelector(".cm-md-table-cell-stack") as HTMLDivElement
    expect(editor).not.toBeNull()
    expect(cell.classList.contains("cm-md-table-cell-editing")).toBe(true)
    expect(cell.contains(display)).toBe(true)
    // 原始 Markdown 标记可能让编辑文本比渲染内容更高，聚焦时仍锁定原高度，避免整行抖动。
    expect(editor.style.height).toBe("64px")
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })

    editor.dispatchEvent(new Event("input", { bubbles: true }))
    expect(editor.style.height).toBe("120px")
    expect(stack.style.minHeight).toBe("120px")
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    expect(cell.querySelector("textarea")).toBeNull()
    expect(cell.classList.contains("cm-md-table-cell-editing")).toBe(false)
    expect(cell.contains(display)).toBe(true)
    expect(stack.style.minHeight).toBe("")
    focus.mockRestore()
    scrollHeight.mockRestore()
    view.destroy()
  })

  it("keeps column widths stable after long text commits and supports keyboard resizing", async () => {
    window.localStorage.removeItem("swell-note:editor-table-width")
    const source = ["| A | B |", "| --- | --- |", "| 短文本 | 正常 |"].join("\n")
    const view = createView({ anchor: 0 }, source, { tableStorageKey: "width-stability-note" })
    await settle()

    const initialColumns = [...view.contentDOM.querySelectorAll<HTMLTableColElement>(".cm-md-table col")]
      .map((column) => column.dataset.configuredWidth)
    const cell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    cell.click()
    const input = cell.querySelector("textarea") as HTMLTextAreaElement
    input.value = "这是提交后也不应该重新分配列宽的很长文本内容"
    input.dispatchEvent(new Event("blur"))
    await settle()

    const wrapper = view.contentDOM.querySelector(".cm-md-table-wrap") as HTMLDivElement
    const committedColumns = [...wrapper.querySelectorAll<HTMLTableColElement>("col")]
      .map((column) => column.dataset.configuredWidth)
    expect(committedColumns).toEqual(initialColumns)

    const handles = wrapper.querySelectorAll<HTMLButtonElement>('.cm-md-table-resize-handle[role="separator"]')
    expect(handles).toHaveLength(1)
    handles[0].dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }))
    expect(wrapper.dataset.widthMode).toBe("manual")
    expect(wrapper.querySelector(".cm-md-table-width-toggle")?.textContent).toBe("宽度：自定义")
    expect([...wrapper.querySelectorAll<HTMLTableColElement>("col")].map((column) => column.style.width))
      .toEqual(["56.25%", "43.75%"])
    // 自定义列宽只锁定比例，整表下限按列数计算，不能沿用历史像素总宽撑破窄窗口。
    expect(wrapper.querySelector<HTMLTableElement>("table")?.style.minWidth).toBe("144px")
    view.destroy()
  })

  it("commits the previous cell before editing another cell", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const firstCell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    firstCell.click()
    const firstInput = firstCell.querySelector("textarea") as HTMLTextAreaElement
    firstInput.value = "已写回"

    const secondCell = view.contentDOM.querySelector("tbody td:nth-child(2)") as HTMLTableCellElement
    secondCell.click()
    await settle()

    expect(view.state.doc.toString()).toContain("| 已写回 | 2 |")
    expect(view.contentDOM.querySelectorAll(".cm-md-table-cell-input")).toHaveLength(1)
    expect(view.contentDOM.querySelector("tbody td:nth-child(2) textarea")).not.toBeNull()
    view.destroy()
  })

  it("adds rows and columns from the table toolbar", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const buttons = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
    expect([...view.contentDOM.querySelectorAll(".cm-md-table-menu > summary")].map((summary) => summary.textContent))
      .toEqual(["行列", "整理", "水平", "垂直"])
    expect(view.contentDOM.querySelector(".cm-md-table-selection-status")?.textContent).toBe("未选择单元格")
    expect(buttons.map((button) => button.textContent)).toEqual([
      "宽度：适应",
      "上方插入行",
      "下方插入行",
      "左侧插入列",
      "右侧插入列",
      "添加行",
      "添加列",
      "删除行",
      "删除列",
      "当前行上移",
      "当前行下移",
      "复制当前行",
      "当前列左移",
      "当前列右移",
      "复制当前列",
      "按当前列升序",
      "按当前列降序",
      "左对齐",
      "居中",
      "右对齐",
      "顶对齐",
      "垂直居中",
      "底对齐",
    ])
    // 「添加行」现在排在四个指定位置插入按钮之后。
    buttons[5].click()
    await settle()
    expect(view.state.doc.toString()).toContain("|  |  |")

    const addColumn = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "添加列")!
    addColumn.click()
    await settle()
    expect(view.state.doc.toString()).toContain("| A | B | 新列 |")
    view.destroy()
  })

  it("deletes the selected row and column while keeping a valid table", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |", "| 3 | 4 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const deleteRow = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "删除行")!
    const deleteColumn = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "删除列")!
    expect(deleteRow.disabled).toBe(true)
    expect(deleteColumn.disabled).toBe(true)

    const secondRowFirstCell = view.contentDOM.querySelector("tbody tr:nth-child(2) td") as HTMLTableCellElement
    secondRowFirstCell.click()
    expect(view.contentDOM.querySelector(".cm-md-table-selection-status")?.textContent).toBe("第 2 行 · 第 1 列")
    expect(deleteRow.disabled).toBe(false)
    expect(deleteColumn.disabled).toBe(false)
    deleteRow.click()
    await settle()
    expect(view.state.doc.toString()).toContain("| 1 | 2 |")
    expect(view.state.doc.toString()).not.toContain("| 3 | 4 |")

    const secondHeader = view.contentDOM.querySelector("thead th:nth-child(2)") as HTMLTableCellElement
    secondHeader.click()
    const refreshedDeleteColumn = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "删除列")!
    refreshedDeleteColumn.click()
    await settle()
    expect(view.state.doc.toString()).toBe(["| A |", "| --- |", "| 1 |"].join("\n"))

    const onlyHeader = view.contentDOM.querySelector("thead th") as HTMLTableCellElement
    onlyHeader.click()
    const protectedDeleteColumn = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "删除列")!
    expect(protectedDeleteColumn.disabled).toBe(true)
    view.destroy()
  })

  it("changes the selected column alignment", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const secondCell = view.contentDOM.querySelector("tbody td:nth-child(2)") as HTMLTableCellElement
    secondCell.click()
    const center = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "居中")!
    expect(center.disabled).toBe(false)
    center.click()
    await settle()

    expect(view.state.doc.toString()).toContain("| --- | :---: |")
    expect((view.contentDOM.querySelector("tbody td:nth-child(2)") as HTMLTableCellElement).style.textAlign).toBe("center")
    view.destroy()
  })

  it("renders strikethrough links bare URLs and standard Markdown images inside cells", async () => {
    const content = [
      "| 类型 | 内容 |",
      "| --- | --- |",
      "| 删除线 | ~~旧内容~~ |",
      "| 链接 | [官网](https://example.com) |",
      "| 裸链接 | https://example.com/docs |",
      "| 图片 | ![示意图](https://example.com/a.png) |",
    ].join("\n")
    const dom = await tableDom(content)

    expect(dom.querySelector("del")?.textContent).toBe("旧内容")
    // 链接显示文本原样呈现（含协议头），点击行为不变。
    expect([...dom.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["官网", "https://example.com/docs"])
    const image = dom.querySelector("img") as HTMLImageElement
    expect(image.alt).toBe("示意图")
    expect(image.src).toBe("https://example.com/a.png")
  })

  it("adds rows and columns while preserving the active cell edit", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    // Chromium 对块级 replace widget 的 DOM 位置可能映射到范围末端；表格写回应使用解析阶段的确定位置。
    vi.spyOn(view, "posAtDOM").mockReturnValue(source.length)

    const firstCell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    firstCell.click()
    const input = firstCell.querySelector("textarea") as HTMLTextAreaElement
    input.value = "未提交"

    const addRow = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "添加行")!
    addRow.click()
    await settle()
    expect(view.state.doc.toString()).toContain("| 未提交 | 2 |")
    expect(view.state.doc.toString()).toContain("|  |  |")

    const editedCell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    editedCell.click()
    const editedInput = editedCell.querySelector("textarea") as HTMLTextAreaElement
    editedInput.value = "继续编辑"

    const addColumn = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "添加列")!
    addColumn.click()
    await settle()
    expect(view.state.doc.toString()).toContain("| A | B | 新列 |")
    expect(view.state.doc.toString()).toContain("| 继续编辑 | 2 |  |")
    view.destroy()
  })

  it("adds a row when the Markdown table has leading indentation", async () => {
    const source = ["  | A | B |", "  | --- | --- |", "  | 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const addRow = [...view.contentDOM.querySelectorAll<HTMLButtonElement>(".cm-md-table-toolbar button")]
      .find((button) => button.textContent === "添加行")!
    addRow.click()
    await settle()

    expect(view.state.doc.toString()).toContain("| 1 | 2 |\n|  |  |")
    view.destroy()
  })

  it("switches between content and full width without resizing during cell editing", async () => {
    localStorage.removeItem("swell-note:editor-table-width")
    const source = ["| 短标题 | 更长的说明列 |", "| --- | --- |", "| 1 | 内容 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const wrapper = view.contentDOM.querySelector(".cm-md-table-wrap") as HTMLElement
    const table = wrapper.querySelector("table") as HTMLTableElement
    const initialWidth = table.style.width
    const initialColumns = [...table.querySelectorAll("col")].map((column) => column.getAttribute("style"))
    expect(wrapper.dataset.widthMode).toBe("content")
    expect(initialWidth).toMatch(/px$/)

    const cell = wrapper.querySelector("tbody td") as HTMLTableCellElement
    cell.click()
    const input = cell.querySelector("textarea") as HTMLTextAreaElement
    input.value = "输入一段明显更长但不应撑开列宽的内容"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    expect(table.style.width).toBe(initialWidth)
    expect([...table.querySelectorAll("col")].map((column) => column.getAttribute("style"))).toEqual(initialColumns)
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }))

    const widthButton = wrapper.querySelector(".cm-md-table-width-toggle") as HTMLButtonElement
    widthButton.click()
    expect(wrapper.dataset.widthMode).toBe("full")
    expect(table.style.width).toBe("100%")
    expect(widthButton.textContent).toBe("宽度：铺满")
    expect(localStorage.getItem("swell-note:editor-table-width")).toBe("full")

    widthButton.click()
    expect(wrapper.dataset.widthMode).toBe("equal")
    expect(table.style.width).toBe("100%")
    expect(widthButton.textContent).toBe("宽度：均分")
    expect([...table.querySelectorAll<HTMLTableColElement>("col")].map((column) => column.style.width))
      .toEqual(["50%", "50%"])
    localStorage.removeItem("swell-note:editor-table-width")
    view.destroy()
  })

  it("switches vertical alignment as a display preference without rewriting Markdown", async () => {
    localStorage.removeItem("swell-note:editor-table-vertical-align")
    const source = ["| A | B |", "| --- | --- |", "| 短 | 较长内容 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const wrapper = view.contentDOM.querySelector(".cm-md-table-wrap") as HTMLElement
    const middle = wrapper.querySelector<HTMLButtonElement>('[data-table-vertical="middle"]')!
    const bottom = wrapper.querySelector<HTMLButtonElement>('[data-table-vertical="bottom"]')!
    expect(wrapper.dataset.verticalAlign).toBe("top")

    middle.click()
    expect(wrapper.dataset.verticalAlign).toBe("middle")
    expect(middle.getAttribute("aria-pressed")).toBe("true")
    expect(localStorage.getItem("swell-note:editor-table-vertical-align")).toBe("middle")
    expect(view.state.doc.toString()).toBe(source)

    bottom.click()
    expect(wrapper.dataset.verticalAlign).toBe("bottom")
    expect(bottom.getAttribute("aria-pressed")).toBe("true")
    expect(view.state.doc.toString()).toBe(source)
    localStorage.removeItem("swell-note:editor-table-vertical-align")
    view.destroy()
  })

  it("uses Tab to move cells and appends a row after the last cell", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const lastCell = view.contentDOM.querySelector("tbody td:last-child") as HTMLTableCellElement
    lastCell.click()
    const input = lastCell.querySelector("textarea") as HTMLTextAreaElement
    input.value = "完成"
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }))
    await settle()

    expect(view.state.doc.toString()).toContain("| 1 | 完成 |")
    expect(view.state.doc.toString()).toContain("|  |  |")
    expect(view.contentDOM.querySelector("tbody tr:last-child td textarea")).not.toBeNull()
    view.destroy()
  })

  it("uses Shift+Enter for a portable line break inside a cell", async () => {
    const source = ["| 内容 |", "| --- |", "| 第一行 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const cell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    cell.click()
    const input = cell.querySelector("textarea") as HTMLTextAreaElement
    input.setSelectionRange(input.value.length, input.value.length)
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", shiftKey: true }))
    input.setRangeText("第二行", input.selectionStart, input.selectionEnd, "end")
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.dispatchEvent(new FocusEvent("blur"))
    await settle()

    expect(view.state.doc.toString()).toContain("| 第一行<br>第二行 |")
    expect(view.contentDOM.querySelector("tbody td br")).not.toBeNull()
    view.destroy()
  })

  it("restores formatted cell content when editing is cancelled", async () => {
    const source = ["| A | B |", "| --- | --- |", "| **重点** | 2 |"].join("\n")
    const view = createView({ anchor: 0 }, source)
    await settle()

    const firstCell = view.contentDOM.querySelector("tbody td") as HTMLTableCellElement
    firstCell.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    const input = firstCell.querySelector("textarea") as HTMLTextAreaElement
    input.value = "不保存"
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }))

    expect(view.state.doc.toString()).toBe(source)
    expect(firstCell.querySelector("textarea")).toBeNull()
    expect(firstCell.querySelector("strong")?.textContent).toBe("重点")
    view.destroy()
  })
})

describe("markdown live preview links", () => {
  it("recognizes bare GFM urls while excluding code and existing Markdown links", async () => {
    const content = [
      "产品文档",
      "https://tapd.example.com/story/123",
      "带标点 https://example.com/docs。",
      "[正式链接](https://example.com/markdown)",
      "`https://example.com/code`",
    ].join("\n")
    const view = createView({ anchor: 0 }, content)
    const { marks } = collect(await settleInlineDecorations(view))
    const urls = markOf(marks, "cm-md-link-actionable")
      .map((mark) => mark.attributes?.["data-md-href"])

    expect(urls).toEqual([
      "https://tapd.example.com/story/123",
      "https://example.com/docs",
      "https://example.com/markdown",
    ])
  })

  it("keeps line breaks outside plugin replacements for multiline link metadata", () => {
    const content = '前文\n\n[店铺](https://example.com\n  "标题")续写\n\n末段'
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: content, extensions: [markdown({ base: markdownLanguage })], selection: { anchor: content.length } }) })
    try {
      const decorations = buildLivePreviewDecorationsForRanges(view, [{ from: 0, to: content.length }])
      const { hidden } = collect(decorations)
      expect(hidden.length).toBeGreaterThan(1)
      for (const range of hidden) expect(content.slice(range.from, range.to)).not.toContain("\n")
      expect(view.state.doc.toString()).toBe(content)
    } finally { view.destroy() }
  })

  it("hides markdown link urls and keeps the label", async () => {
    const view = createView({ anchor: 0 }, linkDoc)
    const { hidden, marks } = collect(await settleInlineDecorations(view))

    const start = linkDoc.indexOf("[文档]")
    const link = markOf(marks, "cm-md-link")
    const actionable = markOf(marks, "cm-md-link-actionable")
    expect(link).toHaveLength(1)
    expect(actionable[0].attributes?.["data-md-href"]).toBe("https://example.com")
    // 只留下链接文本：方括号与 (url) 两段都被隐藏。
    expect(hidden).toContainEqual({ from: start, to: start + 1 })
    expect(hidden).toContainEqual({ from: start + "[文档".length, to: linkDoc.indexOf(")", start) + 1 })
  })

  it("只在精确选中链接地址时显示 URL，切回文字选区后继续隐藏", async () => {
    const content = "[文档](https://example.com)"
    const view = createView({ anchor: 1, head: 3 }, content)
    try {
      await settle()
      expect(view.contentDOM.textContent).toBe("文档")
      view.dispatch({ selection: { anchor: content.indexOf("https"), head: content.length - 1 } })
      expect(view.contentDOM.textContent).toBe(content)
      view.dispatch({ selection: { anchor: 1, head: 3 } })
      expect(view.contentDOM.textContent).toBe("文档")
    } finally {
      view.destroy()
    }
  })

  it("renders wiki links with and without aliases", async () => {
    const view = createView({ anchor: 0 }, linkDoc)
    const { hidden, marks } = collect(await settleInlineDecorations(view))

    const aliased = linkDoc.indexOf("[[产品灵感|灵感]]")
    const plain = linkDoc.indexOf("[[原样]]")
    const wiki = markOf(marks, "cm-md-wiki-link")
    const actionable = markOf(marks, "cm-md-link-actionable")
    expect(wiki).toHaveLength(2)
    expect(actionable.filter((mark) => mark.attributes?.["data-wiki-target"])
      .map((mark) => mark.attributes?.["data-wiki-target"])).toEqual(["产品灵感", "原样"])
    // 带别名时目标与竖线一起隐藏，只显示别名。
    expect(hidden).toContainEqual({ from: aliased, to: aliased + "[[产品灵感|".length })
    expect(hidden).toContainEqual({ from: plain, to: plain + 2 })
    expect(hidden).toContainEqual({ from: plain + "[[原样".length, to: plain + "[[原样]]".length })
  })

  it("renders image embeds and keeps fenced code untouched", async () => {
    const view = createView({ anchor: 0 }, linkDoc)
    const { images, marks } = collect(await settleInlineDecorations(view))

    // ![[封面.png]] 指向图片，按图片渲染；别名部分只是显示尺寸，不参与路径解析。
    expect(images.map((image) => image.source)).toEqual(["封面.png"])
    // 代码块里的 [[...]] 属于代码语义，完全不参与装饰。
    const inCode = linkDoc.indexOf("[[代码里的]]")
    expect(marks.some((mark) => mark.from <= inCode && mark.to >= inCode + 2 && mark.class.includes("wiki"))).toBe(false)
  })

  it("keeps note embeds as plain marks", async () => {
    // 笔记嵌入在编辑器里没有等价的渲染形态，仍然只上色、不隐藏标记。
    const content = "正文\n\n嵌入 ![[某篇笔记]] 收尾。"
    const view = createView({ anchor: 0 }, content)
    const { hidden, images, marks } = collect(await settleInlineDecorations(view))

    const embed = content.indexOf("![[某篇笔记]]")
    expect(images).toHaveLength(0)
    expect(markOf(marks, "cm-md-wiki-embed")).toHaveLength(1)
    expect(hidden).not.toContainEqual({ from: embed + 1, to: embed + 3 })
  })

  it("reveals wiki link source when the cursor lands inside the link", async () => {
    const aliased = linkDoc.indexOf("[[产品灵感|灵感]]")
    const view = createView({ anchor: aliased + 3 }, linkDoc)
    const { hidden } = collect(await settleInlineDecorations(view))

    expect(hidden).not.toContainEqual({ from: aliased, to: aliased + "[[产品灵感|".length })
  })

  it("opens link labels directly even while their source line is active", async () => {
    const opened: string[] = []
    const view = createView({ anchor: 0 }, linkDoc, { onOpenWikiLink: (target) => opened.push(target) })
    await settle()

    const element = view.contentDOM.querySelector("[data-wiki-target]")
    expect(element).not.toBeNull()
    element!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    expect(opened).toEqual(["产品灵感"])
    view.destroy()

    const activePosition = linkDoc.indexOf("产品灵感") + 2
    const activeView = createView({ anchor: activePosition }, linkDoc, { onOpenWikiLink: (target) => opened.push(target) })
    await settle()
    const activeElement = activeView.contentDOM.querySelector("[data-wiki-target]")
    expect(activeElement?.textContent).toBe("灵感")
    activeElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    expect(opened).toEqual(["产品灵感", "产品灵感"])

    const refreshedActiveElement = activeView.contentDOM.querySelector("[data-wiki-target]")
    refreshedActiveElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, metaKey: true }))
    activeView.destroy()
    expect(opened).toEqual(["产品灵感", "产品灵感", "产品灵感"])
  })

  it("treats standard relative Markdown files as note links", async () => {
    const opened: string[] = []
    const content = "查看 [标准笔记](../docs/标准%20笔记.md#目标)"
    const view = createView({ anchor: 0 }, content, { onOpenWikiLink: (target) => opened.push(target) })
    await settle()

    const element = view.contentDOM.querySelector("[data-md-note-target]")
    expect(element?.getAttribute("data-md-note-target")).toBe("../docs/标准 笔记.md#目标")
    element!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, metaKey: true }))
    view.destroy()
    expect(opened).toEqual(["../docs/标准 笔记.md#目标"])
  })

  it("opens the link at the cursor with modifier Enter", async () => {
    const opened: string[] = []
    const content = "查看 [标准笔记](../docs/标准.md)"
    const view = createView({ anchor: content.indexOf("标准笔记") + 2 }, content, {
      onOpenWikiLink: (target) => opened.push(target),
    })
    await settle()

    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", metaKey: true }))
    view.destroy()
    expect(opened).toEqual(["../docs/标准.md"])
  })
})

describe("markdown live preview frontmatter and rules", () => {
  it("styles frontmatter instead of rendering it as a setext heading", async () => {
    const view = createView({ anchor: linkDoc.length }, linkDoc)
    const { classes, hidden, marks } = collect(await settleInlineDecorations(view))

    expect(classes).toContain("cm-md-frontmatter")
    expect(classes).toContain("cm-md-frontmatter-fence")
    expect(classes).not.toContain("cm-md-h2")
    expect(markOf(marks, "cm-md-frontmatter")).toHaveLength(4)
    // frontmatter 的 --- 必须保持可见，否则属性区与正文无法区分。
    expect(hidden).not.toContainEqual({ from: 0, to: 3 })
  })

  it("hides horizontal rule text away from the cursor", async () => {
    const view = createView({ anchor: 0 }, linkDoc)
    const { classes, hidden } = collect(await settleInlineDecorations(view))

    const rule = linkDoc.indexOf("---", linkDoc.indexOf("![[封面.png]]"))
    expect(classes).toContain("cm-md-hr")
    expect(hidden).toContainEqual({ from: rule, to: rule + 3 })
  })
})

describe("markdown live preview incremental parsing", () => {
  it("rebuilds decorations once the parser reaches the visible range", async () => {
    // 语法树是后台增量解析出来的。编辑器在外层容器已滚到深处时挂载，可见范围所在的一段
    // 还没被解析，装饰会算成空；解析器随后推进时既没有文档变化也没有视口变化，
    // 插件必须自己认出这类更新，否则那一屏会一直停在没渲染的 Markdown 源码上。
    const content = Array.from({ length: 400 }, (_, index) => `## 小节 ${index + 1}\n\n第 ${index + 1} 段正文。\n`).join("\n")
    const view = createView(undefined, content)
    await settle()

    const visible = view.visibleRanges[0]
    expect(visible).toBeDefined()
    // 装饰按可见范围加缓冲计算；这个用例要成立，初始语法树必须还没覆盖到缓冲区末尾。
    const bufferEnd = visible.to + 4000
    expect(syntaxTree(view.state).length).toBeLessThan(bufferEnd)

    const before = view.plugin(markdownLivePreviewPlugin)?.decorations.size ?? 0
    forceParsing(view, bufferEnd, 5000)
    await settle()
    const after = view.plugin(markdownLivePreviewPlugin)?.decorations.size ?? 0
    view.destroy()

    expect(before).toBeGreaterThan(0)
    expect(after).toBeGreaterThan(before)
  })
})

describe("markdown live preview blocks", () => {
  const blockDoc = [
    "## 标题",
    "",
    "> 第一行",
    "> 第二行",
    ">",
    "> > 嵌套",
    "",
    "    const indented = true",
    "    console.log(indented)",
  ].join("\n")

  it("hides quote marks on every line, not just the first", async () => {
    const view = createView({ anchor: 0 }, blockDoc)
    const { hidden } = collect(await settleInlineDecorations(view))

    // 逐行找出 > 的位置，每一个都应当被隐藏；`> ` 后的空格一并收掉，
    // 引用文字才贴着左边线，独占一行的 `>` 则只隐藏自身。
    const marks: number[] = []
    for (let index = 0; index < blockDoc.length; index += 1) if (blockDoc[index] === ">") marks.push(index)
    expect(marks).toHaveLength(5)
    for (const mark of marks) {
      const end = blockDoc[mark + 1] === " " ? mark + 2 : mark + 1
      expect(hidden).toContainEqual({ from: mark, to: end })
    }
  })

  it("reveals quote marks when the cursor is inside the quote", async () => {
    const view = createView({ anchor: blockDoc.indexOf("第二行") }, blockDoc)
    const { hidden } = collect(await settleInlineDecorations(view))

    const first = blockDoc.indexOf(">")
    expect(hidden).not.toContainEqual({ from: first, to: first + 1 })
  })

  it("styles indented code blocks", async () => {
    const view = createView({ anchor: 0 }, blockDoc)
    const { classes } = collect(await settleInlineDecorations(view))

    expect(classes).toContain("cm-md-codeblock")
  })

  it("hides the space after the heading mark so the title aligns with body text", async () => {
    // 光标停在标题行时按约定还原原文，这里把它放到文末。
    const view = createView({ anchor: blockDoc.length }, blockDoc)
    const { hidden } = collect(await settleInlineDecorations(view))

    // "## " 三个字符一起隐藏，行首才不会留下一个孤零零的缩进。
    expect(hidden).toContainEqual({ from: 0, to: 3 })
  })
})

describe("escaped text, entities and hard breaks", () => {
  it("hides only escape markers away from the cursor and restores source when touched", async () => {
    const content = "前 \\*普通\\* 后"
    const away = collect(await settleInlineDecorations(createView({ anchor: 0 }, content)))
    expect(away.hidden).toContainEqual({ from: 2, to: 3 })
    expect(away.hidden).toContainEqual({ from: 6, to: 7 })

    const touched = collect(await settleInlineDecorations(createView({ anchor: 3 }, content)))
    expect(touched.hidden).not.toContainEqual({ from: 2, to: 3 })
  })

  it("decodes entities into safe text widgets and reveals source while editing", async () => {
    const content = "前 &amp; &#42; 后"
    const away = collect(await settleInlineDecorations(createView({ anchor: 0 }, content)))
    expect(away.decoded.map(({ text }) => text)).toEqual(["&", "*"])

    const amp = content.indexOf("&amp;")
    const touched = collect(await settleInlineDecorations(createView({ anchor: amp + 1 }, content)))
    expect(touched.decoded.some(({ from }) => from === amp)).toBe(false)
  })

  it("hard break only hides its marker and locked mode ignores the old cursor", async () => {
    const content = "甲\\\n乙"
    const away = collect(await settleInlineDecorations(createView({ anchor: content.length }, content)))
    expect(away.hidden).toContainEqual({ from: 1, to: 2 })

    const locked = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "\\*普通\\* &amp;",
        extensions: [markdown({ base: markdownLanguage }), markdownLivePreview({}), EditorState.readOnly.of(true)],
        selection: { anchor: 1 },
      }),
    })
    const result = collect(await settleInlineDecorations(locked))
    expect(result.hidden).toContainEqual({ from: 0, to: 1 })
    expect(result.decoded.map(({ text }) => text)).toContain("&")
  })
})

describe("mergeDecorationRanges", () => {
  it("merges ranges that overlap once the buffer is applied", () => {
    // 表格这类块级替换会把可见范围切成好几段，各自扩一屏缓冲后就连成一片。
    const merged = mergeDecorationRanges([{ from: 100, to: 200 }, { from: 260, to: 400 }], 50, 10_000)
    expect(merged).toEqual([{ from: 50, to: 450 }])
  })

  it("keeps ranges apart when they stay separate after the buffer", () => {
    const merged = mergeDecorationRanges([{ from: 0, to: 100 }, { from: 5_000, to: 5_100 }], 50, 10_000)
    expect(merged).toEqual([{ from: 0, to: 150 }, { from: 4_950, to: 5_150 }])
  })

  it("clamps to the document bounds", () => {
    const merged = mergeDecorationRanges([{ from: 10, to: 90 }], 50, 100)
    expect(merged).toEqual([{ from: 0, to: 100 }])
  })
})
