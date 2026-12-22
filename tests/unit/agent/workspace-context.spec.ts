/**
 * workspace-context 路径单测：
 * - contextPathKey 去重键与 win32 反斜杠/大小写归一（大小写不敏感文件系统上等价写法共享同一键）；
 * - 外部绝对路径语义（文件范围栏可挂任意磁盘文件）。
 */
import { describe, it, expect, vi } from 'vitest'
import { normalizeContextPath, contextPathKey, buildWordCountPolicy } from '../../../src/main/agent/workspace-context.js'

// workspace-init 顶层导入 electron app（getAppConfigDir 回退路径用）；被测的纯函数不触达它
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') },
}))

const isWin = process.platform === 'win32'
/** 平台原生形态的工作空间根（反斜杠/正斜杠与宿主一致） */
const cwd = isWin ? 'C:\\工作空间' : '/工作空间'

describe('normalizeContextPath', () => {
  it('win32 反斜杠归一为正斜杠，POSIX 保留反斜杠（合法文件名字符）', () => {
    if (isWin) {
      expect(normalizeContextPath('正文\\第一章.txt')).toBe('正文/第一章.txt')
    } else {
      expect(normalizeContextPath('正文\\第一章.txt')).toBe('正文\\第一章.txt')
    }
  })
})

describe('contextPathKey 去重键', () => {
  it('win32 小写化使等价写法共享同一键，POSIX 保持大小写', () => {
    if (isWin) {
      expect(contextPathKey('C:\\WS', 'A.TXT')).toBe('c:\\ws\\a.txt')
      expect(contextPathKey('C:\\WS', 'a.txt')).toBe('c:\\ws\\a.txt')
    } else {
      expect(contextPathKey('/WS', 'A.TXT')).toBe('/WS/A.TXT')
    }
  })

  it('正斜杠与反斜杠的同一相对路径解析为同一键', () => {
    if (!isWin) return
    expect(contextPathKey(cwd, '正文/第一章.txt')).toBe(contextPathKey(cwd, '正文\\第一章.txt'))
  })
})

describe('buildWordCountPolicy（章节字数硬约束注入）', () => {
  it('静态文案不再携带区间数值，改为指引 count_words 与写入回执自动核对', () => {
    const text = buildWordCountPolicy('novel')
    expect(text).not.toBeNull()
    expect(text).not.toMatch(/\bwriting_params\b/)
    expect(text).toContain('get_writing_params')
    expect(text).toContain('count_words')
    expect(text).not.toContain('{range}')
    expect(text).not.toContain('{userVar}')
  })

  it('按作品领域分离：小说与剧本使用各自文案，非作品会话（global/列表）不注入', () => {
    const novel = buildWordCountPolicy('novel')
    const screenplay = buildWordCountPolicy('screenplay')
    expect(novel).not.toBeNull()
    expect(screenplay).not.toBeNull()
    expect(screenplay).not.toBe(novel)
    expect(screenplay).toContain('script')
    expect(buildWordCountPolicy(null)).toBeNull()
  })
})
