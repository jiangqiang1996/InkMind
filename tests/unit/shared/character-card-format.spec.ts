/**
 * 角色卡格式（shared/character-card-format）：front matter 切分、解析校验、稳定序列化与关系纯函数。
 * 纯函数级用例即覆盖行为契约；本模块零 IO / 零 DOM，node 环境直接断言。
 */
import { describe, it, expect } from 'vitest'
import { C } from '@shared/app-config'
import {
  bodyDigestOf,
  composeCharacterCardFile,
  createRelationId,
  defaultCharacterCard,
  escapeYamlDoubleQuoted,
  isSymmetricRelationType,
  normalizeAnchor,
  readCharacterCard,
  readCharacterCardGender,
  relationTypeNames,
  renameCharacterCard,
  serializeCharacterCardFrontMatter,
  setCharacterCardLayout,
  splitCharacterCardFile,
  stageAt,
  updateCharacterCardProfile,
  upsertCharacterRelation,
  type CharacterCard,
  type CharacterRelation,
} from '@shared/character-card-format'

const FULL_CONTENT = [
  '---',
  'id: lu-chen',
  'name: 陆沉',
  'gender: 男',
  'aliases: [小陆, 阿沉]',
  'role: 主角',
  'faction: 天枢阁',
  'tags: [核心]',
  'layout: { x: 120, y: 80 }',
  'relations:',
  '  - id: e-ab12',
  '    to: su-wan',
  '    stages:',
  '      - since: 1',
  '        type: 恋人',
  '      - since: 61',
  '        type: 仇人',
  '        note: 因灭门误会反目',
  '---',
  '正文第一段。',
  '',
  '正文第二段。',
].join('\n')

function registered(content: string, stem = '未知'): CharacterCard {
  const result = readCharacterCard(content, stem)
  if (result.state !== 'registered') {
    const detail = result.state === 'invalid' ? `：${result.errors.join('；')}` : ''
    throw new Error(`期望 registered，实际 ${result.state}${detail}`)
  }
  return result.card
}

describe('splitCharacterCardFile', () => {
  it('无元数据块时 frontmatter 为 null、body 为原文', () => {
    const parts = splitCharacterCardFile('普通正文\n第二行')
    expect(parts.frontmatter).toBeNull()
    expect(parts.unterminated).toBe(false)
    expect(parts.body).toBe('普通正文\n第二行')
  })

  it('识别围栏并切出 frontmatter 与 body（未登记正文原样）', () => {
    const parts = splitCharacterCardFile(FULL_CONTENT)
    expect(parts.unterminated).toBe(false)
    expect(parts.frontmatter).toContain('id: lu-chen')
    expect(parts.body).toBe('正文第一段。\n\n正文第二段。')
  })

  it('CRLF 归一与 BOM 容忍', () => {
    const parts = splitCharacterCardFile('\uFEFF---\r\nid: a\r\n---\r\n正文')
    expect(parts.frontmatter).toBe('id: a')
    expect(parts.body).toBe('正文')
  })

  it('CRLF 纯正文（无围栏）同样归一为 LF：三分支行尾口径一致，画布写回不落混合行尾', () => {
    const parts = splitCharacterCardFile('第一段\r\n第二段\r\n')
    expect(parts.frontmatter).toBeNull()
    expect(parts.unterminated).toBe(false)
    expect(parts.body).toBe('第一段\n第二段\n')
  })

  it('有开围栏无闭围栏时标记 unterminated', () => {
    const parts = splitCharacterCardFile('---\nid: a\n')
    expect(parts.unterminated).toBe(true)
    expect(parts.frontmatter).toBeNull()
  })
})

