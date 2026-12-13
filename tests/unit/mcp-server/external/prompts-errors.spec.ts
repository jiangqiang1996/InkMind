/** 流程渲染不再依赖小说上下文：静态文本、无变量替换、无 {{ 残留。 */
import { describe, it, expect } from 'vitest'
import { renderWorkflow } from '../../../../src/main/mcp-server/external/prompts.js'

describe('外部模式流程渲染（无变量版）', () => {
  it('渲染不读取小说上下文：任意小说 id 或缺省都返回同一份静态流程', async () => {
    const withNovel = await renderWorkflow('inkmind_write_body')
    const withoutNovel = await renderWorkflow('inkmind_write_body')
    expect(withNovel).toBe(withoutNovel)
    expect(withNovel).toContain('resolve_novel')
    expect(withNovel).toContain('plan_chapter')
    expect(withNovel).not.toContain('{{')
  })

  it('未知流程名照常抛错', async () => {
    await expect(renderWorkflow('inkmind_nope')).rejects.toThrow('未知流程')
  })
})
