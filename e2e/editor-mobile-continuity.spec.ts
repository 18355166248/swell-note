import { expect, test } from "@playwright/test"
import { capabilityContent, seedCapabilityNote } from "./editor-capability-seed"

test("窄屏长表格横滚、单元格续写和缓存重载保留正文", async ({ page, isMobile }) => {
  test.skip(!isMobile, "这一项专门覆盖触摸布局")
  const original = "正文\n\n| 名称 | 状态 | 长备注 | 其他 | 末列 |\n| --- | --- | --- | --- | --- |\n| 苹果 | 新鲜 | 需要横向滚动查看的备注 | 普通 | 最后 |\n| 香蕉 | 一般 | 备注 | 普通 | 末尾 |\n\n结尾"
  await seedCapabilityNote(page, original)
  const workspace = page.locator(".note-editor:visible"), table = workspace.locator(".cm-md-table")
  await table.getByText("苹果", { exact: true }).tap()
  await table.locator("textarea").fill("苹果连续中文输入123")
  await table.locator("textarea").press("Tab")
  await expect.poll(() => capabilityContent(page)).toContain("苹果连续中文输入123")
  await table.locator("textarea").press("Escape")
  const scroller = workspace.locator(".cm-md-table-scroll")
  await scroller.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await table.getByText("最后", { exact: true }).tap()
  await table.locator("textarea").fill("末列续写")
  await table.locator("textarea").press("Tab")
  const expected = original.replace("苹果", "苹果连续中文输入123").replace("最后", "末列续写")
  await expect.poll(() => capabilityContent(page)).toBe(expected)
  await page.reload()
  await expect(page.locator(".note-editor:visible .cm-md-table")).toContainText("苹果连续中文输入123")
  await expect.poll(() => capabilityContent(page)).toBe(expected)
})

test("触屏选区工具栏只操作当前单元格，剪切后可原位续写", async ({ page, isMobile }) => {
  test.skip(!isMobile, "触摸选区菜单")
  await page.addInitScript(() => {
    let text = ""
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => { text = value },
      readText: async () => text,
    } })
  })
  const original = "前文\n\n| 名称 | 备注 |\n| --- | --- |\n| 苹果橙子 | 保留 |\n\n后文"
  await seedCapabilityNote(page, original)
  const table = page.locator(".note-editor:visible .cm-md-table")
  const input = table.locator("textarea")
  await table.getByText("苹果橙子", { exact: true }).tap()
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 2))
  const menu = page.locator('.formatting-toolbar[data-selection-mode="true"]:visible')
  await menu.getByRole("button", { name: "复制", exact: true }).tap()
  await expect(menu.getByRole("status")).toHaveText("已复制")
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("苹果")
  await menu.getByRole("button", { name: "全选", exact: true }).tap()
  await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) => element.selectionEnd)).toBe(4)
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(1, 3))
  await menu.getByRole("button", { name: "剪切", exact: true }).tap()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue("苹子")
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("果橙")
  await page.keyboard.insertText("桃")
  await input.press("Tab")
  await expect.poll(() => capabilityContent(page)).toBe(original.replace("苹果橙子", "苹桃子"))
})
