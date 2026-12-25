import { expect, test } from "@playwright/test"
import { seedCapabilityNote } from "./editor-capability-seed"

test("桌面端从更多操作和右键导出最新正文，Web 不提供本机路径", async ({ page, isMobile }) => {
  test.skip(isMobile)
  await seedCapabilityNote(page, "原始正文")
  const editor = page.locator(".note-editor:visible .cm-content")
  const more = page.locator(".note-editor:visible").getByRole("button", { name: "更多操作", exact: true })
  const item = page.getByRole("menuitem", { name: "导出并复制路径" })
  await more.click()
  await expect(page.getByRole("menuitem", { name: "导出笔记与附件包" })).toBeVisible()
  await expect(item).toHaveCount(0)
  await page.keyboard.press("Escape")

  // 只在工作区加载后模拟桌面桥，文件实际落盘由 Rust 测试覆盖。
  await page.evaluate(() => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { content: string }) => {
          if (command !== "export_markdown_snapshot") return
          document.body.dataset.snapshot = args.content
          return "/tmp/测试 路径.md"
        },
      },
    })
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => { document.body.dataset.copied = value },
    } })
  })
  await editor.click()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.insertText("新输入")
  await more.click()
  await item.click()
  await expect(page.getByText("已复制 Markdown 临时文件路径，仅含正文")).toBeVisible()
  await expect(page.locator("body")).toHaveAttribute("data-snapshot", "原始正文新输入")
  await expect(page.locator("body")).toHaveAttribute("data-copied", "/tmp/测试 路径.md")

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined })
    document.execCommand = () => false
  })
  // 等待更多菜单退场，避免同时命中两个同名的导出入口。
  await expect(item).toHaveCount(0)
  await editor.click({ button: "right" })
  await item.click()
  await expect(page.getByLabel("导出路径")).toHaveValue("/tmp/测试 路径.md")
})
