// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"

import { registerDesktopShortcuts, hasOpenModal, isTextEntryElement } from "./shortcut-scope"

afterEach(() => {
  document.body.innerHTML = ""
  window.getSelection()?.removeAllRanges()
})

describe("isTextEntryElement", () => {
  it("输入框自己的全选范围就是对的，不该被接管", () => {
    document.body.innerHTML = `<input id="search" />`

    expect(isTextEntryElement(document.getElementById("search"))).toBe(true)
  })

  it("多行输入同理", () => {
    document.body.innerHTML = `<textarea id="note"></textarea>`

    expect(isTextEntryElement(document.getElementById("note"))).toBe(true)
  })

  it("可编辑正文交给 CodeMirror 自己的全选", () => {
    document.body.innerHTML = `<div contenteditable="true"><span id="line">正文</span></div>`

    expect(isTextEntryElement(document.getElementById("line"))).toBe(true)
  })

  it("只读编辑器不是输入区，全选要由外层接管", () => {
    document.body.innerHTML = `<div contenteditable="false"><span id="line">正文</span></div>`

    expect(isTextEntryElement(document.getElementById("line"))).toBe(false)
  })

  it("焦点落在正文之外时接管，这正是整页全选的来源", () => {
    document.body.innerHTML = `<aside id="sidebar">笔记库</aside>`

    expect(isTextEntryElement(document.getElementById("sidebar"))).toBe(false)
  })

  it("没有焦点元素时按接管处理", () => {
    expect(isTextEntryElement(null)).toBe(false)
  })
})

describe("hasOpenModal", () => {
  it("重命名等弹窗开着时，快捷键不该去动它背后的笔记", () => {
    document.body.innerHTML = `<div data-slot="dialog-content"><input /></div>`

    expect(hasOpenModal()).toBe(true)
  })

  it("移动端动作面板同样是弹窗", () => {
    document.body.innerHTML = `<div class="mobile-action-sheet" data-slot="dialog-content"></div>`

    expect(hasOpenModal()).toBe(true)
  })

  it("没有弹窗时快捷键照常工作", () => {
    document.body.innerHTML = `<article class="note-editor"></article>`

    expect(hasOpenModal()).toBe(false)
  })
})

describe("桌面全局搜索", () => {
  it("正文和输入框中的搜索快捷键先于编辑器处理，每次只打开一次搜索", () => {
    const original = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: false })
    const onOpenSearch = vi.fn()
    const dispose = registerDesktopShortcuts({ canCreateNote: true, isCreatingNote: false, isRefreshingVault: false, onCreateNote: vi.fn(), onRefreshVault: vi.fn(), onOpenSearch })
    const editor = document.createElement("div")
    editor.setAttribute("contenteditable", "true")
    const input = document.createElement("input")
    document.body.append(editor, input)
    const press = (target: HTMLElement, options: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true, ...options })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    const edit = vi.fn()
    editor.addEventListener("keydown", (event) => {
      if (!event.defaultPrevented) edit()
    })
    try {
      expect(press(editor, {})).toBe(true)
      expect(press(editor, { metaKey: false, ctrlKey: true })).toBe(true)
      expect(press(editor, { key: "K", shiftKey: true })).toBe(true)
      expect(edit).not.toHaveBeenCalled()
      expect(press(input, {})).toBe(true)
      expect(onOpenSearch).toHaveBeenCalledTimes(4)

      expect(press(editor, { altKey: true })).toBe(false)
      expect(press(editor, { isComposing: true })).toBe(false)
      expect(press(editor, { repeat: true })).toBe(false)
      input.dataset.slot = "dialog-content"
      expect(press(input, {})).toBe(false)
      expect(onOpenSearch).toHaveBeenCalledTimes(4)
    } finally {
      dispose()
      window.matchMedia = original
    }
  })
})

describe("桌面笔记管理快捷键", () => {
  function listen(enabled = true) {
    const onManageNote = vi.fn()
    const dispose = registerDesktopShortcuts({
      canCreateNote: true, isCreatingNote: false, isRefreshingVault: false,
      onCreateNote: vi.fn(), onRefreshVault: vi.fn(), onOpenSearch: vi.fn(),
      onManageNote: enabled ? onManageNote : undefined,
    })
    return { dispose, onManageNote }
  }

  function press(key: string, init: KeyboardEventInit = {}, target: Element = document.body) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  afterEach(() => vi.unstubAllGlobals())

  it("只接管 F2、Shift+F2 和 Delete，卸载后释放监听", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    const { dispose, onManageNote } = listen()
    try {
      document.body.innerHTML = '<button class="note-list-row" data-active="true"><span>当前</span></button><div role="listbox" hidden></div>'
      expect(press("F2", {}, document.querySelector("span")!)).toBe(true)
      expect(press("F2", { shiftKey: true })).toBe(true)
      expect(press("Delete")).toBe(true)
      expect(onManageNote.mock.calls.flat()).toEqual(["note-rename", "note-move", "note-delete"])
      for (const init of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }]) {
        expect(press("F2", init)).toBe(false)
      }
      expect(press("Backspace")).toBe(false)
      expect(press("Delete", { shiftKey: true })).toBe(false)
      expect(onManageNote).toHaveBeenCalledTimes(3)
    } finally {
      dispose()
    }
    expect(press("F2")).toBe(false)
  })

  it("不接管正文、输入控件、未打开的行、菜单或确认框", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    const { dispose, onManageNote } = listen()
    try {
      document.body.innerHTML = '<article class="note-editor"><input><textarea></textarea><select></select><div contenteditable="true"><span></span></div><div class="cm-editor"></div></article><button class="note-list-row" data-active="false"></button>'
      for (const element of document.querySelectorAll("input, textarea, select, span, .cm-editor, button")) {
        expect(press("F2", {}, element)).toBe(false)
        expect(press("Delete", {}, element)).toBe(false)
      }
      for (const role of ["menu", "dialog", "alertdialog", "listbox"]) {
        document.body.innerHTML = `<div role="${role}"></div>`
        expect(press("F2", { shiftKey: true })).toBe(false)
      }
      expect(onManageNote).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it("移动布局和不可管理状态不拦截原按键", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    const mobile = listen()
    try {
      expect(press("F2")).toBe(false)
      expect(mobile.onManageNote).not.toHaveBeenCalled()
    } finally {
      mobile.dispose()
    }
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    const disabled = listen(false)
    try {
      expect(press("Delete")).toBe(false)
    } finally {
      disabled.dispose()
    }
  })
})
