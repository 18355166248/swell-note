// 正文字数与阅读时长的粗略估算，供编辑器状态栏展示。
// 口径：中日韩表意文字与假名逐字计数，其余按空白/标点分词；不剥离 Markdown 标记与 frontmatter，
// 数量级足够，也与多数编辑器的「字数」接近。

export function countWords(text: string): number {
  // 两种字符范围互斥，逐次匹配即可。长中文笔记无需创建逐字数组或替换后的全文副本。
  const word = /[㐀-鿿豈-﫿぀-ヿ가-힯]|[0-9A-Za-zÀ-ɏͰ-ϿЀ-ӿ][0-9A-Za-zÀ-ɏͰ-ϿЀ-ӿ'-]*/g
  let count = 0
  while (word.test(text)) count++
  return count
}

// 约每分钟 300 字/词，四舍五入，至少 1 分钟。状态栏已有字数时直接复用。
export function estimateReadingMinutes(textOrCount: string | number): number {
  const words = typeof textOrCount === "number" ? textOrCount : countWords(textOrCount)
  if (words === 0) return 0
  return Math.max(1, Math.round(words / 300))
}
