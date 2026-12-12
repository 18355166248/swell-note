import { expect, test, type Page } from "@playwright/test"
import { connectMockWebDav, MockWebDavServer, SERVER_URL } from "./mock-webdav-server"

test.skip(({ isMobile }) => Boolean(isMobile), "使用桌面列表的右键菜单")

async function connect(page: Page, files: Record<string, string> = { 甲: "原文甲", 乙: "原文乙" }) {
  const server = new MockWebDavServer()
  for (const [title, body] of Object.entries(files)) server.addFile("/Swell/" + title + ".md", body)
  await page.route(SERVER_URL + "**", server.handler)
  await connectMockWebDav(page)
  return server
}

function row(page: Page, title: string) {
  return page.locator(".note-list-row:visible").getByText(title, { exact: true }).first()
}

function titleField(page: Page) {
  return page.getByRole("textbox", { name: "笔记标题", exact: true }).filter({ visible: true })
}

function editor(page: Page) {
  return page.locator(".note-editor:visible .cm-content")
}

async function openNote(page: Page, title: string) {
  await row(page, title).click()
  await expect(titleField(page)).toHaveValue(title)
  await expect(editor(page)).toBeVisible()
}

async function cache(page: Page) {
  // 仅查询 Playwright 当前的独立浏览器上下文。正文与元数据分开保存，需要分别核对。
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("swell-note-vault-cache", 3)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    function all<T>(store: string): Promise<T[]> {
      return new Promise((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }
    try {
      const [vaults, documents, attachments] = await Promise.all([
        all<{ notes: { id: string }[]; trash?: unknown[] }>("vaults"),
        all<{ content: string }>("documents"),
        all<{ path: string; data: ArrayBuffer }>("attachments"),
      ])
      return {
        ids: (vaults[0]?.notes ?? []).map(note => note.id),
        bodies: documents.map(doc => doc.content),
        trashCount: vaults[0]?.trash?.length ?? 0,
        files: attachments.map(item => [item.path, Array.from(new Uint8Array(item.data))]),
      }
    } finally { db.close() }
  })
}

async function edit(page: Page, title: string) {
  await openNote(page, title)
  await editor(page).focus()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.insertText("追加" + title)
  await expect.poll(async () => (await cache(page)).bodies).toContain("原文" + title + "追加" + title)
}

test("同目录重名不能使两篇未上传笔记共用一份正文", async ({ page }) => {
  await connect(page)
  await edit(page, "乙")
  await edit(page, "甲")
  await titleField(page).fill("乙")
  await titleField(page).press("Enter")
  await expect(page.getByRole("alert")).toContainText("目标目录已存在同名笔记")
  await expect(titleField(page)).toHaveValue("甲")
  await page.reload()
  await expect(page.locator(".note-list-row:visible")).toHaveCount(2)
  const state = await cache(page)
  expect.soft(new Set(state.ids).size, "两篇应有不同的 ID").toBe(2)
  expect(state.bodies.sort()).toEqual(["原文甲追加甲", "原文乙追加乙"].sort())

  // 拒绝重名后，同一篇笔记仍能正常改到可用的新路径。
  await openNote(page, "甲")
  await titleField(page).fill("丙")
  await titleField(page).press("Enter")
  await expect(row(page, "丙")).toBeVisible()
  await expect.poll(async () => (await cache(page)).ids).toContain("webdav:/Swell/丙.md")
  expect((await cache(page)).bodies.sort()).toEqual(["原文甲追加甲", "原文乙追加乙"].sort())
})

async function moveToTrash(page: Page, title: string) {
  await row(page, title).click({ button: "right" })
  await page.getByRole("menuitem", { name: "删除笔记" }).click()
  await page.getByRole("dialog").getByRole("button", { name: "删除笔记" }).click()
  await expect.poll(async () => (await cache(page)).trashCount).toBe(1)
}

async function restore(page: Page, title: string) {
  await page.evaluate(() => { location.hash = "/settings/trash" })
  await page.getByRole("checkbox", { name: "全选" }).check()
  await page.getByRole("button", { name: "批量恢复" }).click()
  await expect.poll(async () => (await cache(page)).trashCount).toBe(0)
  await page.evaluate(() => { location.hash = "/notes/view/all" })
  await openNote(page, title)
}

