/**
 * truncatePath（复制路径子菜单值列截断）补充单测：
 * - 中部省略契约：头部根段与末段（文件名）恒完整，省略号只折叠中间目录段
 * - 末段+头部超限时退化为 truncateTail 尾部窗口（仍保尾）
 * - max 非法（配置快照陈旧/缺失）原样返回，不产出「全值加省略号」异常形态
 * - 截断点代理对安全
 */
import { describe, it, expect } from 'vitest'
import { truncatePath } from '@renderer/utils/text-truncate'

// 孤立代理项探测（高位代理后未跟低位代理，或低位代理前无高位代理）：截断点落在代理对中间会产出替换字符
const BROKEN_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const LONG_FILE = '一个用于验证超长路径预览头部省略号且保留文件名尾部的章节.md'

describe('truncatePath', () => {
  it('不超长原样返回：恰好等于上限不截断、空串原样', () => {
    expect(truncatePath('正文/源章.txt', 40)).toBe('正文/源章.txt')
    expect(truncatePath('正文/源章.txt', 11)).toBe('正文/源章.txt')
    expect(truncatePath('', 40)).toBe('')
  })

  it('超长中部省略：头部根段与末段完整，省略号在中间（posix 分隔符）', () => {
    const value = `资料库/超长名称验证目录/${LONG_FILE}`
    const result = truncatePath(value, 40)
    expect(result.startsWith('资料库/')).toBe(true)
    expect(result.endsWith(LONG_FILE)).toBe(true)
    expect(result).toContain('…')
    expect(result.length).toBeLessThanOrEqual(40)
    // 省略号只出现一次且不在首尾（头部/末段未被截断）
    expect(result.indexOf('…')).toBe('资料库/'.length)
  })

  it('超长中部省略：win32 盘符头部与文件名尾部完整', () => {
    const value = 'C:\\Users\\test\\Documents\\示例\\长目录名\\设计\\世界观\\政治\\诸族与势力.md'
    const result = truncatePath(value, 40)
    expect(result.startsWith('C:\\')).toBe(true)
    expect(result.endsWith('诸族与势力.md')).toBe(true)
    expect(result.length).toBeLessThanOrEqual(40)
  })

  it('末段+头部超限时退化为尾部窗口（仍保尾，产物长度 ≤ max）', () => {
    const value = `正文/${'极'.repeat(50)}.md`
    const result = truncatePath(value, 20)
    expect(result.startsWith('…')).toBe(true)
    expect(result.endsWith('.md')).toBe(true)
    expect(result.length).toBeLessThanOrEqual(20)
  })

  it('max 非法（陈旧快照缺键/零/NaN）原样返回，不加省略号', () => {
    const value = '设计/世界观/经济/灵石与贸易.md'
    expect(truncatePath(value, undefined as unknown as number)).toBe(value)
    expect(truncatePath(value, 0)).toBe(value)
    expect(truncatePath(value, Number.NaN)).toBe(value)
  })

  it('截断点落在代理对边界时不产出孤立代理项', () => {
    const value = `正文/${'😀'.repeat(30)}/尾段.md`
    for (const max of [10, 11, 12, 13, 40]) {
      expect(BROKEN_SURROGATE.test(truncatePath(value, max))).toBe(false)
    }
  })

  it('无分隔符长文本：退化为尾部窗口（tail 取全串、head 为空，省略号计入预算）', () => {
    const value = 'super-long-filename-without-any-separator.md'
    const result = truncatePath(value, 10)
    expect(result).toBe(`…${value.slice(value.length - 9)}`)
    expect(result.length).toBeLessThanOrEqual(10)
  })

  it('畸形 String-like 载荷：middle 短于预算时负切片起点归 0', () => {
    // 敌对/跨进程载荷可能给出 length 与 slice 不一致的 String-like 对象：
    // middle 段短于剩余预算会使切片起点为负，归 0 后 middle 整体保留（search-ops.spec 同款敌对 String-like 手法）
    const makeHostile = (backslashIndex: number) => {
      const handlers: Record<string, unknown> = {
        length: 100,
        lastIndexOf: (ch: string) => (ch === '/' ? 6 : -1),
        indexOf: (ch: string) => (ch === '/' ? 2 : backslashIndex),
        slice: (start: number, end?: number) => {
          if (start === 0 && end === 3) return 'C:/'
          if (start === 7) return 'f.md'
          if (start === 3 && end === 7) return 'ab'
          return ''
        },
      }
      return new Proxy({} as Record<string | symbol, unknown>, {
        get: (_target, prop) => (prop in handlers ? handlers[prop as string] : undefined),
      }) as unknown as string
    }
    // 未归 0 时 middle.slice(-1) 会只剩 'b'：断言钉住归 0 后 middle 整体保留；
    // 反斜杠索引缺省/在位两路（首分隔符取先现者）同口径
    expect(truncatePath(makeHostile(-1), 13)).toBe('C:/…abf.md')
    expect(truncatePath(makeHostile(6), 13)).toBe('C:/…abf.md')
  })
})
