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
      const [vaults, documents] = await Promise.all([
        all<{ notes: { id: string }[] }>("vaults"),
        all<{ content: string }>("documents"),
      ])
      return {
        ids: (vaults[0]?.notes ?? []).map(note => note.id),
        bodies: documents.map(doc => doc.content),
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
