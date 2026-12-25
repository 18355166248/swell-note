// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useLinkRepairDialog } from "./link-repair-dialog"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

describe("链接修复确认", () => {
  let container: HTMLDivElement
  let root: Root
  const choose = vi.fn()
  const session = {}
  const preview = {
    action: "重命名" as const,
    move: { kind: "directory" as const, fromPath: "旧目录", toPath: "新目录" },
    repairs: Array.from({ length: 20 }, (_, index) => ({
      noteId: String(index), oldPath: `项目${index}/记录.md`, changedCount: 2,
    })),
    unavailableCount: 3,
  }

  function Harness({ cacheId, locationKey }: { cacheId: string; locationKey: string }) {
    const { confirmRepairs, repairDialog } = useLinkRepairDialog(cacheId, session, locationKey)
    return <><button onClick={() => void confirmRepairs(preview).then(choose)}>预览</button>{repairDialog}</>
  }

  beforeEach(() => {
    choose.mockClear()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    act(() => root.render(<Harness cacheId="a" locationKey="1" />))
    act(() => container.querySelector("button")!.click())
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("汇总受影响链接，保留全部同名笔记的路径与未检查数量", () => {
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain("20 篇笔记中的 40 个链接")
    expect(dialog.textContent).toContain("另有 3 篇")
    expect(dialog.textContent).toContain("原路径：旧目录")
    expect(dialog.textContent).toContain("新路径：新目录")
    expect(dialog.querySelectorAll("li")).toHaveLength(20)
    expect(dialog.textContent).toContain("项目19/记录.md")
    expect(choose).not.toHaveBeenCalled()
  })

  it.each([["取消操作", "cancel"], ["仅重命名", "skip"], ["重命名并修复", "repair"]])(
    "%s 只提交一次选择",
    async (label, choice) => {
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent === label)!
      await act(async () => { button.click(); button.click() })
      expect(choose).toHaveBeenCalledTimes(1)
      expect(choose).toHaveBeenCalledWith(choice)
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    },
  )

  it.each([["b", "1"], ["a", "2"]])("切库或切页时终止旧请求 %s %s", async (cacheId, locationKey) => {
    await act(async () => root.render(<Harness cacheId={cacheId} locationKey={locationKey} />))
    expect(choose).toHaveBeenCalledWith("cancel")
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})
