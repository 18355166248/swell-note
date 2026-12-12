import { expect, test } from "@playwright/test"

import { capabilityContent, seedCapabilityNote } from "./editor-capability-seed"

test("拼音候选确认前后，快速续写、撤销和重做各自独立", async ({ page }) => {
  await seedCapabilityNote(page, "记录")
  const first = page.locator(".note-editor:visible .cm-line").first()
  await first.click()
  await page.keyboard.press("End")
  const cdp = await page.context().newCDPSession(page)
  await page.keyboard.insertText("A")
  for (const text of ["ni", "nihao"]) {
    await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length })
  }
  await expect(first).toHaveText("记录Anihao")
  await cdp.send("Input.insertText", { text: "你好" })
  await page.keyboard.insertText("B")
  await expect(first).toHaveText("记录A你好B")
  for (const expected of ["记录A你好", "记录A", "记录"]) {
    await page.keyboard.press("ControlOrMeta+z")
    await expect(first).toHaveText(expected)
  }
  for (const expected of ["记录A", "记录A你好", "记录A你好B"]) {
    await page.keyboard.press("ControlOrMeta+Shift+z")
    await expect(first).toHaveText(expected)
  }
  await expect.poll(() => capabilityContent(page)).toBe("记录A你好B")
})

test("超长单段跳至文末并连续输入，光标留在实际可视行", async ({ page, isMobile }) => {
  const layoutErrors: string[] = []
  page.on("console", message => {
    if (message.type() === "error" && /scroll handler:|Reading the editor layout/.test(message.text())) {
      layoutErrors.push(message.text())
    }
  })
  const content = "单段内容自动折行。".repeat(380)
  await seedCapabilityNote(page, content)
  const editor = page.locator(".note-editor:visible .cm-content")
  await editor.focus()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.insertText("末尾")
  const visibleCaret = () => editor.evaluate((node) => {
    const selection = document.getSelection()
    if (!selection?.rangeCount || !node.contains(selection.focusNode)) return false
    const caret = selection.getRangeAt(0).getBoundingClientRect()
    const scroller = node.closest('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect()
    const toolbar = node.closest(".note-editor")?.querySelector(".formatting-toolbar")?.getBoundingClientRect()
    const viewport = window.visualViewport!
    const bottom = Math.min(scroller.bottom, viewport.height + viewport.offsetTop)
    return caret.height > 0 && caret.top >= Math.max(scroller.top, viewport.offsetTop)
      && caret.bottom <= (toolbar && toolbar.top > scroller.top ? Math.min(bottom, toolbar.top) : bottom)
  })
  await expect.poll(visibleCaret).toBe(true)
  if (isMobile) {
    // 模拟仅可视区被软键盘压缩，布局视口不变，不能依赖下一次输入来修正。
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 390 })
      window.visualViewport!.dispatchEvent(new Event("resize"))
    })
    await expect.poll(visibleCaret).toBe(true)
  }
  await page.keyboard.insertText("续写")
  await expect.poll(visibleCaret).toBe(true)
  await expect.poll(() => capabilityContent(page)).toBe(content + "末尾续写")
  expect(layoutErrors).toEqual([])
})
