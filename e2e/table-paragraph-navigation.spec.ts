import { expect, test } from '@playwright/test'
import { capabilityContent, seedCapabilityNote } from './editor-capability-seed'

const source = '|  |  |\n| --- | --- |\n| 产品文档 | https://example.com/story/1020429302138553784 |\n| 设计稿 | https://www.figma.com/design/abcdef/很长的设计稿链接名称?node-id=16-5961&t=MdkiQZj4MqwnlG3u-0 |\n\n\n3123\nios: 1496283 18355166001 绑了 pt=19, 1496490 和1496491绑了pt=30;\n安卓: 1496487 17621396981 绑了pt=12, 1496488和1496489绑了pt=30。\n\n- [ ] 后续任务'

for (const precedingTable of [false, true]) {
  test(`表格下方正文上下键逐行移动，选区和输入保持正确：前面另有表格=${precedingTable}`, async ({ page, isMobile }) => {
    // 缩窄桌面编辑区，覆盖链接和正文软换行；第二张表验证高度误差不会累积。
    if (!isMobile) await page.setViewportSize({ width: 1180, height: 900 })
    const original = (precedingTable ? '| 前表 | 内容 |\n| --- | --- |\n| 一 | 二 |\n\n过渡段落\n\n' : '') + source
    await seedCapabilityNote(page, original)
    const note = page.locator('.note-editor:visible')
    const line = note.locator('.cm-line').filter({ hasText: /^ios:/ })
    await line.scrollIntoViewIfNeeded()
    const glyph = await line.evaluate(el => {
      const range = document.createRange()
      range.setStart(el.firstChild!, 1); range.setEnd(el.firstChild!, 2)
      const rect = range.getBoundingClientRect()
      return { x: rect.right, y: rect.top + rect.height / 2 }
    })
    // 使用真实点击从 io 后开始，不能先把光标程序化放到期望的上一行。
    await page.mouse.click(glyph.x, glyph.y)
    await expect(note.locator('.cm-content')).toBeFocused()
    const anchorText = () => page.evaluate(() => getSelection()?.anchorNode?.textContent)
    expect(await anchorText()).toMatch(/^ios:/)
    await page.keyboard.press('ArrowUp')
    await expect.poll(anchorText).toBe('3123')
    await page.keyboard.press('ArrowDown')
    await expect.poll(anchorText).toMatch(/^ios:/)
    await page.keyboard.press('Shift+ArrowUp')
    expect(await page.evaluate(() => getSelection()?.toString())).toContain('\n')
    expect(await capabilityContent(page)).toBe(original)
    // 收起选区，再从数字行向上到空行、向下回数字行；不能跳到表格块。
    await page.keyboard.press('ArrowLeft')
    await expect.poll(anchorText).toBe('3123')
    await page.keyboard.press('ArrowUp')
    await expect.poll(anchorText).toBe('')
    await page.keyboard.press('ArrowDown')
    await expect.poll(anchorText).toBe('3123')
    const offset = await page.evaluate(() => getSelection()!.anchorOffset)
    await page.keyboard.type('X')
    await expect.poll(() => capabilityContent(page)).toBe(original.replace('3123', '3123'.slice(0, offset) + 'X' + '3123'.slice(offset)))
    await expect(note.locator('.cm-md-table tbody tr')).toHaveCount(precedingTable ? 3 : 2)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => capabilityContent(page)).toBe(original)
  })
}
