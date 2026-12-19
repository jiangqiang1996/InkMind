/**
 * 路径重命名规则单源单测（src/shared/path-rename.ts）。
 * 覆盖：相对 posix 路径形态闸门的九类拒绝码 / 台账条目守卫（畸形与越界条目静默剔除）/
 * 单跳映射（精确命中、目录前缀命中、非法 path 拒绝映射、平台大小写语义两档）。
 */
import { describe, it, expect } from 'vitest'
import {
  applyRenameRule,
  isPathRenameRule,
  novelRelativePathRejectReason,
  type PathRenameRule,
} from '../../../src/shared/path-rename'

/** 平台大小写语义模拟：caseInsensitivePlatform 读 globalThis.process.platform（win32/darwin 不敏感） */
function withPlatform(platform: string, run: () => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis.process, 'platform')
  Object.defineProperty(globalThis.process, 'platform', { value: platform, configurable: true })
  try {
    run()
  } finally {
    if (original) Object.defineProperty(globalThis.process, 'platform', original)
  }
}

const AT = '2026-01-01T00:00:00.000Z'

function rule(from: string, to: string): PathRenameRule {
  return { from, to, at: AT }
}

describe('novelRelativePathRejectReason：相对 posix 路径形态闸门', () => {
  it('小说 cwd 相对 posix 路径放行（返回 null）', () => {
    expect(novelRelativePathRejectReason('正文/第1章.md')).toBeNull()
    expect(novelRelativePathRejectReason('设计/角色设计/李小遥.json')).toBeNull()
    expect(novelRelativePathRejectReason('a/b/c.txt')).toBeNull()
  })

  it('十类拒绝码逐类命中（空串 / NUL / 反斜杠 / 绝对 / 冒号 / 空段 / 点段 / 穿越段 / 段尾空格点 / 非法段）', () => {
    expect(novelRelativePathRejectReason('')).toBe('empty')
    expect(novelRelativePathRejectReason('正文/第1章.md\0')).toBe('nul')
    expect(novelRelativePathRejectReason('正文\\第1章.md')).toBe('backslash')
    expect(novelRelativePathRejectReason('/etc/passwd')).toBe('absolute')
    // 冒号逐路径拒：盘符与 NTFS 备用数据流同形
    expect(novelRelativePathRejectReason('C:/Windows')).toBe('colon')
    expect(novelRelativePathRejectReason('local/auth.json::$DATA')).toBe('colon')
    expect(novelRelativePathRejectReason('正文//第1章.md')).toBe('empty-segment')
    expect(novelRelativePathRejectReason('正文/./第1章.md')).toBe('dot-segment')
    expect(novelRelativePathRejectReason('正文/../第1章.md')).toBe('parent-segment')
    // win32 归一化别名：段尾空格与段尾点与无尾者指同一文件
    expect(novelRelativePathRejectReason('正文/第1章.md ')).toBe('trailing-space-or-dot')
    expect(novelRelativePathRejectReason('正文/第1章.')).toBe('trailing-space-or-dot')
    // 与 isSafePathSegment 同口径：控制字符、Windows 非法字符与保留设备名拒绝
    for (const path of ['正文/第1章\u0007.md', '正文/第1章?.md', '正文/第1章*.md', '正文/CON.md', 'NUL/说明.md']) {
      expect(novelRelativePathRejectReason(path), JSON.stringify(path)).toBe('illegal-segment')
    }
    expect(novelRelativePathRejectReason('正文/CONSOLE.md')).toBeNull()
  })
})

describe('isPathRenameRule：台账条目守卫', () => {
  it('形态完整且 at 可解析 → 放行；at 非可解析时间戳一律剔除', () => {
    expect(isPathRenameRule(rule('旧.md', '新.md'))).toBe(true)
    expect(isPathRenameRule({ from: '旧.md', to: '新.md', at: '上个月某天' })).toBe(false)
  })

  it('非对象条目一律剔除（null / 字符串 / 数组）', () => {
    expect(isPathRenameRule(null)).toBe(false)
    expect(isPathRenameRule('旧.md')).toBe(false)
    expect(isPathRenameRule(['旧.md', '新.md'])).toBe(false)
  })

  it('from / to 缺键或类型不符即剔除', () => {
    expect(isPathRenameRule({ to: '新.md', at: AT })).toBe(false)
    expect(isPathRenameRule({ from: 1, to: '新.md', at: AT })).toBe(false)
    expect(isPathRenameRule({ from: '旧.md', at: AT })).toBe(false)
    expect(isPathRenameRule({ from: '旧.md', to: 2, at: AT })).toBe(false)
  })

  it('at 缺键或类型不符即剔除', () => {
    expect(isPathRenameRule({ from: '旧.md', to: '新.md' })).toBe(false)
    expect(isPathRenameRule({ from: '旧.md', to: '新.md', at: AT + 1 })).toBe(false)
  })

  it('from / to 越界（绝对路径、穿越段）即剔除——放行会把历史条目改写到围栏外', () => {
    expect(isPathRenameRule({ from: '/旧.md', to: '新.md', at: AT })).toBe(false)
    expect(isPathRenameRule({ from: '旧.md', to: '/新.md', at: AT })).toBe(false)
    expect(isPathRenameRule({ from: '旧.md', to: '../新.md', at: AT })).toBe(false)
  })
})

describe('applyRenameRule：单跳映射', () => {
  it('精确文件命中：改写到规则 to 的规范拼写', () => {
    expect(applyRenameRule('旧.md', rule('旧.md', '新.md'))).toBe('新.md')
  })

  it('目录前缀命中：子树相对部分原样保留', () => {
    expect(applyRenameRule('旧目录/a.md', rule('旧目录', '新目录'))).toBe('新目录/a.md')
    expect(applyRenameRule('旧目录/子/b.md', rule('旧目录', '新目录'))).toBe('新目录/子/b.md')
  })

  it('未命中原样返回（不同文件 / 目录名只是更长目录的前缀）', () => {
    expect(applyRenameRule('别的.md', rule('旧.md', '新.md'))).toBe('别的.md')
    expect(applyRenameRule('旧目录外/a.md', rule('旧目录', '新目录'))).toBe('旧目录外/a.md')
  })

  it('非法 path 拒绝映射：围栏外的路径原样返回，不被改写到 to', () => {
    expect(applyRenameRule('/绝对/旧.md', rule('旧.md', '新.md'))).toBe('/绝对/旧.md')
    expect(applyRenameRule('../旧.md', rule('旧.md', '新.md'))).toBe('../旧.md')
  })

  it('不敏感平台（win32/darwin）：大小写不同的同文件与同目录都命中，统一到 to 的规范拼写', () => {
    withPlatform('win32', () => {
      expect(applyRenameRule('CHAPTER.MD', rule('chapter.md', 'Chapter.md'))).toBe('Chapter.md')
      expect(applyRenameRule('DIR/a.md', rule('dir', 'Dir2'))).toBe('Dir2/a.md')
    })
  })

  it('敏感平台（linux）：大小写不同即不同路径，原样返回', () => {
    withPlatform('linux', () => {
      expect(applyRenameRule('CHAPTER.MD', rule('chapter.md', 'Chapter.md'))).toBe('CHAPTER.MD')
      expect(applyRenameRule('DIR/a.md', rule('dir', 'Dir2'))).toBe('DIR/a.md')
    })
  })
})