describe('readCharacterCard', () => {
  it('完整合法 front matter 解析为规范化卡片', () => {
    const card = registered(FULL_CONTENT)
    expect(card).toEqual({
      id: 'lu-chen',
      name: '陆沉',
      gender: '男',
      aliases: ['小陆', '阿沉'],
      role: '主角',
      faction: '天枢阁',
      tags: ['核心'],
      layout: { x: 120, y: 80 },
      relations: [
        {
          id: 'e-ab12',
          to: 'su-wan',
          stages: [
            { since: 1, until: null, type: '恋人', note: '' },
            { since: 61, until: null, type: '仇人', note: '因灭门误会反目' },
          ],
        },
      ],
    })
  })

  it('无元数据块 = unregistered（不进图解，按文件名登记用）', () => {
    expect(readCharacterCard('纯正文', '陆沉')).toEqual({ state: 'unregistered' })
  })

  it('空元数据块按文件名推定并告警', () => {
    const result = readCharacterCard('---\n---\n正文', '陆沉')
    if (result.state !== 'registered') throw new Error('应 registered')
    expect(result.card.id).toBe('陆沉')
    expect(result.card.name).toBe('陆沉')
    expect(result.warnings.join('')).toContain('元数据块为空')
  })

  it('id 缺失按文件名推定并告警', () => {
    const result = readCharacterCard('---\nname: 苏晚\n---\n', '苏晚')
    if (result.state !== 'registered') throw new Error('应 registered')
    expect(result.card.id).toBe('苏晚')
    expect(result.warnings.join('')).toContain('id 缺失')
  })

  it('未闭合围栏 = invalid', () => {
    const result = readCharacterCard('---\nid: a\n', 'x')
    if (result.state !== 'invalid') throw new Error('应 invalid')
    expect(result.errors[0]).toContain('缺少结束标记')
  })

  it('YAML 语法错误 = invalid（带中文前缀）', () => {
    const result = readCharacterCard('---\nid: [\n---\n', 'x')
    if (result.state !== 'invalid') throw new Error('应 invalid')
    expect(result.errors[0]).toContain('元数据块 YAML 语法错误')
  })

  it('根不是映射 = invalid', () => {
    const result = readCharacterCard('---\n- a\n- b\n---\n', 'x')
    if (result.state !== 'invalid') throw new Error('应 invalid')
    expect(result.errors[0]).toContain('根必须是映射')
  })

  it('字段类型错误逐项报告（错误清单有上限）', () => {
    const content = [
      '---',
      'id: []',
      'name: {}',
      'aliases: 不是数组',
      'role: {}',
      'faction: []',
      'tags: 3',
      'layout: 居中',
      'relations: 无',
      '---',
    ].join('\n')
    const result = readCharacterCard(content, 'x')
    if (result.state !== 'invalid') throw new Error('应 invalid')
    expect(result.errors.length).toBeGreaterThan(3)
    expect(result.errors.length).toBeLessThanOrEqual(8)
    expect(result.errors.join('；')).toContain('id 必须是文本')
    expect(result.errors.join('；')).toContain('name 必须是文本')
    expect(result.errors.join('；')).toContain('aliases 必须是数组')
    expect(result.errors.join('；')).toContain('role 必须是文本')
    expect(result.errors.join('；')).toContain('layout 必须是')
    expect(result.errors.join('；')).toContain('relations 必须是数组')
  })

  it('关系与分期结构错误逐项报告', () => {
    const content = [
      '---',
      'id: a',
      'name: a',
      'relations:',
      '  - 不是映射',
      '  - id: e1',
      '    to: x',
      '    stages: 不是数组',
      '  - id: e2',
      '    to: b',
      '    stages:',
      '      - type: 恋人',
      '        since: 零点',
      '      - type: 仇人',
      '        until: 零点',
      '---',
    ].join('\n')
    const result = readCharacterCard(content, 'x')
    if (result.state !== 'invalid') throw new Error('应 invalid')
    const message = result.errors.join('；')
    expect(message).toContain('必须是映射')
    expect(message).toContain('stages 必须是数组')
    expect(message).toContain('since 值无效')
    expect(message).toContain('until 值无效')
  })

  it('关系缺 to / 分期缺 type = invalid', () => {
    const missingTo = readCharacterCard('---\nid: a\nname: a\nrelations:\n  - id: e1\n---\n', 'x')
    if (missingTo.state !== 'invalid') throw new Error('应 invalid')
    expect(missingTo.errors.join('')).toContain('缺少目标 to')
    const missingType = readCharacterCard('---\nid: a\nname: a\nrelations:\n  - id: e1\n    to: b\n    stages:\n      - since: 1\n---\n', 'x')
    if (missingType.state !== 'invalid') throw new Error('应 invalid')
    expect(missingType.errors.join('')).toContain('缺少类型 type')
  })

  it('关系缺 id 时按序号与目标生成稳定 id', () => {
    const card = registered('---\nid: a\nname: a\nrelations:\n  - to: b\n---\n')
    expect(card.relations[0].id).toBe('e-1-b')
  })

  it('超长 id / name 判 invalid；别名、标签、关系、分期与备注超限截断告警', () => {
    const limits = C().characterGraph
    const longId = 'x'.repeat(limits.maxIdLength + 1)
    const longName = 'n'.repeat(limits.maxNameLength + 1)
    expect(readCharacterCard(`---\nid: ${longId}\n---\n`, 'x').state).toBe('invalid')
    const nameResult = readCharacterCard(`---\nid: a\nname: ${longName}\n---\n`, 'x')
    if (nameResult.state !== 'invalid') throw new Error('应 invalid')
    expect(nameResult.errors.join('')).toContain('name 超过')

    const aliases = Array.from({ length: limits.maxAliases + 1 }, (_, index) => `a${index}`).join(', ')
    const aliasResult = readCharacterCard(`---\nid: a\nname: a\naliases: [${aliases}]\n---\n`, 'x')
    if (aliasResult.state !== 'registered') throw new Error('应 registered')
    expect(aliasResult.card.aliases.length).toBe(limits.maxAliases)
    expect(aliasResult.warnings.join('')).toContain('aliases 超过')

    const tags = Array.from({ length: limits.maxTags + 1 }, (_, index) => `t${index}`).join(', ')
    const tagResult = readCharacterCard(`---\nid: a\nname: a\ntags: [${tags}]\n---\n`, 'x')
    if (tagResult.state !== 'registered') throw new Error('应 registered')
    expect(tagResult.card.tags.length).toBe(limits.maxTags)
    expect(tagResult.warnings.join('')).toContain('tags 超过')

    const relationLines: string[] = []
    for (let index = 0; index < limits.maxRelationsPerCard + 1; index++) {
      relationLines.push(`  - id: e${index}`, `    to: t${index}`)
    }
    const relationResult = readCharacterCard(`---\nid: a\nname: a\nrelations:\n${relationLines.join('\n')}\n---\n`, 'x')
    if (relationResult.state !== 'registered') throw new Error('应 registered')
    expect(relationResult.card.relations.length).toBe(limits.maxRelationsPerCard)
    expect(relationResult.warnings.join('')).toContain('relations 超过')

    const stageLines: string[] = []
    for (let index = 0; index < limits.maxStagesPerRelation + 1; index++) {
      stageLines.push(`      - since: ${index + 1}`, '        type: 阶段')
    }
    const stageResult = readCharacterCard(`---\nid: a\nname: a\nrelations:\n  - id: e1\n    to: b\n    stages:\n${stageLines.join('\n')}\n---\n`, 'x')
    if (stageResult.state !== 'registered') throw new Error('应 registered')
    expect(stageResult.card.relations[0].stages.length).toBe(limits.maxStagesPerRelation)
    expect(stageResult.warnings.join('')).toContain('stages 超过')

    const longNote = '備'.repeat(limits.maxNoteLength + 1)
    const noteResult = readCharacterCard(`---\nid: a\nname: a\nrelations:\n  - id: e1\n    to: b\n    stages:\n      - since: 1\n        type: 恋人\n        note: ${longNote}\n---\n`, 'x')
    if (noteResult.state !== 'registered') throw new Error('应 registered')
    expect(noteResult.card.relations[0].stages[0].note.length).toBe(limits.maxNoteLength)
    expect(noteResult.warnings.join('')).toContain('note 超过')
  })

  it('未知字段静默忽略', () => {
    const card = registered('---\nid: a\nname: a\n未知键: 1\n---\n')
    expect(card.id).toBe('a')
  })
})

