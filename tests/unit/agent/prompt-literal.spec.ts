// 提示词变量字面量化：AGENTS.md / persona / 系统段里的 {{...}} 不再取值，也不会因未知变量抛错。
import { describe, expect, it } from 'vitest'
import { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { literalizePromptVariables } from '../../../src/main/agent/prompt-literal.js'

describe('literalizePromptVariables', () => {
  it('已注册变量被同名字面量遮蔽：渲染结果原样保留', () => {
    const assembly = {
      sections: [{ name: 'persona', text: '你是 {{model}}，工作目录 {{cwd}}。' }],
      contexts: [{ name: 'agents', text: '未注册变量 {{custom_fact}} 也保持原样。' }],
      variables: { model: 'deepseek-chat', cwd: '/workspace' } as Record<string, string | undefined>,
    }
    literalizePromptVariables(assembly)
    expect(assembly.variables.model).toBe('{{model}}')
    expect(assembly.variables.cwd).toBe('{{cwd}}')
    expect(assembly.variables.custom_fact).toBe('{{custom_fact}}')
    expect(renderPrompt({ ...assembly, tools: [] } as never)).toContain('{{model}}')
    expect(renderPrompt({ ...assembly, tools: [] } as never)).toContain('{{cwd}}')
    expect(renderContextSnapshot({ ...assembly, tools: [] } as never)).toContain('{{custom_fact}}')
  })

  it('未知变量不会触发官方严格插值错误', () => {
    const assembly = {
      sections: [{ name: 's', text: '{{unknown_name}}' }],
      contexts: [],
      variables: {} as Record<string, string | undefined>,
    }
    literalizePromptVariables(assembly)
    expect(() => renderPrompt({ ...assembly, tools: [] } as never)).not.toThrow()
    expect(renderPrompt({ ...assembly, tools: [] } as never)).toContain('{{unknown_name}}')
  })

  it('没有引用时不改动变量表', () => {
    const assembly = {
      sections: [{ name: 's', text: '普通文本' }],
      contexts: [],
      variables: { model: 'm' } as Record<string, string | undefined>,
    }
    literalizePromptVariables(assembly)
    expect(assembly.variables).toEqual({ model: 'm' })
  })
})