test("新建图文笔记首次上传前移入回收站，恢复后仍能读到图片", async ({ page }) => {
  const server = await connect(page)
  await page.getByRole("button", { name: "新建笔记", exact: true }).click()
  await expect(titleField(page)).toHaveValue("")
  await expect(editor(page)).toBeVisible()
  await titleField(page).click()
  await titleField(page).fill("带图草稿")
  await titleField(page).press("Enter")
  await expect(row(page, "带图草稿")).toBeVisible()
  await editor(page).focus()
  await page.keyboard.insertText("照片记录")
  await expect.poll(async () => (await cache(page)).bodies).toContain("照片记录")
  await editor(page).evaluate((node) => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], "示意图.png", { type: "image/png" }))
    node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }))
  })
  await expect.poll(async () => (await cache(page)).bodies.join("")).toContain("attachments/")
  const before = await cache(page)
  expect(before.files).toHaveLength(1)
  await moveToTrash(page, "带图草稿")
  const requests = server.log.length
  await page.getByRole("button", { name: "同步当前笔记库" }).click()
  await expect.poll(() => server.log.length).toBeGreaterThan(requests)
  await expect(page.getByRole("button", { name: "同步当前笔记库" })).toBeEnabled()
  expect(server.log.slice(requests).some(line => line.startsWith("PUT /Swell/attachments/"))).toBe(false)
  await page.reload()
  await expect(row(page, "甲")).toBeVisible()
  await restore(page, "带图草稿")
  const after = await cache(page)
  expect(after.bodies.join("")).toContain("attachments/")
  expect(after.files, "恢复时应同时恢复尚未上传的附件路径和字节").toEqual(before.files)
  await page.evaluate(() => { location.hash = "/settings/storage" })
  const downloaded = page.waitForEvent("download", { timeout: 8000 })
  await page.getByRole("button", { name: /备份 ZIP/ }).click()
  expect((await downloaded).suggestedFilename()).toMatch(/zip$/)
})

test("已有笔记修改后删除再恢复，手动同步应上传最新正文", async ({ page }) => {
  const server = await connect(page)
  await edit(page, "甲")
  await moveToTrash(page, "甲")
  await restore(page, "甲")
  await expect(editor(page)).toContainText("原文甲追加甲")
  await page.getByRole("button", { name: "同步当前笔记库" }).click()
  await expect.poll(() => server.readFile("/Swell/甲.md"), { message: "远端正文应包含恢复前的编辑" }).toBe("原文甲追加甲")
})

test("连接后立即打开待办，索引完成时不必离开页面就能看到全部任务", async ({ page }) => {
  const tasks = Array.from({ length: 16 }, (_, index) => "跟进项目 " + (index + 1))
  await connect(page, Object.fromEntries(tasks.map((task, i) => [String(i + 1).padStart(2, "0"), "- [ ] " + task])))
  await page.evaluate(() => { location.hash = "/todos" })
  const progress = page.locator(".route-hint")
  await expect(progress).toContainText("正在读取全库正文")
  await expect(progress).toContainText("已聚合缓存正文")
  const rows = page.locator(".todo-row strong")
  await expect(rows).toHaveCount(tasks.length)
  expect((await rows.allTextContents()).sort()).toEqual(tasks.sort())
})

test("从未打开的目录笔记在远端删除后仍可恢复完整正文", async ({ page }) => {
  const server = await connect(page, { "01": "首页", "资料/甲": "甲的原始正文", "资料/乙": "乙的原始正文" })
  await expect.poll(async () => (await cache(page)).bodies).toContain("乙的原始正文")
  await page.locator(".library-row").filter({ hasText: "资料" }).first().click({ button: "right" })
  await page.getByRole("menuitem", { name: "删除文件夹" }).click()
  await page.getByRole("button", { name: "确认移入待删除" }).click()
  await expect.poll(async () => (await cache(page)).trashCount).toBe(1)
  const sync = page.getByRole("button", { name: "同步当前笔记库" })
  await sync.click()
  await expect.poll(() => server.readFile("/Swell/资料/乙.md")).toBeUndefined()
  await expect.poll(async () => (await cache(page)).ids).toHaveLength(1)
  await expect(sync).toBeEnabled()
  await restore(page, "甲")
  await expect(editor(page)).toContainText("甲的原始正文")
  await sync.click()
  await expect.poll(() => server.readFile("/Swell/资料/甲.md")).toBe("甲的原始正文")
  await expect.poll(() => server.readFile("/Swell/资料/乙.md")).toBe("乙的原始正文")
})