describe('性别字段与目录树轻量取样', () => {
  it('解析时去首尾空白；非文本与超长判 invalid', () => {
    expect(registered('---\nid: a\nname: a\ngender: "  女  "\n---\n').gender).toBe('女')
    const nonText = readCharacterCard('---\nid: a\nname: a\ngender: []\n---\n', 'x')
    if (nonText.state !== 'invalid') throw new Error('应 invalid')
    expect(nonText.errors.join('')).toContain('gender 必须是文本')
    const limit = C().characterGraph.maxGenderLength
    const overlong = readCharacterCard(`---\nid: a\nname: a\ngender: ${'x'.repeat(limit + 1)}\n---\n`, 'x')
    if (overlong.state !== 'invalid') throw new Error('应 invalid')
    expect(overlong.errors.join('')).toContain('gender 超过')
    expect(serializeCharacterCardFrontMatter(registered('---\nid: a\nname: a\ngender: 男\n---\n'))).toContain('gender: 男')
  })

  it('readCharacterCardGender：只取标量、坏卡一律空串、超长截断', () => {
    expect(readCharacterCardGender('---\nid: a\nname: a\ngender: 女\n---\n正文')).toBe('女')
    expect(readCharacterCardGender('---\nid: a\nname: a\ngender: "  其他  "\n---\n')).toBe('其他')
    expect(readCharacterCardGender('纯正文')).toBe('')
    expect(readCharacterCardGender('---\nid: a\n')).toBe('')
    expect(readCharacterCardGender('---\nid: [\n---\n')).toBe('')
    expect(readCharacterCardGender('---\n- a\n- b\n---\n')).toBe('')
    expect(readCharacterCardGender('---\nid: a\ngender: []\n---\n')).toBe('')
    const limit = C().characterGraph.maxGenderLength
    expect(readCharacterCardGender(`---\nid: a\ngender: ${'x'.repeat(limit + 5)}\n---\n`)).toHaveLength(limit)
  })
})

