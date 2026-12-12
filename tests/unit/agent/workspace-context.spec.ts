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
  it('区间在位时注入区间文本，占位全量替换', () => {
    const text = buildWordCountPolicy('2100-2500')
    expect(text).not.toBeNull()
    expect(text).toContain('2100-2500')
    expect(text).toContain('写作参数')
    expect(text).not.toContain('{range}')
    expect(text).not.toContain('{userVar}')
  })

  it('注入与代理身份无关：取值只由区间决定（是否进系统提示由工具面在 dsh-runtime 裁决）', () => {
    const first = buildWordCountPolicy('2100-2500')
    expect(first).not.toBeNull()
    // 同一区间重复求值恒等（无隐藏状态）
    expect(buildWordCountPolicy('2100-2500')).toBe(first)
    expect(buildWordCountPolicy('1800-2200')).not.toBe(first)
  })

  it('区间缺失（读失败降级）时不注入：空区间文本会误导模型', () => {
    expect(buildWordCountPolicy(null)).toBeNull()
    expect(buildWordCountPolicy('')).toBeNull()
  })
})
