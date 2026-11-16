import { expect, test } from '@playwright/test'
import { capabilityContent, seedCapabilityNote } from './editor-capability-seed'

const tableSource = '正文\n\n| 项目 | 地址 |\n| --- | --- |\n| 设计稿 | https://example.com/design |'
const following = 'ios: 1496283 绑定 pt=19\n安卓: 1496487 绑定 pt=12\n\n- [ ] 后续任务'

for (const atEnd of [false, true]) for (const paste of [false, true]) {
  test(`表格后空行输入不跳行且不吞正文：文末=${atEnd}，粘贴=${paste}`, async ({ page, isMobile }) => {
    // 正文前保留一条用户可见空行，另有一条仅用于 Markdown 分隔；文末只有一个输入空行。
    const source = tableSource + (atEnd ? '\n' : '\n\n\n' + following)
    await seedCapabilityNote(page, source)
    const note = page.locator('.note-editor:visible')
    const blank = note.locator('.cm-md-table-block + .cm-line').first()
    await expect(blank).toHaveText('')
    // 移动端左侧 32px 是返回手势区，在行内中部点按。
    if (isMobile) await blank.tap({ position: { x: 80, y: 12 } })
    else await blank.click({ position: { x: 4, y: 8 } })
    await expect(note.locator('.cm-content')).toBeFocused()
    const gapBefore = await blank.evaluate(el => el.getBoundingClientRect().top - el.previousElementSibling!.getBoundingClientRect().bottom)
    if (paste) {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await page.evaluate(() => navigator.clipboard.writeText('新增正文'))
      await page.keyboard.press('ControlOrMeta+v')
    } else await page.keyboard.type('123')
    const text = paste ? '新增正文' : '123'
    const expected = tableSource + '\n\n' + text + (atEnd ? '' : '\n' + following)
    await expect(note.locator('.cm-md-table tbody tr')).toHaveCount(1)
    await expect.poll(() => capabilityContent(page)).toBe(expected)
    const typedLine = note.locator('.cm-line').filter({ hasText: new RegExp(`^${text}$`) })
    const gapAfter = await typedLine.evaluate(el => el.getBoundingClientRect().top - el.previousElementSibling!.getBoundingClientRect().bottom)
    expect(Math.abs(gapAfter - gapBefore)).toBeLessThan(1)
    await expect(blank).toHaveText(text)
    await expect(note.locator('.cm-content')).toBeFocused()
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => capabilityContent(page)).toBe(source)
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expect.poll(() => capabilityContent(page)).toBe(expected)
    await expect(blank).toHaveText(text)
    // 结构空行的隐藏规则来自 Markdown 本身，刷新后不会重新冒出一条空行。
    await page.reload()
    await expect(page.locator('.cm-md-table-block + .cm-line').first()).toHaveText(text)
  })
}
