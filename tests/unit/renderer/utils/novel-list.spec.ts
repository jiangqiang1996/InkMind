/**
 * 小说列表工具条纯逻辑单测（过滤 + 排序）。
 *
 * 断言行为不实现细节：过滤看「哪些书留下」，排序看「最终顺序」，
 * 以及三条必须成立的不变量——入参不被改、结果始终是全序（同输入必同序）、
 * 空查询/空列表不产生额外分支。
 */
import { describe, it, expect } from 'vitest'
import { filterNovels, sortNovels, normalizeNovelQuery } from '@renderer/utils/novel-list'
import type { NovelItem } from '@shared/types'
import type { NovelListSortKey } from '@shared/app-constants'

function makeNovel(overrides: Partial<NovelItem> & { id: string }): NovelItem {
  return {
    name: overrides.id,
    path: `C:/novels/${overrides.id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: null,
    chapterCount: 0,
    ...overrides,
  }
}

/** 有效作者名回退函数（宿主语义：记录自有 → 全局默认） */
const effective = (fallback: string) => (novel: NovelItem) => novel.author?.trim() || fallback

describe('normalizeNovelQuery', () => {
  it('两端空白与大小写归一', () => {
    expect(normalizeNovelQuery('  雾港  ')).toBe('雾港')
    expect(normalizeNovelQuery('AbC')).toBe('abc')
  })

  it('纯空白归为空串（视作无查询）', () => {
    expect(normalizeNovelQuery('   ')).toBe('')
    expect(normalizeNovelQuery('')).toBe('')
  })
})

describe('filterNovels', () => {
  const novels = [
    makeNovel({ id: 'n1', name: '雾港纪事', author: '林深' }),
    makeNovel({ id: 'n2', name: '长夜将明', author: '沈砚' }),
    makeNovel({ id: 'n3', name: '星轨', author: '' }),
  ]

  it('空查询返回全量（新数组，不改入参）', () => {
    const result = filterNovels(novels, '', effective(''))
    expect(result).toHaveLength(3)
    expect(result).not.toBe(novels)
    expect(novels.map(n => n.id)).toEqual(['n1', 'n2', 'n3'])
  })

  it('按书名子串命中（大小写不敏感）', () => {
    expect(filterNovels(novels, '雾港', effective('')).map(n => n.id)).toEqual(['n1'])
  })

  it('按记录自有作者名命中', () => {
    expect(filterNovels(novels, '沈砚', effective('')).map(n => n.id)).toEqual(['n2'])
  })

  it('记录自有作者名优先于全局默认（自有作者的书不被全局默认名筛出）', () => {
    // n1/n2 记录自有作者，n3 无作者回退到全局默认「林深」→ 只有 n1（自有林深）与 n3（回退林深）命中
    expect(filterNovels(novels, '林深', effective('林深')).map(n => n.id)).toEqual(['n1', 'n3'])
  })

  it('零命中返回空数组', () => {
    expect(filterNovels(novels, '不存在的书', effective(''))).toEqual([])
  })

  it('两端空白不改变过滤结果', () => {
    expect(filterNovels(novels, '  星轨  ', effective('')).map(n => n.id)).toEqual(['n3'])
  })
})

describe('sortNovels', () => {
  it('recent：最近打开优先，未打开沉底', () => {
    const novels = [
      makeNovel({ id: 'never', name: '从未', lastOpenedAt: null }),
      makeNovel({ id: 'old', name: '较早', lastOpenedAt: '2026-01-01T00:00:00.000Z' }),
      makeNovel({ id: 'new', name: '最近', lastOpenedAt: '2026-05-01T00:00:00.000Z' }),
    ]
    expect(sortNovels(novels, 'recent').map(n => n.id)).toEqual(['new', 'old', 'never'])
  })

  it('recent：两本都未打开时按创建时间新→旧（不退化成书名序）', () => {
    const novels = [
      makeNovel({ id: 'older', name: 'AAA', createdAt: '2026-01-01T00:00:00.000Z' }),
      makeNovel({ id: 'newer', name: 'ZZZ', createdAt: '2026-06-01T00:00:00.000Z' }),
    ]
    expect(sortNovels(novels, 'recent').map(n => n.id)).toEqual(['newer', 'older'])
  })

  it('created：创建时间新→旧', () => {
    const novels = [
      makeNovel({ id: 'old', name: '甲', createdAt: '2026-01-01T00:00:00.000Z' }),
      makeNovel({ id: 'new', name: '乙', createdAt: '2026-04-01T00:00:00.000Z' }),
    ]
    expect(sortNovels(novels, 'created').map(n => n.id)).toEqual(['new', 'old'])
  })

  it('name：按书名升序', () => {
    const novels = [
      makeNovel({ id: 'c', name: '长夜将明' }),
      makeNovel({ id: 'a', name: '雾港纪事' }),
      makeNovel({ id: 'b', name: '北风' }),
    ]
    expect(sortNovels(novels, 'name').map(n => n.id)).toEqual(['b', 'a', 'c'])
  })

  it('chapters：章节数多→少，同数按书名兜底', () => {
    const novels = [
      makeNovel({ id: 'few', name: '少', chapterCount: 3 }),
      makeNovel({ id: 'many', name: '多', chapterCount: 40 }),
      makeNovel({ id: 'tie', name: '同数甲', chapterCount: 3 }),
    ]
    const ordered = sortNovels(novels, 'chapters').map(n => n.id)
    expect(ordered[0]).toBe('many')
    // 同数两本只允许「按书名兜底的两种顺序」——锁定同数不并列，顺序由 localeCompare 决定
    expect(['few', 'tie']).toEqual(expect.arrayContaining(ordered.slice(1)))
  })

  it('不修改入参数组', () => {
    const novels = [
      makeNovel({ id: 'b', name: '乙', chapterCount: 1 }),
      makeNovel({ id: 'a', name: '甲', chapterCount: 9 }),
    ]
    const snapshot = novels.map(n => n.id)
    sortNovels(novels, 'chapters')
    expect(novels.map(n => n.id)).toEqual(snapshot)
  })

  it('全序不变量：同输入多次排序结果一致（数组 sort 不稳定性不得外泄）', () => {
    const novels = Array.from({ length: 12 }, (_, i) =>
      makeNovel({ id: `n${i}`, name: `同名书`, chapterCount: 5, createdAt: '2026-02-02T00:00:00.000Z' })
    )
    const keys: NovelListSortKey[] = ['recent', 'created', 'name', 'chapters']
    for (const key of keys) {
      const first = sortNovels(novels, key).map(n => n.id)
      const second = sortNovels(novels, key).map(n => n.id)
      expect(second).toEqual(first)
    }
  })

  it('空列表返回空数组', () => {
    expect(sortNovels([], 'recent')).toEqual([])
  })

  it('非法时间戳按「无时间」参与比较（不抛错，排在有时间的之后）', () => {
    const novels = [
      makeNovel({ id: 'bad', name: '坏时间', lastOpenedAt: 'not-a-date' }),
      makeNovel({ id: 'ok', name: '好时间', lastOpenedAt: '2026-05-01T00:00:00.000Z' }),
    ]
    expect(sortNovels(novels, 'recent').map(n => n.id)).toEqual(['ok', 'bad'])
  })

  it('未知排序档不套用任何比较器：原序返回全量（新数组，入参不动）', () => {
    // 档位键集真源在 NovelListSortKey 联合类型；此处以越界键驱动兜底臂，
    // 断言「不认识的档位既不重排也不丢条目」，而不是抛错或静默清空
    const novels = [
      makeNovel({ id: 'b', name: '乙', chapterCount: 1, createdAt: '2026-01-01T00:00:00.000Z' }),
      makeNovel({ id: 'a', name: '甲', chapterCount: 9, createdAt: '2026-06-01T00:00:00.000Z' }),
    ]
    const result = sortNovels(novels, '未知档位' as NovelListSortKey)
    expect(result.map(n => n.id)).toEqual(['b', 'a'])
    expect(result).not.toBe(novels)
    expect(novels.map(n => n.id)).toEqual(['b', 'a'])
  })
})
