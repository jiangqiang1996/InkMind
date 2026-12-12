// 时间轴 JSON 格式（shared/timeline-format）：解析/校验/序列化/锚点与刻度纯函数。
// 模型：一份事件清单 + 两个视图——章节视图（chapter=按章号，每章一格）、编年视图
// （time=按自定义时间刻度，marks 即轴，自由文本适配任意纪年）；条目可同时带两族锚点
// （倒叙叙述即双锚条目），视图只是读法。
import { describe, it, expect } from 'vitest'
import { C } from '@shared/app-config'
import {
  clearChapterAnchor,
  clearTimeAnchor,
  countPendingItems,
  createTimelineDocument,
  createTimelineItem,
  createTimelineMark,
  isPositioned,
  itemSlotSpan,
  itemSpanLabel,
  markIndexOf,
  moveMark,
  nextItemId,
  nextMarkId,
  parseTimeline,
  removeMark,
  resolveTimelineView,
  serializeTimeline,
  validateItemAnchors,
  type TimelineDocument,
  type TimelineItem,
} from '@shared/timeline-format'

function item(patch: Partial<TimelineItem>): TimelineItem {
  return { ...createTimelineItem('事件'), id: 'e1', ...patch }
}

function doc(patch: Partial<TimelineDocument>): TimelineDocument {
  return { ...createTimelineDocument('chapter'), ...patch }
}

const MARKS = [
  { id: 'm1', label: '天启元年' },
  { id: 'm2', label: '天启三年' },
  { id: 'm3', label: '天启五年' },
]

describe('create 与编号', () => {
  it('createTimelineItem 全空锚点；createTimelineMark 只有标签', () => {
    expect(createTimelineItem()).toEqual({ id: '', title: '新事件', time: '', summary: '', chapter: null, endChapter: null, from: null, to: null })
    expect(createTimelineMark('天启元年')).toEqual({ id: '', label: '天启元年' })
  })

  it('nextItemId / nextMarkId 跳过已用编号', () => {
    expect(nextItemId([])).toBe('e1')
    expect(nextItemId([item({ id: 'e1' })])).toBe('e2')
    expect(nextItemId([item({ id: 'e2' }), item({ id: 'e3' })])).toBe('e4')
    expect(nextMarkId([])).toBe('m1')
    expect(nextMarkId([{ id: 'm1', label: 'a' }])).toBe('m2')
  })

  it('markIndexOf：命中下标、未命中与 null 返回 -1', () => {
    expect(markIndexOf(MARKS, 'm2')).toBe(1)
    expect(markIndexOf(MARKS, 'm9')).toBe(-1)
    expect(markIndexOf(MARKS, null)).toBe(-1)
  })
})

