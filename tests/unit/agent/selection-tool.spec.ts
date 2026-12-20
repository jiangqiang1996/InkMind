// get_selection 工具：提示词零变量后，选区快捷操作经此读取当前选区。
import { describe, expect, it } from 'vitest'
import { createGetSelectionTool } from '../../../src/main/agent/selection-tool.js'
import { setAgentIdentity } from '../../../src/main/agent/agent-identity.js'

function fakeAgent(): object {
  return {}
}

function identity(selection?: { text: string; range?: { startLine: number; endLine: number } }) {
  return {
    agentId: 'novel-writer',
    cwd: '/ws/novel',
    agentDir: '/ws/novel/.inkmind',
    scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['get_selection'],
    ...(selection ? { selection } : {}),
  } as never
}

describe('get_selection 工具', () => {
  it('返回选区文本与起止行号', async () => {
    const agent = fakeAgent()
    setAgentIdentity(agent as never, identity({ text: '选中的段落', range: { startLine: 3, endLine: 5 } }))
    const tool = createGetSelectionTool()
    const output = await tool.execute({}, { agent } as never)
    expect(tool.output.render({}, String(output))).toEqual([{ type: 'text', text: String(output) }])
    expect(JSON.parse(String(output))).toEqual({
      dataUsable: true,
      text: '选中的段落',
      range: { startLine: 3, endLine: 5 },
    })
  })

  it('没有选区时返回可执行的拒绝原因，不猜文件或整篇内容', async () => {
    const agent = fakeAgent()
    setAgentIdentity(agent as never, identity())
    const output = JSON.parse(String(await createGetSelectionTool().execute({}, { agent } as never))) as { dataUsable: boolean; reason: string; message: string }
    expect(output.dataUsable).toBe(false)
    expect(output.reason).toBe('no_selection')
    expect(output.message).toContain('确认')
  })

  it('会话未初始化时返回结构化错误', async () => {
    const output = JSON.parse(String(await createGetSelectionTool().execute({}, { agent: fakeAgent() } as never))) as { dataUsable: boolean; reason: string }
    expect(output).toMatchObject({ dataUsable: false, reason: 'session_uninitialized' })
  })
})