describe('normalizeAnchor', () => {
  it('整数章号（含数字字符串）合法；空串归一为 null', () => {
    expect(normalizeAnchor(5)).toBe(5)
    expect(normalizeAnchor('5')).toBe(5)
    expect(normalizeAnchor(' 12 ')).toBe(12)
    expect(normalizeAnchor(null)).toBeNull()
    expect(normalizeAnchor(undefined)).toBeNull()
    expect(normalizeAnchor('')).toBeNull()
    expect(normalizeAnchor('   ')).toBeNull()
  })

  it('非法值返回 undefined（零/负数/小数/超安全整数/非数字文本/非标量）', () => {
    expect(normalizeAnchor(0)).toBeUndefined()
    expect(normalizeAnchor(-3)).toBeUndefined()
    expect(normalizeAnchor(1.5)).toBeUndefined()
    // 超过 Number.MAX_SAFE_INTEGER：读回会被舍入/变字符串，落盘后下次加载失败
    expect(normalizeAnchor('9007199254740993')).toBeUndefined()
    expect(normalizeAnchor(2 ** 53)).toBeUndefined()
    expect(normalizeAnchor('零点')).toBeUndefined()
    expect(normalizeAnchor('2024-05-03')).toBeUndefined()
    expect(normalizeAnchor(true)).toBeUndefined()
    expect(normalizeAnchor({})).toBeUndefined()
    expect(normalizeAnchor(new Date())).toBeUndefined()
  })
})

