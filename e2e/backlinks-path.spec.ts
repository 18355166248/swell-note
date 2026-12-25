import { expect, test } from "@playwright/test"
import { connectMockWebDav, MockWebDavServer, SERVER_URL } from "./mock-webdav-server"

test("相对链接只出现在实际指向的日报下，重载后仍区分同名笔记", async ({ page }) => {
  const server = new MockWebDavServer()
  server.addFile("/Swell/索引.md", "[打开A](A/日报.md)")
  server.addFile("/Swell/A/日报.md", "A 记录")
  server.addFile("/Swell/B/日报.md", "B 记录")
  await page.route(SERVER_URL + "**", server.handler)
  await connectMockWebDav(page)
  const links = page.locator(".note-editor:visible .backlinks-list button strong")
  for (const name of ["A", "B", "A"]) {
    await page.evaluate(folder => { location.hash = "/notes/" + encodeURIComponent("webdav:/Swell/" + folder + "/日报.md") }, name)
    await expect(page.locator(".note-editor:visible .cm-content")).toContainText(name + " 记录")
    if (name === "A") await expect(links).toHaveText(["索引"])
    else {
      await expect(links).toHaveCount(0)
      await page.reload()
      await expect(page.locator(".note-editor:visible .cm-content")).toContainText("B 记录")
      await expect(links).toHaveCount(0)
    }
  }
})
