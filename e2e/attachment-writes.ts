import { expect, type Page } from "@playwright/test"

// 显式放行每个文件，让用户操作确实落在写入期间，不受提示延迟或浏览器速度影响。
export async function pauseAttachmentWrites(page: Page) {
  const pending = new Map<string, (error?: string) => void>()
  await page.exposeFunction("waitForAttachmentWrite", (name: string) => new Promise<string | undefined>((resolve) => pending.set(name, resolve)))
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = async function () {
      const error = await (window as unknown as { waitForAttachmentWrite: (name: string) => Promise<string | undefined> }).waitForAttachmentWrite(this.name)
      if (error) throw new Error(error)
      return read.call(this)
    }
  })
  return async (name: string, error?: string) => {
    await expect.poll(() => pending.has(name)).toBe(true)
    const finish = pending.get(name)!
    pending.delete(name)
    finish(error)
  }
}
