// @vitest-environment jsdom
/**
 * Markdown 预览面查找纯函数单测（src/renderer/utils/preview-search.ts）。
 *
 * 预览搜索逐文本节点匹配：不修改 v-html 结构，跨行内标签的查询不跨节点命中。
 * 这里只钉匹配语义、选项、上限与非法正则；高亮绘制走 CSS Custom Highlight API（e2e 覆盖）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { C, setAppConstants } from '../../../../src/shared/app-config'
import type { AppConstants } from '../../../../src/shared/app-constants'
import { collectPreviewSearchRanges } from '../../../../src/renderer/utils/preview-search'

const originalConstants = C()

afterEach(() => {
  setAppConstants(originalConstants)
  document.body.innerHTML = ''
})

function render(html: string): HTMLElement {
  document.body.innerHTML = `<article class="markdown-preview">${html}</article>`
  return document.querySelector<HTMLElement>('.markdown-preview')!
}

describe('collectPreviewSearchRanges', () => {
  it('按文档顺序收集文本节点命中（行内标签不阻断同节点匹配）', () => {
    const root = render('<p>墨灵与玄灵</p><p><strong>墨灵</strong>再现</p>')
    const result = collectPreviewSearchRanges(root, '墨灵', {})
    expect(result.capped).toBe(false)
    expect(result.ranges).toHaveLength(2)
    expect(result.ranges.map(range => range.toString())).toEqual(['墨灵', '墨灵'])
  })

  it('大小写敏感与整词选项复用全局搜索语义', () => {
    const root = render('<p>Ink ink inklings</p>')
    expect(collectPreviewSearchRanges(root, 'ink', { caseSensitive: false }).ranges).toHaveLength(3)
    expect(collectPreviewSearchRanges(root, 'ink', { caseSensitive: true }).ranges).toHaveLength(2)
    expect(collectPreviewSearchRanges(root, 'ink', { wholeWord: true }).ranges).toHaveLength(2)
  })

  it('正则模式按正则匹配，纯文本模式按字面量匹配', () => {
    const root = render('<p>第 12 章</p>')
    expect(collectPreviewSearchRanges(root, '\\d+', { regex: true }).ranges).toHaveLength(1)
    expect(collectPreviewSearchRanges(root, '\\d+', { regex: false }).ranges).toHaveLength(0)
  })

  it('命中上限来自 C().search.countMatchesCap，超出标记 capped', () => {
    const constants = structuredClone(originalConstants) as AppConstants
    constants.search.countMatchesCap = 2
    setAppConstants(constants)
    const root = render('<p>墨灵 墨灵 墨灵</p>')
    const result = collectPreviewSearchRanges(root, '墨灵', {})
    expect(result.ranges).toHaveLength(2)
    expect(result.capped).toBe(true)
  })

  it('空查询返回空集；可空匹配不产生零宽区间；非法正则原样抛中文错误', () => {
    const root = render('<p>任何文本</p>')
    expect(collectPreviewSearchRanges(root, '', {})).toEqual({ ranges: [], capped: false })
    expect(collectPreviewSearchRanges(root, 'z*', { regex: true })).toEqual({ ranges: [], capped: false })
    expect(() => collectPreviewSearchRanges(root, '(', { regex: true })).toThrow('正则表达式无效')
  })

  it('跳过脚本/样式文本节点', () => {
    const root = render('<p>墨灵</p><script>墨灵</script>')
    expect(collectPreviewSearchRanges(root, '墨灵', {}).ranges).toHaveLength(1)
  })
})
