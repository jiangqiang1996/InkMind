// Markdown 预览面查找：把查询映射到预览 DOM 的文本节点。
//
// 与 CM6 源码面搜索共用 shared/search-regex 的匹配语义（大小写/整词/正则、CJK 整词环视）。
// 预览是浏览器渲染后的 DOM，只能逐文本节点匹配：跨行内标签（如 `**加粗**` 被拆成多个
// 文本节点）的查询不会跨节点命中——这是预览面搜索的已知边界，换取不修改 v-html 结构。
// 高亮由调用方经 CSS Custom Highlight API 绘制（见 usePreviewSearch）。
import { C } from '@shared/app-config'
import { buildSearchRegExp } from '@shared/search-regex'
import type { SearchMatchOptions } from '@shared/types/search'

interface PreviewSearchMatches {
  /** 命中区间（按文档顺序）；Range 指向预览 DOM 的文本节点 */
  ranges: Range[]
  /** 命中数达到上限（cap），列表只保留上限内区间 */
  capped: boolean
}

/** 收集预览容器内的全部命中区间；query 为空返回空集，非法正则原样抛中文错误 */
export function collectPreviewSearchRanges(
  root: HTMLElement,
  query: string,
  options: SearchMatchOptions,
): PreviewSearchMatches {
  if (!query) return { ranges: [], capped: false }
  const cap = C().search.countMatchesCap
  const queryRe = buildSearchRegExp(query, options)
  const ranges: Range[] = []
  let capped = false
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text
    const parentTag = text.parentElement?.tagName
    if (parentTag === 'SCRIPT' || parentTag === 'STYLE') continue
    queryRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = queryRe.exec(text.data)) !== null) {
      // 空匹配（如 `a*` 对空串）只前进不建区间，避免死循环与零宽高亮
      if (match[0].length === 0) {
        queryRe.lastIndex++
        continue
      }
      if (ranges.length >= cap) {
        capped = true
        break
      }
      const range = document.createRange()
      range.setStart(text, match.index)
      range.setEnd(text, match.index + match[0].length)
      ranges.push(range)
    }
    if (capped) break
  }
  return { ranges, capped }
}