describe('serializeCharacterCardFrontMatter', () => {
  it('固定键序与围栏形态', () => {
    const card = registered(FULL_CONTENT)
    const output = serializeCharacterCardFrontMatter(card)
    expect(output.startsWith('---\nid: ')).toBe(true)
    expect(output.endsWith('---\n')).toBe(true)
    const order = ['id: ', 'name: ', 'gender: ', 'aliases: ', 'role: ', 'faction: ', 'tags: ', 'layout: ', 'relations:']
    let last = -1
    for (const key of order) {
      const index = output.indexOf(key)
      expect(index).toBeGreaterThan(last)
      last = index
    }
  })

  it('往返等价：序列化再解析得到同一卡片', () => {
    const card = registered(FULL_CONTENT)
    const again = registered(serializeCharacterCardFrontMatter(card), 'x')
    expect(again).toEqual(card)
  })

  it('空可选字段省略（仅 id/name）', () => {
    const output = serializeCharacterCardFrontMatter(defaultCharacterCard('甲'))
    expect(output).toBe('---\nid: 甲\nname: 甲\n---\n')
  })

  it('特殊标量加引号且往返稳定：保留字、含冒号/引号/换行/首尾空白', () => {
    const card = defaultCharacterCard('原名')
    card.name = 'true'
    card.role = 'a: b'
    card.faction = ' 留白 '
    card.aliases = ['带"引号"', '带\n换行']
    const output = serializeCharacterCardFrontMatter(card)
    expect(output).toContain('name: "true"')
    expect(output).toContain('role: "a: b"')
    expect(output).toContain('faction: " 留白 "')
    const again = registered(output, 'x')
    expect(again.name).toBe('true')
    expect(again.role).toBe('a: b')
    expect(again.faction).toBe(' 留白 ')
    expect(again.aliases).toEqual(['带"引号"', '带\n换行'])
  })

  it('数字字符串加引号、章号锚点裸写可回读', () => {
    const card = defaultCharacterCard('a')
    card.aliases = ['123']
    card.relations = [{ id: 'e1', to: 'b', stages: [{ since: 3, until: 9, type: '恋人', note: '' }] }]
    const output = serializeCharacterCardFrontMatter(card)
    expect(output).toContain('aliases: ["123"]')
    expect(output).toContain('since: 3')
    expect(output).toContain('until: 9')
    const again = registered(output, 'x')
    expect(again.aliases).toEqual(['123'])
    expect(again.relations[0].stages[0].since).toBe(3)
  })

  it('分期无 since 时首键为 type', () => {
    const card = defaultCharacterCard('a')
    card.relations = [{ id: 'e1', to: 'b', stages: [{ since: null, until: null, type: '挚友', note: '' }] }]
    const output = serializeCharacterCardFrontMatter(card)
    expect(output).toContain('      - type: 挚友')
  })
})

describe('composeCharacterCardFile', () => {
  it('front matter 与正文之间恒为一个空行，正文原样保留', () => {
    const card = defaultCharacterCard('甲')
    const body = '第一行\n\n第二行'
    const content = composeCharacterCardFile(card, body)
    expect(content.endsWith(`---\n\n${body}`)).toBe(true)
    const parts = splitCharacterCardFile(content)
    expect(parts.body).toBe(body)
  })
})

describe('关系纯函数', () => {
  it('upsert 新增与按 id 替换', () => {
    const card = defaultCharacterCard('a')
    const relation: CharacterRelation = { id: 'e1', to: 'b', stages: [] }
    upsertCharacterRelation(card, relation)
    expect(card.relations).toHaveLength(1)
    upsertCharacterRelation(card, { id: 'e1', to: 'b', stages: [{ since: 1, until: null, type: '恋人', note: '' }] })
    expect(card.relations).toHaveLength(1)
    expect(card.relations[0].stages[0].type).toBe('恋人')
  })

  it('layout / 改名 / 档案补丁', () => {
    const card = defaultCharacterCard('a')
    setCharacterCardLayout(card, { x: 1, y: 2 })
    expect(card.layout).toEqual({ x: 1, y: 2 })
    setCharacterCardLayout(card, null)
    expect(card.layout).toBeNull()
    renameCharacterCard(card, '  新名  ')
    expect(card.name).toBe('新名')
    renameCharacterCard(card, '   ')
    expect(card.name).toBe('新名')
    updateCharacterCardProfile(card, { aliases: ['x'], gender: '女', role: '配角', faction: '乙', tags: ['t'] })
    expect(card.aliases).toEqual(['x'])
    expect(card.gender).toBe('女')
    expect(card.role).toBe('配角')
    expect(card.faction).toBe('乙')
    expect(card.tags).toEqual(['t'])
  })
})

