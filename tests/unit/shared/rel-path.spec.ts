/**
 * 相对路径词法守卫（shared/rel-path.ts）
 *
 * 这是「工作空间相对路径」的唯一词法口径：写盘、版本仓库、导入、外部 MCP 服务端、
 * 草稿暂存、故事章节名等所有以相对路径为输入的入口都共用它。真实路径包含性与
 * 符号链接逃逸由 main/fs/path-fence.ts 的 validatePath 承担，本文件只钉词法层。
 *
 * 三条独立职责：
 * - isSafeRelativePath：类型/空串/NUL/冒号/首尾斜杠/平台绝对路径/路径段形态七道关；
 * - isSafePathSegment：单级目录名 / 文件名的词法关（卷名等只允许占一段的外部输入）；
 * - toPosixRelativePath：把反斜杠归一为 '/'（调用方拼 POSIX 分隔路径不会失配），
 *   与 isSafeRelativePath 的归一口径同源。
 */
import { describe, expect, it, vi } from 'vitest'
import { isSafePathSegment, isSafeRelativePath, normalizePathForCompare, normalizePathSegmentForCompare, toPosixRelativePath } from '../../../src/shared/rel-path'

describe('isSafeRelativePath 的七道词法关', () => {
  it('非字符串一律拒（入口拿到的可能是 undefined / null / 数字 / 对象 / 数组）', () => {
    for (const value of [undefined, null, 42, 0, true, {}, [], ['a/b']]) {
      expect(isSafeRelativePath(value), JSON.stringify(value) ?? String(value)).toBe(false)
    }
  })

  it('空串、NUL 与冒号一律拒（冒号是 NTFS 备用数据流，会绕开文件锁与版本历史）', () => {
    expect(isSafeRelativePath('')).toBe(false)
    expect(isSafeRelativePath(`正文/第1章 ${String.fromCharCode(0)}.txt`)).toBe(false)
    expect(isSafeRelativePath('正文/第1章.txt:zone.Identifier')).toBe(false)
    expect(isSafeRelativePath('C:相对盘符')).toBe(false)
  })

  it('首尾斜杠一律拒（`//a` 与 `/a` 都不接受，前者是 UNC 形态）', () => {
    expect(isSafeRelativePath('/a.txt')).toBe(false)
    expect(isSafeRelativePath('//server/share/a.txt')).toBe(false)
    expect(isSafeRelativePath('正文/')).toBe(false)
  })

  it('跨平台绝对路径形态一律拒（盘符、POSIX 根与反斜杠/UNC 根）', () => {
    expect(isSafeRelativePath('\\rooted\\正文.txt')).toBe(false)
    expect(isSafeRelativePath('\\\\server\\share\\正文.txt')).toBe(false)
    expect(isSafeRelativePath('C:\\novels\\正文.txt')).toBe(false)
    expect(isSafeRelativePath('/rooted/正文.txt')).toBe(false)
  })

  it('. / .. / 空段一律拒（`..` 会被 resolve 吃掉形成上溯逃逸）', () => {
    expect(isSafeRelativePath('./正文/第1章.txt')).toBe(false)
    expect(isSafeRelativePath('正文/../.inkmind/constants.json')).toBe(false)
    expect(isSafeRelativePath('..')).toBe(false)
    expect(isSafeRelativePath('.'.repeat(1) + '/a')).toBe(false)
    expect(isSafeRelativePath('正文//第1章.txt')).toBe(false)
    expect(isSafeRelativePath('正文/第1章.txt\\')).toBe(false)
  })

  it('段尾空格或点号一律拒（Win32 会静默归一，绕过正文改道/版本历史/文件锁）', () => {
    for (const value of ['正文/0001-开端.txt ', '正文/0001-开端.txt.', '正文 /0001-开端.txt', '正文./0001-开端.txt']) {
      expect(isSafeRelativePath(value), value).toBe(false)
    }
    // 段中间的空格与点号不受影响
    expect(isSafeRelativePath('正文/0001-开端 v2.txt')).toBe(true)
  })

  it('每段与 isSafePathSegment 同口径：控制字符、Windows 非法字符与保留设备名一律拒', () => {
    for (const value of [
      '正文/第1章\u0007.txt',
      '正文/第1章\t.txt',
      '正文/第1章?.txt',
      '正文/第1章*.txt',
      '正文/第1章<1>.txt',
      '正文/第1章|2.txt',
      '正文/第1章"引号".txt',
      '正文/CON',
      '正文/con.txt',
      'NUL/说明.md',
      '正文/COM1.tar.gz',
      '正文/LPT9',
    ]) {
      expect(isSafeRelativePath(value), JSON.stringify(value)).toBe(false)
    }
    // 仅精确设备名保留；前缀相近的普通名称照常放行
    expect(isSafeRelativePath('正文/CONSOLE.txt')).toBe(true)
    expect(isSafeRelativePath('正文/COM10.txt')).toBe(true)
  })

  it('正常的工作空间相对路径（含中文与反斜杠分隔）放行', () => {
    for (const value of ['正文/第1章.txt', '设计/角色设计/主角.json', 'a.txt', '资料库/摘要/第1章.md']) {
      expect(isSafeRelativePath(value), value).toBe(true)
    }
    // 反斜杠形态同样合法（Windows 上作者手输的路径），判定不做分隔符风格过滤
    expect(isSafeRelativePath('正文\\第1章.txt')).toBe(true)
  })
})