describe('锚点判定与统计', () => {
  it('isPositioned 按视图判定（编年视图看 from 是否命中刻度）', () => {
    expect(isPositioned(item({ chapter: 3 }), 'chapter', MARKS)).toBe(true)
    expect(isPositioned(item({ chapter: 3 }), 'time', MARKS)).toBe(false)
    expect(isPositioned(item({ from: 'm1' }), 'time', MARKS)).toBe(true)
    expect(isPositioned(item({ from: 'm9' }), 'time', MARKS)).toBe(false)
    expect(isPositioned(item({}), 'chapter', MARKS)).toBe(false)
  })

  it('countPendingItems 按视图口径（该视图缺锚点者计数）', () => {
    const document = doc({
      marks: MARKS.map(mark => ({ ...mark })),
      items: [item({ id: 'e1', chapter: 3 }), item({ id: 'e2', chapter: 9, endChapter: 12 }), item({ id: 'e3', from: 'm1' })],
    })
    expect(countPendingItems(document, 'chapter')).toBe(1)
    expect(countPendingItems(document, 'time')).toBe(2)
  })

  it('双锚条目（倒叙叙述）：两族锚点并存，两个视图各自定位', () => {
    const dual = item({ id: 'e1', chapter: 30, from: 'm1' })
    expect(isPositioned(dual, 'chapter', MARKS)).toBe(true)
    expect(isPositioned(dual, 'time', MARKS)).toBe(true)
    expect(itemSlotSpan(dual, 'chapter', MARKS)).toEqual({ start: 29, end: 29 })
    expect(itemSlotSpan(dual, 'time', MARKS)).toEqual({ start: 0, end: 0 })
    expect(itemSpanLabel(dual, 'chapter', MARKS)).toBe('第30章')
    expect(itemSpanLabel(dual, 'time', MARKS)).toBe('天启元年')
  })

  it('resolveTimelineView：偏好优先，其次文件提示，提示空转时取另一视图', () => {
    const chapterDoc = doc({ items: [item({ id: 'e1', chapter: 3 })] })
    expect(resolveTimelineView(chapterDoc)).toBe('chapter')
    expect(resolveTimelineView(chapterDoc, 'time')).toBe('time')
    // 提示是 time 但条目只有章号锚点 → 取章节视图（提示不空转）
    const timeHint = doc({ axis: 'time', items: [item({ id: 'e1', chapter: 3 })] })
    expect(resolveTimelineView(timeHint)).toBe('chapter')
    // 提示是 chapter 但条目只有刻度锚点 → 取编年视图
    const chapterHint = doc({ axis: 'chapter', items: [item({ id: 'e1', from: 'm1' })], marks: MARKS.map(mark => ({ ...mark })) })
    expect(resolveTimelineView(chapterHint)).toBe('time')
    // 两族都有定位条目 → 听提示
    const dual = doc({ axis: 'time', items: [item({ id: 'e1', chapter: 3, from: 'm1' })], marks: MARKS.map(mark => ({ ...mark })) })
    expect(resolveTimelineView(dual)).toBe('time')
    // 两条都定位不了 → 听提示
    expect(resolveTimelineView(doc({ axis: 'time' }))).toBe('time')
  })

  it('itemSlotSpan：章节视图与编年视图都归一到 0 起闭区间', () => {
    expect(itemSlotSpan(item({ chapter: 3 }), 'chapter', MARKS)).toEqual({ start: 2, end: 2 })
    expect(itemSlotSpan(item({ chapter: 3, endChapter: 5 }), 'chapter', MARKS)).toEqual({ start: 2, end: 4 })
    expect(itemSlotSpan(item({}), 'chapter', MARKS)).toBeNull()
    expect(itemSlotSpan(item({ from: 'm1' }), 'time', MARKS)).toEqual({ start: 0, end: 0 })
    expect(itemSlotSpan(item({ from: 'm1', to: 'm3' }), 'time', MARKS)).toEqual({ start: 0, end: 2 })
    expect(itemSlotSpan(item({ from: 'm9' }), 'time', MARKS)).toBeNull()
    // 手改模型里 to 早于 from：按起点收口
    expect(itemSlotSpan(item({ from: 'm3', to: 'm1' }), 'time', MARKS)).toEqual({ start: 2, end: 2 })
  })

  it('itemSpanLabel：单点/范围/未定位（两种轴）', () => {
    expect(itemSpanLabel(item({ chapter: 3 }), 'chapter', MARKS)).toBe('第3章')
    expect(itemSpanLabel(item({ chapter: 3, endChapter: 5 }), 'chapter', MARKS)).toBe('第3–5章')
    expect(itemSpanLabel(item({}), 'chapter', MARKS)).toBe('未定位')
    expect(itemSpanLabel(item({ from: 'm1' }), 'time', MARKS)).toBe('天启元年')
    expect(itemSpanLabel(item({ from: 'm1', to: 'm3' }), 'time', MARKS)).toBe('天启元年 ~ 天启五年')
    expect(itemSpanLabel(item({}), 'time', MARKS)).toBe('未定位')
  })

  it('clearChapterAnchor / clearTimeAnchor 只清对应族字段', () => {
    const both = item({ chapter: 3, endChapter: 5, from: 'm1', to: 'm2' })
    clearChapterAnchor(both)
    expect(both.chapter).toBeNull()
    expect(both.endChapter).toBeNull()
    expect(both.from).toBe('m1')
    clearTimeAnchor(both)
    expect(both.from).toBeNull()
    expect(both.to).toBeNull()
  })
})

