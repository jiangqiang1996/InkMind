/**
 * 任务范围策略单测：系统提示段生成、阈值替换、无人值守变体与浮窗绑定上下文。
 */
import { describe, it, expect } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config'
import type { AppConstants } from '../../../src/shared/app-constants'
import { buildTaskScopePolicyText, buildFloatingBindingText } from '../../../src/main/agent/task-scope-policy'

const originalConstants = C()

describe('buildTaskScopePolicyText', () => {
  it('交互会话注入硬边界规则并替换批量确认阈值', () => {
    const text = buildTaskScopePolicyText()
    expect(text).toContain('【任务范围｜硬边界】')
    expect(text).toContain(String(C().agents.taskScopePolicy.confirmFileThreshold))
    expect(text).not.toContain('{threshold}')
    expect(text).toContain('对话上下文')
    expect(text).toContain('引用当前文件')
  })

  it('明确注明本会话没有读取编辑器当前文件的工具', () => {
    const text = buildTaskScopePolicyText()
    expect(text).toContain('没有读取编辑器当前文件的工具')
  })

  it('无人值守会话使用无人值守变体，不向用户提问', () => {
    const text = buildTaskScopePolicyText({ interactive: false })
    expect(text).toContain('【任务范围｜无人值守】')
    expect(text).toContain('不向用户提问')
    expect(text).not.toContain('ask_user_question')
  })

  it('阈值来自 constants，修改后文案同步变化', () => {
    const constants = structuredClone(C()) as AppConstants
    constants.agents.taskScopePolicy.confirmFileThreshold = 17
    setAppConstants(constants)
    try {
      expect(buildTaskScopePolicyText()).toContain('17')
    } finally {
      setAppConstants(originalConstants)
    }
  })

  it('策略段缺失时安全返回空串', () => {
    const constants = structuredClone(C()) as AppConstants
    ;(constants.agents as unknown as { taskScopePolicy?: unknown }).taskScopePolicy = undefined
    setAppConstants(constants)
    try {
      expect(buildTaskScopePolicyText()).toBe('')
      expect(buildFloatingBindingText('正文/a.txt')).toBe('')
    } finally {
      setAppConstants(originalConstants)
    }
  })
})

describe('buildFloatingBindingText', () => {
  it('注入绑定文件路径，不泄露未替换占位符', () => {
    const text = buildFloatingBindingText('正文/0001-开端.txt')
    expect(text).toContain('【浮窗绑定文件】')
    expect(text).toContain('正文/0001-开端.txt')
    expect(text).not.toContain('{path}')
  })

  it('空路径返回空串', () => {
    expect(buildFloatingBindingText('')).toBe('')
  })
})
