/** 流程渲染的非小说上下文错误必须原样上抛（不吞异常）。 */
import { describe, it, expect, vi } from 'vitest'

class FakeNovelContextError extends Error {
  readonly code = 'NOVEL_REQUIRED'
  readonly payload = { novels: [] }
}

vi.mock('../../../../src/main/mcp-server/external/context', () => ({
  NovelContextError: FakeNovelContextError,
  resolveNovelContext: async () => ({ novelId: 'n1' }),
  novelLayout: async () => {
    throw new Error('layout boom')
  },
}))
vi.mock('../../../../src/main/workspace-tools/basic-ops', () => ({
  listNovelOptions: async () => {
    throw new Error('workspace unavailable')
  },
}))

const { renderWorkflow } = await import('../../../../src/main/mcp-server/external/prompts.js')

describe('外部模式流程渲染错误面', () => {
  it('非 NovelContextError 不吞，原样上抛', async () => {
    await expect(renderWorkflow('inkmind_write_body', { novelId: 'n1' })).rejects.toThrow('layout boom')
  })

  it('缺省小说且小说列表读取失败时仍返回选择引导', async () => {
    const text = await renderWorkflow('inkmind_write_body', {})
    expect(text).toContain('当前未指定小说')
    expect(text).toContain('工作空间里还没有小说')
  })
})
