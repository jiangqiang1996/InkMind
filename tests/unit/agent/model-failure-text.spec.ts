// 模型调用失败文案映射（agent/model-failure-text）单测：
// 上下文窗口溢出（官方 CONTEXT_WINDOW_EXCEEDED）映射为「压缩会话 / 换更大窗口模型」；
// 其余失败码一律透传上游原句（不猜、不改写上游的失败原因）。
import { describe, expect, it } from 'vitest'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { C } from '@shared/app-config'
import { describeModelFailure, emptyOutputErrorMessage, turnEndFailureMessage } from '../../../src/main/agent/model-failure-text.js'

describe('模型失败文案映射', () => {
  it('上下文窗口溢出（官方 CONTEXT_WINDOW_EXCEEDED）映射为压缩/换模型的提示', () => {
    const text = describeModelFailure({ message: 'maximum context length exceeded', code: CONTEXT_WINDOW_EXCEEDED_CODE })
    expect(text).toBe(C().uiMessages.contextWindowExceeded)
    expect(text).not.toContain('maximum context length')
  })

  it('其余失败码透传上游原句（不臆造原因）', () => {
    expect(describeModelFailure({ message: '网关 500', code: 'SERVER' })).toBe('网关 500')
    expect(describeModelFailure({ message: 'rate limited' })).toBe('rate limited')
  })

  it('无失败时返回空串', () => {
    expect(describeModelFailure(undefined)).toBe('')
  })

  it('空产出文案优先级：模型调用失败 > 截断 > turn 结束原因', () => {
    expect(emptyOutputErrorMessage({ message: '网关 500' }, true, 'blocked')).toContain('模型调用失败：网关 500')
    expect(emptyOutputErrorMessage(undefined, true, 'blocked')).toContain('模型输出达到长度上限被截断')
    expect(emptyOutputErrorMessage(undefined, false, 'blocked')).toBe(turnEndFailureMessage('blocked'))
    expect(turnEndFailureMessage('blocked')).toContain('安全策略拦截')
    expect(turnEndFailureMessage('interrupted')).toContain('被中断')
    expect(turnEndFailureMessage('error')).toContain('模型运行出错')
    expect(turnEndFailureMessage('completed')).toBe('未收到 AI 回复内容')
  })
})
