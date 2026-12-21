/**
 * 代理读取范围系统提示段单测。
 *
 * 契约（用户当轮点名优先 > 任务对象/上下文推断 > 代理默认读取域）：
 * - 每个内置代理都有非空默认读取域；世界观只读世界观、封面只读封面设计+世界观；
 * - 自定义代理走回退域；
 * - 无人值守会话使用无人值守变体，不向用户提问。
 */
import { describe, it, expect } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config'
import type { AppConstants } from '../../../src/shared/app-constants'
import { agentIds } from '../../../src/shared/types/agent'
import { buildReadPolicyText } from '../../../src/main/agent/read-policy'

const originalConstants = C()

/** 取「默认读取域」块（避免通用规则里的常用名称映射干扰断言） */
function scopeBlock(text: string): string {
  return text.split('【默认读取域｜')[1] ?? ''
}

describe('buildReadPolicyText', () => {
  it('交互会话包含硬边界规则与默认读取域块', () => {
    const text = buildReadPolicyText('novel-worldview')
    expect(text).toContain('【读取范围｜硬边界】')
    expect(text).toContain('只读')
    expect(text).toContain('【默认读取域｜小说设定】')
  })

  it('世界观代理默认只读设计/世界观/，不把总纲/角色设计带进默认域', () => {
    const scope = scopeBlock(buildReadPolicyText('novel-worldview'))
    expect(scope).toContain('设计/世界观/')
    expect(scope).not.toContain('总纲/')
    expect(scope).not.toContain('设计/角色设计/')
  })

  it('封面代理默认只读封面设计与世界观', () => {
    const scope = scopeBlock(buildReadPolicyText('novel-publish'))
    expect(scope).toContain('设计/封面设计/')
    expect(scope).toContain('设计/世界观/')
    // 角色/发版只在用户点名或确认后读，不写进封面默认域
    expect(scope).toContain('发版资料任务')
  })

  it('正文代理默认域覆盖正文/设定/大纲/伏笔与小说化来源', () => {
    const scope = scopeBlock(buildReadPolicyText('novel-writer'))
    for (const path of ['正文/', '设计/', '总纲/', '卷纲/', '章纲/', '伏笔/', '资料库/来源参考/']) {
      expect(scope, `writer 默认域应包含 ${path}`).toContain(path)
    }
  })

  it('编剧代理改编可读正文来源，上下文注入覆盖编剧/小说化双向，默认域不把视觉资产当创作输入', () => {
    const scope = scopeBlock(buildReadPolicyText('screenplay-writer'))
    for (const path of [
      '设计/剧本设定/00-剧本设定.md', '设计/角色设计/角色表.md',
      '伏笔/连续性台账.md', '总纲/', '集纲/', '剧本/', '资料库/来源参考/',
    ]) {
      expect(scope, `screenwriter 默认域应包含 ${path}`).toContain(path)
    }
    expect(scope, '视觉资产不是剧本创作输入').not.toContain('设计/视觉资产/')
    expect(C().agents.readPolicy.scriptContextAgentIds).toEqual(expect.arrayContaining(['screenplay-writer', 'novel-writer']))
    expect(C().agents.readPolicy.writingContextAgentIds).toEqual(expect.arrayContaining(['novel-writer', 'screenplay-writer']))
  })

  it('角色设计代理只负责剧本角色，不把视觉资产当输入；独立视觉资产代理可读设定、剧本与台账', () => {
    const characterScope = scopeBlock(buildReadPolicyText('screenplay-character'))
    for (const path of ['设计/角色设计/', '设计/剧本设定/', '总纲/', '集纲/']) {
      expect(characterScope, `character 默认域应包含 ${path}`).toContain(path)
    }
    expect(characterScope, '角色设计不读取视觉资产').not.toContain('设计/视觉资产/')
    const assetScope = scopeBlock(buildReadPolicyText('screenplay-assets'))
    for (const path of ['设计/视觉资产/', '设计/角色设计/', '设计/剧本设定/', '总纲/', '集纲/', '剧本/', '伏笔/连续性台账.md']) {
      expect(assetScope, `assets 默认域应包含 ${path}`).toContain(path)
    }
  })

  it('所有内置代理都有默认读取域（漏配即红）', () => {
    for (const agentId of agentIds()) {
      const scope = scopeBlock(buildReadPolicyText(agentId))
      expect(scope.length, `${agentId} 缺默认读取域`).toBeGreaterThan(0)
      expect(C().agents.readPolicy.defaultScopes[agentId], `${agentId} 缺 constants 条目`).toBeTruthy()
    }
  })

  it('自定义代理走回退域（当前小说目录，且允许其说明写得更窄）', () => {
    const text = buildReadPolicyText('custom-agent')
    expect(text).toContain('【默认读取域｜当前代理】')
    expect(scopeBlock(text)).toContain('当前作品目录')
    expect(scopeBlock(text)).toContain('当前代理说明')
  })

  it('无人值守会话使用无人值守变体：不注入等待用户确认的交互规则', () => {
    const text = buildReadPolicyText('novel-writer', { interactive: false })
    expect(text).toContain('【读取范围｜无人值守】')
    expect(text).toContain('不向用户提问')
    expect(text).not.toContain('等用户确认后再读')
    // 默认域仍然存在
    expect(scopeBlock(text)).toContain('正文/')
  })

  it('空 agentId 不生成文本（纯模型会话不注入）', () => {
    expect(buildReadPolicyText('')).toBe('')
  })

  it('内置代理缺默认域条目时回退 fallbackDefault', () => {
    const constants = structuredClone(C()) as AppConstants
    delete constants.agents.readPolicy.defaultScopes['novel-worldview']
    setAppConstants(constants)
    try {
      expect(scopeBlock(buildReadPolicyText('novel-worldview'))).toContain(constants.agents.readPolicy.fallbackDefault)
    } finally {
      setAppConstants(originalConstants)
    }
  })

  it('readPolicy 段缺失时安全返回空串（装载损坏降级）', () => {
    const constants = structuredClone(C()) as AppConstants
    ;(constants.agents as unknown as { readPolicy?: unknown }).readPolicy = undefined
    setAppConstants(constants)
    try {
      expect(buildReadPolicyText('novel-writer')).toBe('')
    } finally {
      setAppConstants(originalConstants)
    }
  })
})
