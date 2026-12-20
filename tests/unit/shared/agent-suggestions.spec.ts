/**
 * 代理空态快捷建议配置（agent-suggestions）单元测试。
 *
 * 覆盖：单条归一化（空白过滤/截断/ID 兜底）、单代理列表归一化（去重/上限/空回退默认）、
 * 整表归一化（缺代理键回退默认、自定义代理键按注册表裁剪/非法值回退通用代理种子、非对象回退全默认）、
 * 自定义代理出厂种子（回退通用代理表）、默认表元素级拷贝隔离。
 */
import { describe, it, expect } from 'vitest'
import {
  defaultAgentSuggestions,
  defaultAgentSuggestionsMap,
  isBuiltinAgentId,
  normalizeAgentSuggestion,
  normalizeAgentSuggestions,
  normalizeAgentSuggestionsMap,
} from '../../../src/shared/agent-suggestions'
import type { AgentId } from '../../../src/shared/types/agent'
import { agentLabels } from '../../../src/shared/types/agent'
import { C } from '../../../src/shared/app-config'

// 默认表/上限真源 defaults/constants.json（setup 已填充出厂常量；与被测模块同源）
const DEFAULT_AGENT_SUGGESTIONS = C().defaultAgentSuggestions
const AGENT_SUGGESTIONS_LIMIT = C().limits.agentSuggestionsLimit
const AGENT_SUGGESTION_TEXT_LIMIT = C().limits.agentSuggestionTextLimit

const ALL_AGENT_IDS = Object.keys(agentLabels()) as AgentId[]

describe('normalizeAgentSuggestion', () => {
  it('合法配置原样归一化', () => {
    expect(normalizeAgentSuggestion({ id: 'a', text: '续写下一章' }, 0)).toEqual({ id: 'a', text: '续写下一章' })
  })

  it('空白文案过滤、去首尾空白', () => {
    expect(normalizeAgentSuggestion({ id: 'a', text: '   ' }, 0)).toBeNull()
    expect(normalizeAgentSuggestion({ id: 'a', text: '  续写  ' }, 0)?.text).toBe('续写')
  })

  it('非字符串文案与缺 id 的处理：text 非法过滤，id 缺失按序号兜底', () => {
    expect(normalizeAgentSuggestion({ id: 'a', text: 42 }, 3)).toBeNull()
    expect(normalizeAgentSuggestion({ text: '续写' }, 3)).toEqual({ id: '\u0000suggestion-3', text: '续写' })
  })

  it(`超长文案截断到 ${AGENT_SUGGESTION_TEXT_LIMIT} 字`, () => {
    const long = 'x'.repeat(AGENT_SUGGESTION_TEXT_LIMIT + 50)
    expect(normalizeAgentSuggestion({ id: 'a', text: long }, 0)?.text).toHaveLength(AGENT_SUGGESTION_TEXT_LIMIT)
  })

  it('截断点落在增补平面字符中间时回退一位，剔除孤立高位代理', () => {
    // charCodeAt(limit-1) 为高位代理：配对的低位代理将被截掉 → 回退一位
    const splitPair = 'a'.repeat(AGENT_SUGGESTION_TEXT_LIMIT - 1) + '\u{1F600}bb'
    expect(normalizeAgentSuggestion({ id: 'x', text: splitPair }, 0)?.text).toBe('a'.repeat(AGENT_SUGGESTION_TEXT_LIMIT - 1))
    // charCodeAt(limit-1) 为低位代理：代理对完整落在截断范围内 → 按 limit 截断保留完整字符
    const intactPair = 'a'.repeat(AGENT_SUGGESTION_TEXT_LIMIT - 2) + '\u{1F600}bb'
    expect(normalizeAgentSuggestion({ id: 'x', text: intactPair }, 0)?.text).toBe('a'.repeat(AGENT_SUGGESTION_TEXT_LIMIT - 2) + '\u{1F600}')
  })
})

describe('normalizeAgentSuggestions', () => {
  it('去重 id 并过滤非法项', () => {
    const result = normalizeAgentSuggestions([
      { id: 'a', text: '一' },
      { id: 'a', text: '重复' },
      { id: 'b', text: '' },
      { id: 'c', text: '三' },
    ], 'novel-writer')
    expect(result.map(item => item.id)).toEqual(['a', 'c'])
  })

  it(`超过上限 ${AGENT_SUGGESTIONS_LIMIT} 截断`, () => {
    const many = Array.from({ length: AGENT_SUGGESTIONS_LIMIT + 3 }, (_, i) => ({ id: `s${i}`, text: `建议${i}` }))
    expect(normalizeAgentSuggestions(many, 'novel-writer')).toHaveLength(AGENT_SUGGESTIONS_LIMIT)
  })

  it('非数组或全空回退该代理默认（元素级拷贝，修改不污染源默认表）', () => {
    const fallback = normalizeAgentSuggestions(undefined, 'novel-writer')
    expect(fallback).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
    fallback[0].text = '污染'
    expect(DEFAULT_AGENT_SUGGESTIONS['novel-writer'][0].text).not.toBe('污染')

    expect(normalizeAgentSuggestions([], 'novel-writer')).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
    expect(normalizeAgentSuggestions([null, { text: '' }], 'novel-writer')).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
  })
})