describe('isSafePathSegment 的单级段词法关', () => {
  it('非字符串、空串、`.` 与 `..` 一律拒', () => {
    for (const value of [undefined, null, 42, true, {}, []]) {
      expect(isSafePathSegment(value), JSON.stringify(value) ?? String(value)).toBe(false)
    }
    expect(isSafePathSegment('')).toBe(false)
    expect(isSafePathSegment('.')).toBe(false)
    expect(isSafePathSegment('..')).toBe(false)
  })

  it('分隔符、NUL、Windows 非法字符与控制字符一律拒（单级输入不得变成多级路径）', () => {
    for (const value of ['第一卷/上', '第一卷\\上', 'a\u0000b', '第一卷:上', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0007b', 'a\u007fb']) {
      expect(isSafePathSegment(value), JSON.stringify(value)).toBe(false)
    }
  })

  it('以空格或点结尾一律拒（win32 会静默归一成同一路径）', () => {
    expect(isSafePathSegment('第一卷 ')).toBe(false)
    expect(isSafePathSegment('第一卷.')).toBe(false)
    expect(isSafePathSegment('第一卷. ')).toBe(false)
  })

  it('Windows 保留设备名一律拒（大小写不敏感，带扩展名同样保留）', () => {
    for (const value of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9', 'CON.txt', 'com1.tar.gz']) {
      expect(isSafePathSegment(value), value).toBe(false)
    }
    // 仅精确设备名被保留：前缀相近的普通名字照常放行
    for (const value of ['CONSOLE', 'COM10', 'LPT0', 'null']) {
      expect(isSafePathSegment(value), value).toBe(true)
    }
  })

  it('普通单级名字放行（中文、内嵌空格、内嵌点与扩展名）', () => {
    for (const value of ['第一卷', '第一 卷', '0001-起风', 'a.txt', '第1..2章合并']) {
      expect(isSafePathSegment(value), value).toBe(true)
    }
  })
})

describe('normalizePathSegmentForCompare', () => {
  it('宿主平台按文件系统身份归一（Windows/macOS 去尾随点空格 + 小写）', () => {
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
    expect(normalizePathSegmentForCompare('剧本.')).toBe(caseInsensitive ? '剧本' : '剧本.')
    expect(normalizePathSegmentForCompare('ABC ')).toBe(caseInsensitive ? 'abc' : 'ABC ')
  })

  it('整段路径逐段归一并保持 / 分隔', () => {
    const result = normalizePathForCompare('正文\\卷1\\A.TXT')
    expect(result.split('/')).toHaveLength(3)
    expect(result).not.toContain('\\')
  })

  it('没有 process 全局时退回词法比较，不抛 ReferenceError', () => {
    vi.stubGlobal('process', undefined)
    try {
      expect(normalizePathSegmentForCompare('剧本.')).toBe('剧本.')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('toPosixRelativePath 的反斜杠归一', () => {
  it('反斜杠整段换成正斜杠，多级路径一次归尽', () => {
    expect(toPosixRelativePath('正文\\第1章.txt')).toBe('正文/第1章.txt')
    expect(toPosixRelativePath('a\\b\\c\\d.txt')).toBe('a/b/c/d.txt')
  })

  it('已是 POSIX 分隔的路径原样返回（归一是幂等的）', () => {
    expect(toPosixRelativePath('正文/第1章.txt')).toBe('正文/第1章.txt')
    expect(toPosixRelativePath('a.txt')).toBe('a.txt')
  })

  it('空串与无分隔符路径原样返回（没有可归一的字符时不动内容）', () => {
    expect(toPosixRelativePath('')).toBe('')
    expect(toPosixRelativePath('a.txt')).toBe('a.txt')
  })

  it('首尾与相邻反斜杠按字符一对一换成正斜杠（逐字符归一，不做任何段合并）', () => {
    // 归一只换分隔符，不吞段、不 trim：\\rooted 归一后正是 isAbsolute 要拒掉的形态
    expect(toPosixRelativePath('\\rooted\\正文.txt')).toBe('/rooted/正文.txt')
    expect(isSafeRelativePath(toPosixRelativePath('\\rooted\\正文.txt'))).toBe(false)
    // 相邻两个反斜杠归成两个斜杠，空段判定照旧拒（与 isSafeRelativePath 同口径）
    expect(toPosixRelativePath('正文\\\\第1章.txt')).toBe('正文//第1章.txt')
    expect(isSafeRelativePath(toPosixRelativePath('正文\\\\第1章.txt'))).toBe(false)
  })
})