describe('关系 id 与类型词典', () => {
  it('createRelationId 注入随机源可确定、格式稳定', () => {
    const id = createRelationId(() => 0.5)
    expect(id).toMatch(/^e-[0-9a-z]{6}$/)
    expect(createRelationId(() => 0.5)).toBe(id)
    expect(createRelationId(() => 0.25)).not.toBe(id)
  })

  it('对称类型来自 constants.characterGraph.relationTypes', () => {
    expect(isSymmetricRelationType('恋人')).toBe(true)
    expect(isSymmetricRelationType('师徒')).toBe(false)
    expect(isSymmetricRelationType('未知类型')).toBe(false)
    expect(relationTypeNames()).toContain('恋人')
  })
})

describe('stageAt 分期求值', () => {
  const relation = (stages: CharacterRelation['stages']): CharacterRelation => ({ id: 'e1', to: 'b', stages })
  const stage = (since: number | null, type: string, until: number | null = null) => ({ since, until, type, note: '' })

  it('无游标（null）恒 -1', () => {
    expect(stageAt(relation([stage(1, '恋人')]), null)).toBe(-1)
  })

  it('since 含、切换点之后进入下一段', () => {
    const target = relation([stage(1, '恋人'), stage(61, '仇人')])
    expect(stageAt(target, 1)).toBe(0)
    expect(stageAt(target, 60)).toBe(0)
    expect(stageAt(target, 61)).toBe(1)
    expect(stageAt(target, 0)).toBe(-1)
  })

  it('until 含（到该章仍生效）', () => {
    const target = relation([stage(1, '恋人', 10), stage(11, '仇人')])
    expect(stageAt(target, 10)).toBe(0)
    expect(stageAt(target, 11)).toBe(1)
  })

  it('无起点段作基线段；同起点取靠后的段', () => {
    const base = relation([stage(null, '旧识'), stage(61, '仇人')])
    expect(stageAt(base, 1)).toBe(0)
    expect(stageAt(base, 61)).toBe(1)
    const tie = relation([stage(5, '甲'), stage(5, '乙')])
    expect(stageAt(tie, 5)).toBe(1)
  })

  it('无阶段与 until 早于 since 的边界', () => {
    expect(stageAt(relation([]), 3)).toBe(-1)
    const inverted = relation([stage(10, '甲', 5)])
    expect(stageAt(inverted, 7)).toBe(-1)
  })

  it('防御：非规范锚点形态不抛错（解析层已 fail-closed，模型外构造退化处理）', () => {
    const bad = relation([{ since: undefined as unknown as null, until: null, type: '坏段', note: '' }, stage(2, '好段')])
    expect(stageAt(bad, 2)).toBe(1)
    expect(stageAt(bad, 1)).toBe(0)
  })
})

describe('YAML 双引号转义', () => {
  it('escapeYamlDoubleQuoted 只处理反斜杠与双引号', () => {
    expect(escapeYamlDoubleQuoted('a\\b"c')).toBe('a\\\\b\\"c')
  })
})

