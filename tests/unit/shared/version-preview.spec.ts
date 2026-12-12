/**
 * 版本内联预览 hunk 抽取单元测试
 *
 * 覆盖契约：
 * - 增删计数与 diffLines 行数口径一致（version-repository 的行数统计同源）
 * - 改动行前后各 context 行上下文保留，hunk 之间连续被丢弃上下文压缩为单行 gap，首尾丢弃段不产出 gap
 * - 输出封顶 maxLines，被截断的改动行计入 omitted
 * - 前后内容全等返回空行集（组件据此显示「无行级改动」）
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import { buildVersionPreview } from '../../../src/shared/version-preview'

describe('buildVersionPreview', () => {
  it('单处改动：保留改动行与前后各 2 行上下文，计数与 diff 行数一致', () => {
    const before = ['第1行', '第2行', '第3行', '第4行', '第5行', '第6行', '第7行', '第8行'].join('\n')
    const after = before.replace('第4行', '第4行改')
    const preview = buildVersionPreview(before, after)
    expect(preview.added).toBe(1)
    expect(preview.removed).toBe(1)
    expect(preview.omitted).toBe(0)
    const kinds = preview.lines.map(line => line.kind).join('')
    expect(kinds).toBe('ctxctxdeladdctxctx')
    expect(preview.lines.find(line => line.kind === 'add')?.text).toBe('第4行改')
    expect(preview.lines.find(line => line.kind === 'del')?.text).toBe('第4行')
    expect(preview.lines.some(line => line.kind === 'gap')).toBe(false)
  })

  it('两处相距较远的改动：中间未改动段压缩为单行 gap', () => {
    const head = Array.from({ length: 4 }, (_, i) => `头${i}`)
    const middle = Array.from({ length: 20 }, (_, i) => `中${i}`)
    const tail = Array.from({ length: 4 }, (_, i) => `尾${i}`)
    const before = [...head, ...middle, ...tail].join('\n')
    const after = [...head, '头改', ...middle.slice(1), ...tail.slice(0, 3), '尾改'].join('\n')
    const preview = buildVersionPreview(before, after)
    const gaps = preview.lines.filter(line => line.kind === 'gap')
    expect(gaps).toHaveLength(1)
    expect(gaps[0].text).toMatch(/省略 \d+ 行未改动/)
    // 首处为纯新增、第二处替换中间首行与末行：删行与增行都在输出中
    expect(preview.lines.some(line => line.kind === 'del' && line.text === '中0')).toBe(true)
    expect(preview.lines.some(line => line.kind === 'add' && line.text === '头改')).toBe(true)
    expect(preview.lines.some(line => line.kind === 'add' && line.text === '尾改')).toBe(true)
  })

  it('超出 maxLines 的改动行计入 omitted 且不出现在输出中', () => {
    // 隔行改动：diffLines 产出交错的 del/add 对，未改动行充当 hunk 间隔
    const before = Array.from({ length: 40 }, (_, i) => `行${i}`).join('\n')
    const after = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? `行${i}改` : `行${i}`)).join('\n')
    const preview = buildVersionPreview(before, after, { context: 0, maxLines: 10 })
    expect(preview.added).toBe(20)
    expect(preview.removed).toBe(20)
    // 40 行改动中前 10 行内容进入输出（5 对 del/add + 4 个 hunk 分隔 gap），其余 30 行被截断
    expect(preview.lines.filter(line => line.kind !== 'gap')).toHaveLength(10)
    expect(preview.omitted).toBe(30)
    expect(preview.lines.filter(line => line.kind === 'add')).toHaveLength(5)
    expect(preview.lines.filter(line => line.kind === 'del')).toHaveLength(5)
  })

  it('前后内容全等：返回空行集与零计数', () => {
    const text = '不变的内容\n第二行'
    const preview = buildVersionPreview(text, text)
    expect(preview.lines).toEqual([])
    expect(preview.added).toBe(0)
    expect(preview.removed).toBe(0)
    expect(preview.omitted).toBe(0)
  })

  it('纯新增/纯删除文件：只产出对应方向的行', () => {
    const created = buildVersionPreview('', '新增第一行\n新增第二行')
    expect(created.added).toBe(2)
    expect(created.removed).toBe(0)
    expect(created.lines.map(line => line.kind)).toEqual(['add', 'add'])
    const deleted = buildVersionPreview('旧一行\n旧二行', '')
    expect(deleted.added).toBe(0)
    expect(deleted.removed).toBe(2)
    expect(deleted.lines.map(line => line.kind)).toEqual(['del', 'del'])
  })

  it('before/after 均为 CRLF：预览行 text 不含回车符', () => {
    // 回归钉住：CRLF 内容若不剥 \r，VersionTimeline 的 pre-wrap 渲染会把 \r 当换行保留，每行预览多出空行
    const before = ['第一章', '旧段落', '第三章'].join('\r\n') + '\r\n'
    const after = ['第一章', '新段落', '第三章'].join('\r\n') + '\r\n'
    const preview = buildVersionPreview(before, after)
    expect(preview.added).toBe(1)
    expect(preview.removed).toBe(1)
    expect(preview.lines.length).toBeGreaterThan(0)
    for (const line of preview.lines) {
      expect(line.text).not.toContain('\r')
    }
  })

  it('空值 diff 片段不产出预览行也不计数（防御分支）', async () => {
    // 真实 diffLines 的分词器不会产出 value === '' 的片段（空串输入返回空片段数组）；
    // 经依赖 mock 注入空值片段，验证 splitLines 的空值守护不产出行、不影响增删计数
    vi.doMock('diff', () => ({
      diffLines: () => [
        { count: 0, value: '', added: true, removed: false },
        { count: 1, value: '新行\n', added: true, removed: false },
      ],
    }))
    vi.resetModules()
    // 全新模块注册表不含 setup 的常量注入：按 setup 同口径先填充再导入被测模块
    const { setAppConstants } = await import('../../../src/shared/app-config')
    setAppConstants(JSON.parse(readFileSync(new URL('../../../defaults/constants.json', import.meta.url), 'utf-8')))
    const { buildVersionPreview: build } = await import('../../../src/shared/version-preview')
    const preview = build('甲', '乙')
    vi.doUnmock('diff')
    vi.resetModules()
    expect(preview.lines).toEqual([{ kind: 'add', text: '新行' }])
    expect(preview).toMatchObject({ added: 1, removed: 0, omitted: 0 })
  })
})
