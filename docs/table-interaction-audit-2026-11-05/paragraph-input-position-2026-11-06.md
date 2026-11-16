# 表格后输入不再下跳一行（2026-11-06）

前一处边界保护会在表格后的空行输入时补留 Markdown 分隔，避免吞入正文，但补出的分隔作为可见空行显示，导致文字下跳。这是前一修复的交互副作用。

现在区分表格源码范围与网格显示范围：源码及单元格编辑范围仍只包含表格；显示范围纳入表格后的第一条结构空行。额外空行保持可见，文末唯一空行保留为输入入口。输入时必要的分隔仍写入源码，但不再推动可见文字下移。规则由源码确定，刷新后一致，源码模式显示真实换行。保留前一轮表格块外边距测量修复。

回归包含：表格后有正文/位于文末、普通输入/粘贴、输入前后相对表格的纵向位置差小于 1px、撤销重做、刷新、用户额外留白。上下键测试明确保留一条用户可见空行，继续验证逐行移动与 Shift 选区。单测核对显示范围不能扩大单元格编辑使用的源码范围，也不能隐藏文末输入入口或全部用户空行。

验证结果：

- 编辑器及相关快捷键单测：43 文件、757 项通过。
- TypeScript 检查通过。
- 浏览器：73 项通过、13 项按平台跳过、0 失败。

```sh
pnpm exec vitest run src/components/editor src/components/workspace/shortcut-scope.test.ts src/components/workspace/selection-action-bar.test.tsx --maxWorkers=2
pnpm exec tsc --noEmit
pnpm exec playwright test e2e/table-paragraph-boundary.spec.ts e2e/table-paragraph-navigation.spec.ts e2e/table-regular-editing-audit.spec.ts e2e/table-outside-editing-audit.spec.ts e2e/table-focus-race.spec.ts e2e/table-editing.spec.ts --workers=1 --output=/tmp/swell-note-no-line-jump-final
```

使用独立测试笔记；桌面 Chrome 与 Pixel 7 Chrome 模拟，不等同于真机验收。未修改真实笔记。本轮代码尚未提交或打包到桌面应用。