describe('解析与序列化补口', () => {
  it('空串 id/name 序列化为 ""（defaultCharacterCard("")）', () => {
    const output = serializeCharacterCardFrontMatter(defaultCharacterCard(''))
    expect(output).toContain('id: ""')
    expect(output).toContain('name: ""')
  })

  it('数字标量归并为文本（id/name/aliases 项）', () => {
    const card = registered('---\nid: 1\nname: 123\naliases: [7]\n---\n')
    expect(card.id).toBe('1')
    expect(card.name).toBe('123')
    expect(card.aliases).toEqual(['7'])
  })

  it('aliases 含非文本条目 → invalid', () => {
    const result = readCharacterCard('---\nid: a\nname: a\naliases: [[1]]\n---\n', 'x')
    if (result.state !== 'invalid') throw new Error('应 invalid')
    expect(result.errors.join('')).toContain('aliases 含非文本条目')
  })

  it('关系 id 非文本 / 超长 → invalid', () => {
    const nonText = readCharacterCard('---\nid: a\nname: a\nrelations:\n  - id: []\n    to: b\n---\n', 'x')
    if (nonText.state !== 'invalid') throw new Error('应 invalid')
    expect(nonText.errors.join('')).toContain('id 必须是文本')

    const limits = C().characterGraph
    const longId = 'x'.repeat(limits.maxIdLength + 1)
    const overlong = readCharacterCard(`---\nid: a\nname: a\nrelations:\n  - id: ${longId}\n    to: b\n---\n`, 'x')
    if (overlong.state !== 'invalid') throw new Error('应 invalid')
    expect(overlong.errors.join('')).toContain('id 超过')
  })

  it('分期段非映射 / note 非文本 → invalid', () => {
    const notMap = readCharacterCard('---\nid: a\nname: a\nrelations:\n  - id: e1\n    to: b\n    stages:\n      - 1\n---\n', 'x')
    if (notMap.state !== 'invalid') throw new Error('应 invalid')
    expect(notMap.errors.join('')).toContain('必须是映射')

    const badNote = readCharacterCard('---\nid: a\nname: a\nrelations:\n  - id: e1\n    to: b\n    stages:\n      - since: 1\n        type: 恋人\n        note: {}\n---\n', 'x')
    if (badNote.state !== 'invalid') throw new Error('应 invalid')
    expect(badNote.errors.join('')).toContain('note 必须是文本')
  })
})

describe('bodyDigestOf 正文摘要', () => {
  it('取首个非空行（跳过空行/空白行与 CRLF）', () => {
    expect(bodyDigestOf('')).toBe('')
    expect(bodyDigestOf('\n\n   \n')).toBe('')
    expect(bodyDigestOf('\n\n  第二行才是首行\n第三行')).toBe('第二行才是首行')
    expect(bodyDigestOf('第一行\r\n第二行')).toBe('第一行')
  })

  it('去 Markdown 标题前缀并压缩空白', () => {
    expect(bodyDigestOf('# 陆沉\n正文')).toBe('陆沉')
    expect(bodyDigestOf('### 标题   带   多空格')).toBe('标题 带 多空格')
  })

  it('超长按 constants.characterGraph.bodyDigestLength 截断加省略号', () => {
    const limit = C().characterGraph.bodyDigestLength
    const filler = '甲'.repeat(limit)
    expect(bodyDigestOf(filler)).toBe(filler)
    expect(bodyDigestOf(`${filler}乙`)).toBe(`${filler}…`)
  })
})

describe('stageAt 防御补口', () => {
  function relationOf(stages: Array<{ since: unknown; until: unknown; type: string; note: string }>): CharacterRelation {
    return { id: 'e1', to: 'b', stages: stages as unknown as CharacterRelation['stages'] }
  }
  const stage = (since: unknown, type: string, until: unknown = null) => ({ since, until, type, note: '' })

  it('锚点形态非法的段按「无锚点」退化处理，不抛错', () => {
    expect(stageAt(relationOf([stage({}, '坏段')]), 3)).toBe(0)
    const mixed = relationOf([stage({}, '坏段'), stage(2, '好段')])
    expect(stageAt(mixed, 2)).toBe(1)
  })
})