describe('刻度管理', () => {
  it('moveMark 上下移动、越界无操作', () => {
    const document = createTimelineDocument('time')
    document.marks = MARKS.map(mark => ({ ...mark }))
    expect(moveMark(document, 'm1', -1)).toBe(false)
    expect(moveMark(document, 'm3', 1)).toBe(false)
    expect(moveMark(document, 'm9', 1)).toBe(false)
    expect(moveMark(document, 'm1', 2)).toBe(true)
    expect(document.marks.map(mark => mark.id)).toEqual(['m2', 'm3', 'm1'])
  })

  it('removeMark 清空引用它的锚点（from 被删则 to 一并清空；to 被删只清 to）', () => {
    const document = createTimelineDocument('time')
    document.marks = MARKS.map(mark => ({ ...mark }))
    document.items = [
      item({ id: 'e1', from: 'm1', to: 'm3' }),
      item({ id: 'e2', from: 'm2', to: 'm3' }),
      item({ id: 'e3', from: 'm1' }),
    ]
    expect(removeMark(document, 'm9')).toBe(false)
    expect(removeMark(document, 'm3')).toBe(true)
    expect(document.marks.map(mark => mark.id)).toEqual(['m1', 'm2'])
    expect(document.items[0].to).toBeNull()
    expect(document.items[0].from).toBe('m1')
    expect(document.items[1].to).toBeNull()
    expect(removeMark(document, 'm1')).toBe(true)
    expect(document.items[0].from).toBeNull()
    expect(document.items[0].to).toBeNull()
    expect(document.items[2].from).toBeNull()
  })
})

