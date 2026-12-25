import { expect, test } from "@playwright/test"
import { seedCapabilityNote } from "./editor-capability-seed"

test("长笔记首次打开与来回切换保留正文及历史", async ({ page, isMobile }) => {
  test.skip(isMobile, "三栏同时显示列表与正文")
  const paragraphs = Array.from({ length: 2400 }, (_, index) => "第" + index + "段 **重点** [引用](https://example.org) " + "记录每一次灵感。".repeat(5))
  await seedCapabilityNote(page, "短笔记", false, ["长笔记", ...paragraphs].join("\n\n"))
  const open = (title: string, prefix: string) => page.locator(".note-list-row").filter({ hasText: title }).first().evaluate(async (row, prefix) => {
    const start = performance.now()
    ;(row as HTMLElement).click()
    // 以正文实际出现的首帧计时，排除 Playwright 跨进程轮询等待。
    while (!document.querySelector(".note-editor .cm-line")?.textContent?.includes(prefix)) {
      if (performance.now() - start > 8000) throw new Error("未切换到" + prefix)
      await new Promise(requestAnimationFrame)
    }
    return Math.round(performance.now() - start)
  }, prefix)
  const cold = await open("第二篇", "长笔记")
  const first = page.locator(".note-editor .cm-line").first()
  await first.click()
  await page.keyboard.press("End")
  await page.keyboard.insertText("续写")
  await expect(first).toHaveText("长笔记续写")
  const warm = [], back = []
  for (let index = 0; index < 3; index++) {
    back.push(await open("第一篇", "短笔记"))
    warm.push(await open("第二篇", "长笔记续写"))
  }
  console.log({ cold, warm, back })
  await page.locator(".note-editor .cm-content").focus()
  await page.keyboard.press("ControlOrMeta+z")
  await expect(first).toHaveText("长笔记")
})

test("密集本地图片按可见范围读取", async ({ page }) => {
  await page.addInitScript(() => {
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (key) {
      if (this.name === "attachments") performance.mark("attachment-read")
      return get.call(this, key)
    }
  })
  const images = Array.from({ length: 64 }, (_, index) => "![插图" + index + "](attachments/" + index + ".png)")
  await seedCapabilityNote(page, ["相册", ...images].join("\n"))
  const tiles = page.locator(".note-editor .cm-md-image")
  await expect(tiles.first()).toHaveAttribute("data-image-status", "error")
  const reads = () => page.evaluate(() => performance.getEntriesByName("attachment-read").length)
  const initial = await reads()
  console.log({ reads: initial, mounted: await tiles.count() })
  expect(initial).toBeLessThan(16)
  // 首屏缺失的附件可原地重试，屏外最后一张则必须等滚到附近才读到这份真实缓存。
  await page.evaluate(async () => {
    const cacheId = "editor-capability-test"
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("swell-note-vault-cache", 3)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const data = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII="), (byte) => byte.charCodeAt(0))
    const tx = db.transaction("attachments", "readwrite")
    for (const index of [0, 63]) {
      const path = "/Swell/测试/attachments/" + index + ".png"
      tx.objectStore("attachments").put({ key: cacheId + "\u0000" + path, cacheId, path, data, mimeType: "image/png", status: "synced" })
    }
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error) })
    db.close()
  })
  await tiles.first().getByRole("button", { name: "重试" }).click()
  await expect(tiles.first()).toHaveAttribute("data-image-status", "loaded")
  const beforeScroll = await reads()
  const scroller = page.locator('.note-editor:visible [data-slot="scroll-area-viewport"]').filter({ has: page.locator(".cm-content") }).first()
  // 虚拟行首次挂载后会用真实图片工具栏高度替换估算值，滚动范围也随之变化。
  await expect.poll(async () => {
    await scroller.evaluate((node) => { node.scrollTop = node.scrollHeight })
    return page.locator('.cm-md-image[title="插图63"][data-image-status="loaded"]').count()
  }).toBe(1)
  expect(await reads()).toBeGreaterThan(beforeScroll)
})
