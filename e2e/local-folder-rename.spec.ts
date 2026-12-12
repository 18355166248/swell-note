import { expect, test } from "@playwright/test"

test("浏览器本地目录改名后首次编辑直接保存，外部再修改仍提示冲突", async ({ page, isMobile }) => {
  test.skip(isMobile, "使用桌面文件夹菜单")
  // 使用当前浏览器上下文独享的临时目录，避免触碰本机真实文件。
  await page.addInitScript(() => {
    Object.defineProperty(window, "showDirectoryPicker", { value: async () => {
      const vault = await navigator.storage.getDirectory()
      const folder = await vault.getDirectoryHandle("项目", { create: true })
      const file = await folder.getFileHandle("会议.md", { create: true })
      const writer = await file.createWritable()
      await writer.write("这是会议记录")
      await writer.close()
      return vault
    } })
  })
  await page.goto("/#/notes")
  await page.getByRole("button", { name: "打开本地库" }).click()
  const note = page.locator(".note-list-row:visible").getByText("会议", { exact: true }).first()
  await note.click()
  const editor = page.locator(".note-editor:visible .cm-content")
  await expect(editor).toContainText("这是会议记录")
  await page.locator(".library-row").filter({ hasText: "项目" }).first().click({ button: "right" })
  await page.getByRole("menuitem", { name: "重命名…" }).click()
  await page.getByRole("textbox", { name: "新文件夹名称" }).fill("归档")
  await page.getByRole("button", { name: "确认重命名" }).click()
  await expect(page.locator(".library-row").filter({ hasText: "归档" }).first()).toBeVisible()
  await note.click()
  await expect(editor).toContainText("这是会议记录")
  await editor.focus()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.insertText("新增结论")

  const files = () => page.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("归档")
    const result: Record<string, string> = {}
    for await (const handle of folder.values()) {
      if (handle.kind === "file") result[handle.name] = await (await handle.getFile()).text()
    }
    return result
  })
  await expect.poll(files).toEqual({ "会议.md": "这是会议记录新增结论" })
  await expect(page.locator(".sync-conflict-banner")).toHaveCount(0)
  await page.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("归档")
    const writer = await (await folder.getFileHandle("会议.md")).createWritable()
    await writer.write("外部修改")
    await writer.close()
  })
  await page.keyboard.insertText("补充")
  await expect(page.locator(".sync-conflict-banner:visible")).toContainText("本地文件已被其他程序修改")
  const result = await files()
  expect(result["会议.md"]).toBe("外部修改")
  expect(Object.values(result)).toContain("这是会议记录新增结论补充")
})