describe('parseTimeline', () => {
  it('合法文档解析为规范化模型（刻度 + 两族锚点并存 + 补 id）', () => {
    const content = JSON.stringify({
      version: 1,
      axis: 'time',
      marks: [{ label: '天启元年' }, { id: 'm3', label: '天启五年' }],
      items: [
        { id: 'e1', title: '登基', time: '卯时', from: 'm1', summary: '摘要' },
        { title: '无 id 项', chapter: 3, endChapter: 5 },
      ],
    })
    const result = parseTimeline(content)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.doc.axis).toBe('time')
      expect(result.doc.marks).toEqual([{ id: 'm1', label: '天启元年' }, { id: 'm3', label: '天启五年' }])
      expect(result.doc.items[0]).toEqual({
        id: 'e1', title: '登基', time: '卯时', summary: '摘要', chapter: null, endChapter: null, from: 'm1', to: null,
      })
      expect(result.doc.items[1].id).toBe('e2')
      expect(result.doc.items[1].endChapter).toBe(5)
      expect(result.doc.items[1].from).toBeNull()
    }
  })

  it('JSON 语法错误与根形态错误', () => {
    const broken = parseTimeline('{')
    expect(broken.ok).toBe(false)
    if (!broken.ok) expect(broken.errors[0]).toContain('JSON 语法错误')
    expect(parseTimeline('[1]')).toEqual({ ok: false, errors: ['根必须是 JSON 对象'] })
  })

  it('version/axis/marks/items 顶层错误', () => {
    const result = parseTimeline('{"axis":"week","marks":3,"items":{}}')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain('version 必须为 1')
      expect(result.errors).toContain('axis 必须为 "chapter" 或 "time"')
      expect(result.errors).toContain('marks 必须是数组')
      expect(result.errors).toContain('items 必须是数组')
    }
  })

  it('marks 缺省即空数组（章节视图文件不写 marks）', () => {
    const result = parseTimeline('{"version":1,"axis":"chapter","items":[]}')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.doc.marks).toEqual([])
  })

  it('双锚条目（倒叙叙述）解析与序列化往返：两族锚点都在', () => {
    const content = JSON.stringify({
      version: 1,
      axis: 'chapter',
      marks: [{ id: 'm1', label: '洪武元年' }],
      items: [{ id: 'e1', title: '灭门之夜', chapter: 30, from: 'm1' }],
    })
    const result = parseTimeline(content)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.doc.items[0].chapter).toBe(30)
    expect(result.doc.items[0].from).toBe('m1')
    const text = serializeTimeline(result.doc)
    expect(text).toContain('"chapter": 30')
    expect(text).toContain('"from": "m1"')
    const reparsed = parseTimeline(text)
    expect(reparsed.ok).toBe(true)
    if (reparsed.ok) expect(serializeTimeline(reparsed.doc)).toBe(text)
  })

  it('刻度逐项校验（对象/id/label/重复）', () => {
    const result = parseTimeline(JSON.stringify({
      version: 1,
      axis: 'time',
      marks: [1, { id: 5, label: 'x' }, { id: '  ', label: 'x' }, { id: 'm4', label: '  ' }, { id: 'dup', label: 'a' }, { id: 'dup', label: 'b' }],
      items: [],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain('第 1 个刻度：必须是对象')
      expect(result.errors).toContain('第 2 个刻度：id 必须是非空字符串')
      expect(result.errors).toContain('第 3 个刻度：id 必须是非空字符串')
      expect(result.errors).toContain('第 4 个刻度：label 必须是非空文本')
      expect(result.errors).toContain('第 6 个刻度：id「dup」与其他刻度重复')
    }
  })

  it('项字段逐项校验（id/title/time/summary/chapter/endChapter）', () => {
    const result = parseTimeline(JSON.stringify({
      version: 1,
      axis: 'chapter',
      items: [
        1,
        { id: 5, title: 'x' },
        { id: '  ', title: 'x' },
        { title: 3, time: 4, summary: 5 },
        { title: 'x', chapter: 0 },
        { title: 'x', chapter: 2.5 },
      ],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain('第 1 项：必须是对象')
      expect(result.errors).toContain('第 2 项：id 必须是非空字符串')
      expect(result.errors).toContain('第 3 项：id 必须是非空字符串')
      expect(result.errors).toContain('第 4 项：title 必须是字符串')
      expect(result.errors).toContain('第 4 项：time 必须是字符串')
      expect(result.errors).toContain('第 4 项：summary 必须是字符串')
      expect(result.errors).toContain('第 5 项：chapter 必须是 1 起的整数')
      expect(result.errors).toContain('第 6 项：chapter 必须是 1 起的整数')
    }
  })

  it('endChapter 逐项校验（缺 chapter / 非整数 / 小于 chapter）', () => {
    const result = parseTimeline(JSON.stringify({
      version: 1,
      axis: 'chapter',
      items: [
        { title: 'x', endChapter: 3 },
        { title: 'x', chapter: 5, endChapter: 0 },
        { title: 'x', chapter: 5, endChapter: 3 },
      ],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain('第 1 项：endChapter 需要同时提供 chapter')
      expect(result.errors).toContain('第 2 项：endChapter 必须是 1 起的整数')
      expect(result.errors).toContain('第 3 项：endChapter 不能小于 chapter')
    }
  })

  it('endChapter 等于 chapter 归一为 null；大于则保留', () => {
    const equal = parseTimeline('{"version":1,"axis":"chapter","items":[{"id":"a","title":"x","chapter":5,"endChapter":5}]}')
    expect(equal.ok).toBe(true)
    if (equal.ok) expect(equal.doc.items[0].endChapter).toBeNull()
    const range = parseTimeline('{"version":1,"axis":"chapter","items":[{"id":"a","title":"x","chapter":5,"endChapter":7}]}')
    if (range.ok) expect(range.doc.items[0].endChapter).toBe(7)
  })

  it('from/to 引用复核（形态/悬空/配套/顺序）', () => {
    const result = parseTimeline(JSON.stringify({
      version: 1,
      axis: 'time',
      marks: [{ id: 'm1', label: '甲' }, { id: 'm2', label: '乙' }],
      items: [
        { title: 'x', from: 5 },
        { title: 'x', from: '  ' },
        { title: 'x', from: 'm9' },
        { title: 'x', to: 'm1' },
        { title: 'x', from: 'm1', to: 7 },
        { title: 'x', from: 'm2', to: 'm1' },
      ],
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain('第 1 项：from 必须是刻度 id（非空字符串）')
      expect(result.errors).toContain('第 2 项：from 必须是刻度 id（非空字符串）')
      expect(result.errors).toContain('第 3 项：from 指向不存在的刻度「m9」')
      expect(result.errors).toContain('第 4 项：to 需要同时提供 from')
      expect(result.errors).toContain('第 5 项：to 必须是刻度 id（非空字符串）')
      expect(result.errors).toContain('第 6 项：to 的位置不能早于 from')
    }
  })

  it('to 等于 from 归一为 null；to 命中刻度且靠后保留', () => {
    const equal = parseTimeline('{"version":1,"axis":"time","marks":[{"id":"m1","label":"甲"}],"items":[{"id":"a","title":"x","from":"m1","to":"m1"}]}')
    expect(equal.ok).toBe(true)
    if (equal.ok) expect(equal.doc.items[0].to).toBeNull()
    const range = parseTimeline('{"version":1,"axis":"time","marks":[{"id":"m1","label":"甲"},{"id":"m2","label":"乙"}],"items":[{"id":"a","title":"x","from":"m1","to":"m2"}]}')
    if (range.ok) expect(range.doc.items[0].to).toBe('m2')
  })

  it('缺 id 自动补号跳过已用编号；显式 id 重复报错', () => {
    const result = parseTimeline('{"version":1,"axis":"chapter","items":[{"id":"e1","title":"a"},{"title":"b"},{"title":"c"}]}')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.doc.items.map(entry => entry.id)).toEqual(['e1', 'e2', 'e3'])
    const duplicated = parseTimeline('{"version":1,"axis":"chapter","items":[{"id":"x","title":"a"},{"id":"x","title":"b"}]}')
    expect(duplicated.ok).toBe(false)
    if (!duplicated.ok) expect(duplicated.errors).toContain('第 2 项：id「x」与其他项重复')
  })

  it('items / marks 数量上限（constants.timeline）', () => {
    const limits = C().timeline
    const items = Array.from({ length: limits.maxItems + 1 }, (_value, index) => ({ id: `e${index}`, title: 'x' }))
    const tooManyItems = parseTimeline(JSON.stringify({ version: 1, axis: 'chapter', items }))
    expect(tooManyItems.ok).toBe(false)
    if (!tooManyItems.ok) expect(tooManyItems.errors).toContain(`items 超过 ${limits.maxItems} 条上限`)
    const marks = Array.from({ length: limits.maxMarks + 1 }, (_value, index) => ({ id: `m${index}`, label: 'x' }))
    const tooManyMarks = parseTimeline(JSON.stringify({ version: 1, axis: 'time', marks, items: [] }))
    expect(tooManyMarks.ok).toBe(false)
    if (!tooManyMarks.ok) expect(tooManyMarks.errors).toContain(`marks 超过 ${limits.maxMarks} 条上限`)
  })

  it('错误清单截断上限（最多 8 条）', () => {
    const items = Array.from({ length: 12 }, (_value, index) => ({ id: 'e1', title: index }))
    const result = parseTimeline(JSON.stringify({ version: 1, axis: 'chapter', items }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors).toHaveLength(8)
  })

  it('validateItemAnchors 可独立调用（读侧复核的单一真源）', () => {
    const items = [item({ id: 'e1', from: 'missing' })]
    const errors: string[] = []
    validateItemAnchors(items, MARKS, errors)
    expect(errors).toEqual(['第 1 项：from 指向不存在的刻度「missing」'])
  })
})

describe('serializeTimeline', () => {
  it('固定键序；空字段省略；marks 为空省略；往返稳定', () => {
    const document = doc({
      items: [
        item({ id: 'e1', title: '登基', time: '卯时', chapter: 3, endChapter: 5, summary: '摘要' }),
        item({ id: 'e2', title: '未定位' }),
      ],
    })
    const text = serializeTimeline(document)
    expect(text).toBe([
      '{',
      '  "version": 1,',
      '  "axis": "chapter",',
      '  "items": [',
      '    {',
      '      "id": "e1",',
      '      "title": "登基",',
      '      "time": "卯时",',
      '      "chapter": 3,',
      '      "endChapter": 5,',
      '      "summary": "摘要"',
      '    },',
      '    {',
      '      "id": "e2",',
      '      "title": "未定位"',
      '    }',
      '  ]',
      '}',
      '',
    ].join('\n'))
    const reparsed = parseTimeline(text)
    expect(reparsed.ok).toBe(true)
    if (reparsed.ok) expect(serializeTimeline(reparsed.doc)).toBe(text)
  })

  it('编年视图：marks 全量序列化（id → label 键序），from/to 在 summary 之前', () => {
    const document = doc({
      axis: 'time',
      marks: MARKS.map(mark => ({ ...mark })),
      items: [item({ id: 'e1', title: '结盟', from: 'm1', to: 'm2', summary: '摘要' })],
    })
    const text = serializeTimeline(document)
    expect(text).toContain('"axis": "time"')
    expect(text).toContain('"marks": [')
    expect(text.indexOf('"id": "m1"')).toBeLessThan(text.indexOf('"label": "天启元年"'))
    expect(text.indexOf('"title": "结盟"')).toBeLessThan(text.indexOf('"from": "m1"'))
    expect(text.indexOf('"from": "m1"')).toBeLessThan(text.indexOf('"to": "m2"'))
    expect(text.indexOf('"to": "m2"')).toBeLessThan(text.indexOf('"summary": "摘要"'))
    const reparsed = parseTimeline(text)
    expect(reparsed.ok).toBe(true)
    if (reparsed.ok) expect(serializeTimeline(reparsed.doc)).toBe(text)
  })

  it('空文档仅 version/axis/items', () => {
    expect(serializeTimeline(createTimelineDocument('time'))).toBe('{\n  "version": 1,\n  "axis": "time",\n  "items": []\n}\n')
  })
})
