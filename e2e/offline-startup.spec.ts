import { expect, test } from "@playwright/test"
import { capabilityContent, seedCapabilityNote } from "./editor-capability-seed"

// pnpm run build && SWELL_E2E_PREVIEW=1 pnpm run test:e2e e2e/offline-startup.spec.ts
test("首次在线启动后断网重载，可打开日历并编辑缓存笔记", async ({ page, context }) => {
  test.skip(process.env.SWELL_E2E_PREVIEW !== "1", "仅生产构建注册 Service Worker")
  await page.goto("/manifest.webmanifest")
  await page.evaluate(async () => {
    await caches.open("other-app")
    await caches.open("swell-note-shell-v1")
  })
  await page.goto("/#/notes")
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
  const keys = await page.evaluate(() => caches.keys())
  expect(keys).toContain("other-app")
  expect(keys).not.toContain("swell-note-shell-v1")

  // 另用带查询参数的样式触发运行时缓存，读取响应后仍能离线获取。
  const stylesheet = await page.evaluate(async () => {
    const url = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')!.href + "?cache-test"
    await (await fetch(url)).text()
    return url
  })
  await expect.poll(() => page.evaluate(async url => Boolean(await caches.match(url)), stylesheet)).toBe(true)

  // 去掉 HTTP 缓存，排除浏览器复用首屏资源造成的假阳性。全程只在线启动一次。
  const session = await context.newCDPSession(page)
  await session.send("Network.clearBrowserCache")
  await session.detach()
  await context.setOffline(true)
  try {
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.locator(".app-bootstrap")).toHaveCount(0)
    expect(await page.evaluate(async url => (await fetch(url)).ok, stylesheet)).toBe(true)
    await page.evaluate(() => { location.hash = "/calendar" })
    await expect(page.locator(".note-calendar-body:visible")).toBeVisible()
    await seedCapabilityNote(page, "离线测试正文")
    const editor = page.locator(".note-editor:visible .cm-content")
    await expect(editor).toContainText("离线测试正文")
    await editor.press("ControlOrMeta+End")
    await page.keyboard.insertText("追加")
    await expect.poll(() => capabilityContent(page)).toBe("离线测试正文追加")
    await page.reload()
    await expect(editor).toContainText("离线测试正文追加")
  } finally {
    await context.setOffline(false)
  }
})

test("离线启动脚本缺失时提示重试，联网后可重新打开缓存正文", async ({ page, context }) => {
  test.skip(process.env.SWELL_E2E_PREVIEW !== "1", "仅生产构建注册 Service Worker")
  await seedCapabilityNote(page, "重试后保留的笔记")
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
  // 模拟浏览器单独清理启动资源。笔记库和离线首页仍保留，不能让启动动画无限循环。
  const deleted = await page.evaluate(async () => {
    const key = (await caches.keys()).find(name => name.startsWith("swell-note-shell-"))!
    const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')!
    return (await caches.open(key)).delete(entry.src, { ignoreVary: true })
  })
  expect(deleted).toBe(true)
  const session = await context.newCDPSession(page)
  await session.send("Network.clearBrowserCache")
  await session.detach()
  await context.setOffline(true)
  const retry = page.getByRole("button", { name: "重新加载", exact: true })
  try {
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(retry).toBeVisible()
    expect(await capabilityContent(page)).toBe("重试后保留的笔记")
  } finally {
    await context.setOffline(false)
  }
  await retry.click()
  await expect(page.locator(".note-editor:visible .cm-content")).toContainText("重试后保留的笔记")
})
