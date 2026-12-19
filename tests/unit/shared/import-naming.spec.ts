/**
 * 单元测试：导入命名规范（章节文件 stem 的安全化与派生）。
 * 真源 src/shared/import-naming.ts（章号四位零填充 + 章纲目录与正文同构同名）。
 * 章号前缀的四族文法迁到 chapter-title.spec.ts（与正文标题行装配、整书导出去序号同一处）。
 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import {
  STEM_MAX_LENGTH,
  deriveUniqueStem,
  importChapterFileStem,
  safeStem,
} from '../../../src/shared/import-naming.js'

describe('import-naming / 安全化', () => {
  it('路径非法字符全族替换为 _', () => {
    expect(safeStem('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j')
  })

  it('截断到 60 字符（STEM_MAX_LENGTH 单一真源）', () => {
    const long = '字'.repeat(200)
    expect(safeStem(long)).toHaveLength(STEM_MAX_LENGTH)
  })

  it('控制字符（换行/制表/响铃/DEL）替换为下划线', () => {
    expect(safeStem('甲\n乙\t丙\u0007丁\u007f戊')).toBe('甲_乙_丙_丁_戊')
  })

  it('截断不切开代理对，也不留下截断产生的段尾点/空格', () => {
    expect(safeStem(`${'a'.repeat(STEM_MAX_LENGTH - 1)}😀`)).toBe('a'.repeat(STEM_MAX_LENGTH - 1))
    expect(safeStem('😀'.repeat(40))).toBe('😀'.repeat(30))
    expect(safeStem(`${'标'.repeat(STEM_MAX_LENGTH - 1)} 后半`)).toBe('标'.repeat(STEM_MAX_LENGTH - 1))
  })

  it('空值与纯空白返回 null（调用方决定回落）', () => {
    expect(safeStem('')).toBeNull()
    expect(safeStem('   ')).toBeNull()
    expect(safeStem('...')).toBeNull()
  })
})

describe('import-naming / 章节文件 stem', () => {
  it('章号按 chapterLayout.numberDigits 四位补零 + 剥前缀后的标题（章号四位零填充）', () => {
    expect(C().chapterLayout.numberDigits).toBe(4)
    expect(importChapterFileStem(0, '第一章 起风')).toBe('0001-起风')
    expect(importChapterFileStem(9, '第十章 夜访')).toBe('0010-夜访')
    expect(importChapterFileStem(99, '第100章 归途')).toBe('0100-归途')
    expect(importChapterFileStem(249, '第250章')).toBe('0250-第250章')
  })

  it('章号零填充不随章数再加位（过千仍四位）', () => {
    expect(importChapterFileStem(1234, '第1235章 远行')).toBe('1235-远行')
  })

  it('章号与标题不重复同一位章序（0001-第一章 形态不会出现）', () => {
    const stem = importChapterFileStem(0, '第一章 起风')
    expect(stem).not.toBe('0001-第一章 起风')
    expect(stem).toBe('0001-起风')
  })

  it('标题为空或全为非法字符时回落下划线', () => {
    expect(importChapterFileStem(0, '///')).toBe('0001-___')
  })

  it('非法字符与超长标题在 stem 上生效', () => {
    expect(importChapterFileStem(4, '第5章 a/b')).toBe('0005-a_b')
    expect(importChapterFileStem(4, `第5章 ${'长'.repeat(100)}`)).toHaveLength(5 + STEM_MAX_LENGTH)
  })
})

describe('import-naming / 重名派生', () => {
  it('重复名依次派生 -2 / -3 并登记', () => {
    const used = new Set<string>()
    expect(deriveUniqueStem('张三', used)).toBe('张三')
    expect(deriveUniqueStem('张三', used)).toBe('张三-2')
    expect(deriveUniqueStem('张三', used)).toBe('张三-3')
    expect(deriveUniqueStem('张三', used)).toBe('张三-4')
  })

  it('大小写不敏感去重（win32 文件系统口径）', () => {
    const used = new Set<string>()
    expect(deriveUniqueStem('Abc', used)).toBe('Abc')
    expect(deriveUniqueStem('abc', used)).toBe('abc-2')
  })

  it('既有 -2 名被占用时继续往后派生', () => {
    const used = new Set<string>(['李四', '李四-2'])
    expect(deriveUniqueStem('李四', used)).toBe('李四-3')
  })
})