describe('normalizeAgentSuggestionsMap', () => {
  it('未配置时整表回退默认，覆盖全部代理', () => {
    const map = normalizeAgentSuggestionsMap(undefined)
    for (const agentId of ALL_AGENT_IDS) {
      expect(map[agentId]).toEqual(DEFAULT_AGENT_SUGGESTIONS[agentId])
    }
  })

  it('单代理覆盖生效，其余代理保持默认', () => {
    const map = normalizeAgentSuggestionsMap({ 'novel-writer': [{ id: 'w1', text: '只写武侠' }] })
    expect(map['novel-writer']).toEqual([{ id: 'w1', text: '只写武侠' }])
    expect(map['novel-general']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
  })

  it('未知代理键：缺省透传（渲染层口径），传注册表集合时裁剪掉未注册键', () => {
    const payload = { unknown: [{ id: 'x', text: 'x' }], 'novel-writer': 'not-array' }
    // 渲染层无注册表视图：原样透传主进程已裁剪结果
    expect(normalizeAgentSuggestionsMap(payload).unknown).toEqual([{ id: 'x', text: 'x' }])
    // 主进程按注册表裁剪：未注册的自定义代理键丢弃，内置键缺省回退
    const pruned = normalizeAgentSuggestionsMap(payload, new Set(['other-agent']))
    expect('unknown' in pruned).toBe(false)
    expect(pruned['novel-writer']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
  })

  it('已注册自定义代理键归一保留，非法值回退通用代理种子', () => {
    const custom = new Set(['my-agent'])
    const map = normalizeAgentSuggestionsMap({
      'my-agent': [{ id: 'c1', text: '按我的规格改写' }],
      'ghost-agent': [{ id: 'g1', text: '幽灵代理' }],
    }, custom)
    expect(map['my-agent']).toEqual([{ id: 'c1', text: '按我的规格改写' }])
    expect('ghost-agent' in map).toBe(false)
    // 非法值（非数组/全空）回退种子 = 内置通用代理表
    expect(normalizeAgentSuggestionsMap({ 'my-agent': 'nope' }, custom)['my-agent']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
    expect(normalizeAgentSuggestionsMap({ 'my-agent': [] }, custom)['my-agent']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
  })

  it('已注册自定义代理在盘面无表时按通用代理种子补齐（键集 = 内置 ∪ 注册表）', () => {
    const map = normalizeAgentSuggestionsMap({ 'novel-writer': [{ id: 'w1', text: '只写武侠' }] }, new Set(['fresh-agent']))
    expect(map['fresh-agent']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
    expect(Object.keys(map)).toHaveLength(ALL_AGENT_IDS.length + 1)
  })

  it('逐代理独立归一：一个代理全空不影响其他代理的自定义项', () => {
    const map = normalizeAgentSuggestionsMap({
      'novel-writer': [],
      'novel-general': [{ id: 'g1', text: '自定义通用建议' }],
    })
    expect(map['novel-writer']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
    expect(map['novel-general']).toEqual([{ id: 'g1', text: '自定义通用建议' }])
  })
})

describe('自定义代理出厂种子', () => {
  it('isBuiltinAgentId：内置 id 为真，自定义 id 为假', () => {
    expect(isBuiltinAgentId('novel-writer')).toBe(true)
    expect(isBuiltinAgentId('my-agent')).toBe(false)
  })

  it('自定义代理取通用代理默认（元素级拷贝，改动不污染源表）', () => {
    const seed = defaultAgentSuggestions('my-agent')
    expect(seed).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
    seed[0].text = '污染'
    expect(DEFAULT_AGENT_SUGGESTIONS['novel-general'][0].text).not.toBe('污染')
  })
})

describe('默认表隔离', () => {
  it('defaultAgentSuggestions / defaultAgentSuggestionsMap 均为元素级拷贝', () => {
    const copy = defaultAgentSuggestions('novel-general')
    copy[0].text = '污染'
    expect(DEFAULT_AGENT_SUGGESTIONS['novel-general'][0].text).not.toBe('污染')

    const map = defaultAgentSuggestionsMap()
    map['novel-writer'][0].text = '污染'
    expect(DEFAULT_AGENT_SUGGESTIONS['novel-writer'][0].text).not.toBe('污染')
  })
})
