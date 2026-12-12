/**
 * 小说列表工具条纯逻辑（过滤 + 排序）：宿主 NovelListToolbar 与单测共用同一实现，
 * 保证「界面上看到的顺序」与「被断言的顺序」不存在第二份口径。
 *
 * 排序稳定性：所有档位都以书名（zh-CN 本地化比较，nullish 排末）作为末位 tie-breaker，
 * 保证同一批数据在任何档位下渲染顺序唯一（数组 sort 不稳定会随数据量变化抖动，
 * 用户会看到「点一次排序条目跳位」的假象）。
 */
import type { NovelItem } from '@shared/types'
import type { NovelListSortKey } from '@shared/app-constants'

/** 过滤用的小写查询串（空白视作无查询） */
export function normalizeNovelQuery(query: string): string {
  return query.trim().toLowerCase()
}

/**
 * 按书名或作者名过滤小说（大小写不敏感；查询串两端空白忽略）。
 * 匹配任一即命中：作者名回退值（全局默认作者名）由宿主传入 effectiveAuthor 的等价输入，
 * 这里只对记录自有 author 与 name 做匹配，全局默认名的命中交由宿主把 effectiveAuthor 传进 matches。
 */
export function filterNovels(
  novels: readonly NovelItem[],
  query: string,
  effectiveAuthor: (novel: NovelItem) => string
): NovelItem[] {
  const needle = normalizeNovelQuery(query)
  if (!needle) return [...novels]
  return novels.filter(novel => {
    const haystacks = [novel.name, novel.author ?? '', effectiveAuthor(novel)]
    return haystacks.some(value => value.toLowerCase().includes(needle))
  })
}

/** 时间戳取值（缺失/null/不可解析按 0 参与比较，保证「无时间」的书排在有时间的之后） */
function timeValue(value: string | null | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}

/** 书名比较（zh-CN 本地化；相同时以原始名兜底，确保全序） */
function compareName(a: NovelItem, b: NovelItem): number {
  const byLocale = a.name.localeCompare(b.name, 'zh-CN')
  return byLocale !== 0 ? byLocale : a.name.localeCompare(b.name)
}

/**
 * 排序小说。recent = 最近打开优先（从未打开沉底，同档内按创建时间新的在前）；
 * created = 创建时间新→旧；name = 书名升序；chapters = 章节数多→少。
 * 入参不被修改（返回新数组）。
 */
export function sortNovels(novels: readonly NovelItem[], key: NovelListSortKey): NovelItem[] {
  const list = [...novels]
  switch (key) {
    case 'created':
      list.sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt) || compareName(a, b))
      return list
    case 'name':
      list.sort(compareName)
      return list
    case 'chapters':
      list.sort((a, b) => (b.chapterCount ?? 0) - (a.chapterCount ?? 0) || compareName(a, b))
      return list
    case 'recent':
      list.sort((a, b) => {
        const byOpened = timeValue(b.lastOpenedAt) - timeValue(a.lastOpenedAt)
        if (byOpened !== 0) return byOpened
        // 两本都未打开（时间戳同为 0）：按创建时间新的在前，避免「最近打开」档在首启退化成创建序
        const byCreated = timeValue(b.createdAt) - timeValue(a.createdAt)
        return byCreated !== 0 ? byCreated : compareName(a, b)
      })
      return list
    default:
      return list
  }
}
