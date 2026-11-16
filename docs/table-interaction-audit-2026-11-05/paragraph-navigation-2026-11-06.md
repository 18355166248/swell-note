# 表格下方正文方向键跳行（2026-11-06）

基于 `074c8e5`，保留此前空行输入边界修复。用户截图：从 ios 行的 io 后按一次上键，跳到表格左侧，越过上一行 3123。

## 复现与根因

隔离笔记复现了单次上键跨过 3123 的情况。DOM 选区记录确认按键前位于 ios 文本 offset 2；按键后落在空行，后续输入写到 3123 上面的空行。独立的 CodeMirror moveVertically 诊断还返回了表格起点 0。实际落点受布局/测量时机影响，但都越过了应到达的上一行。

表格根节点 `.cm-md-table-wrap` 使用 `margin: 8px 0`，这 16px 外边距没有包含在 CodeMirror 的块高度中。诊断数据见 [修复前几何记录](./navigation-geometry-before.json)：documentTop 为 272.5，表格高度记录 196.375，因此下一空行预计顶部为 468.875；DOM 实际顶部为 484.875，相差 16px。后续 3123 和 ios 行也有相同偏差，导致按视觉坐标反查源码位置时选错行。

## 修复

增加 `.cm-md-table-block` 根容器，用 `padding: 8px 0` 承载原来的上下间距，内部表格边框容器 margin 改为 0。间距包含在实际块高度中，视觉留白保持不变；保留原有表格交互容器与监听，没有重写方向键逻辑。对应空行边界测试更新相邻根容器选择器。

新增浏览器回归从真实点击 io 后开始，检查 Up 到 3123、Down 返回 ios、Shift+Up 选区、空行与数字行上下往返、输入与撤销。覆盖窄桌面视口软换行、移动模拟及前面另有表格的布局。测试不依赖诊断用的 CodeMirror 内部对象。

## 验证

- 编辑器及相关快捷键单测：43 文件、753 项通过。
- TypeScript 检查通过。
- 浏览器：70 项通过、20 项桌面专用用例在移动端跳过、0 失败。
- 回归表格键盘编辑、拖选复制粘贴、链接点击、正文交叉编辑、上一处空行吞正文修复和菜单视口。

```sh
pnpm exec vitest run src/components/editor src/components/workspace/shortcut-scope.test.ts src/components/workspace/selection-action-bar.test.tsx --maxWorkers=2
pnpm exec tsc --noEmit
pnpm exec playwright test e2e/table-paragraph-navigation.spec.ts e2e/table-paragraph-boundary.spec.ts e2e/table-outside-editing-audit.spec.ts e2e/table-cell-keyboard.spec.ts e2e/table-editing.spec.ts e2e/table-interaction-edge.spec.ts e2e/table-picker-viewport.spec.ts --workers=1 --output=/tmp/swell-note-navigation-regression
```

测试为桌面 Chrome 和 Pixel 7 Chrome 模拟，不是真机原生应用验收。未修改真实笔记，修复尚未提交或打包到桌面应用。
