/**
 * IPC 参数校验共享工具单元测试（src/main/ipc/validation.ts）
 *
 * 覆盖：
 * - requireRelativePath 四选项矩阵（allowDot/rejectColon/stripTrailingSlash/rejectBlankSegments）
 * - requireString 边界（\0/超长/trim/空白串/自定义 errorFactory）
 * - requireSafeId（safeIdPattern() 字符集）
 * - requireRecord（null/数组/原始值拒绝）
 * - optionalThinkingLevel / optionalModelRef（会话临时变体与临时模型引用的取值域）
 * - optionalHandoff（跨代理上下文接力：代理 id 合法性 + 文字稿有界）
 */
import { describe, it, expect } from 'vitest'
import {
  requireRecord,
  requireString,
  requireSafeId,
  requireRelativePath,
  safeIdPattern,
  optionalThinkingLevel,
  optionalModelRef,
  optionalHandoff,
} from '../../../src/main/ipc/validation.js'
import { C } from '../../../src/shared/app-config.js'
import { isVersionRepoPath } from '../../../src/main/agent/version-paths.js'
import { lockKey } from '../../../src/main/fs/status-store.js'

const MESSAGE = '参数无效'

describe('requireRelativePath', () => {
  describe('共同口径（缺省规则）', () => {
    it('接受普通相对路径并归一反斜杠', () => {
      expect(requireRelativePath('正文/第一章.txt', MESSAGE)).toBe('正文/第一章.txt')
      expect(requireRelativePath('正文\\第一章.txt', MESSAGE)).toBe('正文/第一章.txt')
    })

    it('拒绝空段（a//b）与遍历段（..）', () => {
      expect(() => requireRelativePath('a//b.md', MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath('../outside.md', MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath('a/../b.md', MESSAGE)).toThrow(MESSAGE)
    })

    it('拒绝绝对路径与盘符路径', () => {
      expect(() => requireRelativePath('/absolute.md', MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath('C:/abs.md', MESSAGE)).toThrow(MESSAGE)
    })

    it('拒绝超长（>4096）、非字符串、空白串与内嵌 \\0', () => {
      expect(() => requireRelativePath(`正文/${'x'.repeat(4097)}.md`, MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath(123, MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath('   ', MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath('a\0b.md', MESSAGE)).toThrow(MESSAGE)
    })

    it('首尾空白裁剪后校验并返回裁剪值', () => {
      expect(requireRelativePath('  正文/a.md  ', MESSAGE)).toBe('正文/a.md')
    })
  })

  describe('allowDot', () => {
    it('缺省拒绝 "." 段（status/agent 口径）', () => {
      expect(() => requireRelativePath('.', MESSAGE)).toThrow(MESSAGE)
      expect(() => requireRelativePath('./a.md', MESSAGE)).toThrow(MESSAGE)
    })

    it('allowDot=true 时 "." 单独作为目录根合法且返回规范形（折叠 ./ 段，防绕过版本仓库/锁键）', () => {
      expect(requireRelativePath('.', MESSAGE, { allowDot: true })).toBe('.')
      expect(requireRelativePath('./a.md', MESSAGE, { allowDot: true })).toBe('a.md')
      expect(requireRelativePath('a/./b.md', MESSAGE, { allowDot: true })).toBe('a/b.md')
      expect(requireRelativePath('./', MESSAGE, { allowDot: true, stripTrailingSlash: true })).toBe('.')
    })
  })

  describe('rejectColon', () => {
    it('缺省放行段内冒号（NTFS ADS 由调用方按需收紧）', () => {
      expect(requireRelativePath('a.txt:stream', MESSAGE)).toBe('a.txt:stream')
    })

    it('rejectColon=true 时拒绝段内冒号（NTFS 备用数据流）', () => {
      expect(() => requireRelativePath('a.txt:stream', MESSAGE, { rejectColon: true })).toThrow(MESSAGE)
      // 盘符路径本就拒绝，冒号段规则针对相对路径中的 ADS
      expect(() => requireRelativePath('正文/a:b.txt', MESSAGE, { rejectColon: true })).toThrow(MESSAGE)
    })
  })

  describe('stripTrailingSlash', () => {
    it('缺省按空段拒绝结尾斜杠（status/agent 口径）', () => {
      expect(() => requireRelativePath('dest/', MESSAGE)).toThrow(MESSAGE)
    })

    it('stripTrailingSlash=true 时放行结尾斜杠并归一为规范形（editor 目录惯例）', () => {
      expect(requireRelativePath('dest/', MESSAGE, { stripTrailingSlash: true })).toBe('dest')
      expect(requireRelativePath('dest//', MESSAGE, { stripTrailingSlash: true })).toBe('dest')
      expect(requireRelativePath('  dest/  ', MESSAGE, { stripTrailingSlash: true })).toBe('dest')
      // 纯斜杠串剥除后为空仍拒绝
      expect(() => requireRelativePath('/', MESSAGE, { stripTrailingSlash: true })).toThrow(MESSAGE)
    })
  })

  describe('rejectBlankSegments', () => {
    it('缺省放行纯空白段（editor/agent 口径，requireString 只裁剪首尾）', () => {
      expect(requireRelativePath('a/ /b.md', MESSAGE)).toBe('a/ /b.md')
    })

    it('rejectBlankSegments=true 时拒绝纯空白段（status 口径）', () => {
      expect(() => requireRelativePath('a/ /b.md', MESSAGE, { rejectBlankSegments: true })).toThrow(MESSAGE)
    })
  })

  it('组合规则（editor 口径）：allowDot + rejectColon + stripTrailingSlash', () => {
    const rules = { allowDot: true, rejectColon: true, stripTrailingSlash: true }
    expect(requireRelativePath('.', MESSAGE, rules)).toBe('.')
    expect(requireRelativePath('dest/', MESSAGE, rules)).toBe('dest')
    expect(requireRelativePath('./dest/./a.md', MESSAGE, rules)).toBe('dest/a.md')
    expect(() => requireRelativePath('a.txt:stream', MESSAGE, rules)).toThrow(MESSAGE)
    expect(() => requireRelativePath('../outside.md', MESSAGE, rules)).toThrow(MESSAGE)
  })

  it('返回值规范形与版本仓库/锁键口径一致：./ 与结尾斜杠变体不再绕开', () => {
    const rules = { allowDot: true, rejectColon: true, stripTrailingSlash: true }
    const variants = ['./正文/第一章.md', '正文/第一章.md/', '正文\\./第一章.md']
    for (const variant of variants) {
      const canonical = requireRelativePath(variant, MESSAGE, rules)
      expect(canonical).toBe('正文/第一章.md')
      expect(isVersionRepoPath(canonical)).toBe(true)
      expect(lockKey(canonical)).toBe(lockKey('正文/第一章.md'))
    }
  })
})

describe('requireString', () => {
  it('返回 trim 后的值', () => {
    expect(requireString('  hello  ', MESSAGE)).toBe('hello')
  })

  it.each([
    ['非字符串', 123],
    ['空串', ''],
    ['纯空白串', '   '],
    ['内嵌 \\0', 'a\0b'],
  ])('拒绝：%s', (_label, value) => {
    expect(() => requireString(value, MESSAGE)).toThrow(MESSAGE)
  })

  it('缺省长度上限 255：255 放行、256 拒绝', () => {
    expect(requireString('x'.repeat(255), MESSAGE)).toHaveLength(255)
    expect(() => requireString('x'.repeat(256), MESSAGE)).toThrow(MESSAGE)
  })

  it('自定义长度上限生效', () => {
    expect(() => requireString('x'.repeat(11), MESSAGE, 10)).toThrow(MESSAGE)
    expect(requireString('x'.repeat(10), MESSAGE, 10)).toHaveLength(10)
  })

  it('errorFactory 注入自定义错误类型（settings.ts EAGENT_CONFIG 口径）', () => {
    const factory = (msg: string) => Object.assign(new Error(msg), { code: 'EAGENT_CONFIG' as const })
    const error = (() => {
      try { requireString('', MESSAGE, 255, factory) } catch (e) { return e as Error & { code: string } }
      return null
    })()
    expect(error?.message).toBe(MESSAGE)
    expect(error?.code).toBe('EAGENT_CONFIG')
  })
})

describe('requireSafeId', () => {
  it('接受字母数字与 -_', () => {
    expect(requireSafeId('workflow-1_A', MESSAGE)).toBe('workflow-1_A')
  })

  it.each([
    ['路径遍历', '../evil'],
    ['路径分隔符', 'a/b'],
    ['反斜杠', 'a\\b'],
    ['冒号（NTFS ADS）', 'a:b'],
    ['超长（129 字符）', 'a'.repeat(129)],
    ['中文', '工作流'],
    ['空白', '   '],
  ])('拒绝：%s', (_label, value) => {
    expect(() => requireSafeId(value, MESSAGE)).toThrow(MESSAGE)
  })

  it('safeIdPattern() 与 requireSafeId 判定同源', () => {
    expect(safeIdPattern().test('ok-id_1')).toBe(true)
    expect(safeIdPattern().test('a'.repeat(129))).toBe(false)
  })
})

describe('optionalThinkingLevel', () => {
  it('接受词表档位与 auto（会话临时变体的取值域）', () => {
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']) {
      expect(optionalThinkingLevel(level)).toBe(level)
    }
  })

  it('缺省/null 视为未设置（沿绑定级与目录默认档）', () => {
    expect(optionalThinkingLevel(undefined)).toBeUndefined()
    expect(optionalThinkingLevel(null)).toBeUndefined()
  })

  it('非词表取值入口即拒（落一个未知变体等于让 dsh-llm 拒整轮请求）', () => {
    expect(() => optionalThinkingLevel('turbo')).toThrow('思考档位参数无效')
    expect(() => optionalThinkingLevel('')).toThrow('思考档位参数无效')
    expect(() => optionalThinkingLevel(7)).toThrow('思考档位参数无效')
    expect(() => optionalThinkingLevel('a'.repeat(40))).toThrow('思考档位参数无效')
  })
})

describe('optionalModelRef', () => {
  it('接受 provider:model 形态，缺省返回 undefined', () => {
    expect(optionalModelRef('go:own-model-a')).toBe('go:own-model-a')
    expect(optionalModelRef(undefined)).toBeUndefined()
  })

  it('无冒号或非字符串拒绝', () => {
    expect(() => optionalModelRef('nocolon')).toThrow('临时模型参数无效')
    expect(() => optionalModelRef(42)).toThrow('临时模型参数无效')
  })
})

describe('optionalHandoff', () => {
  it('缺省返回 undefined；内置代理 id + 文字稿原样通过', () => {
    expect(optionalHandoff(undefined)).toBeUndefined()
    expect(optionalHandoff({ fromAgentId: 'novel-writer', text: '用户：看看第三章' }))
      .toEqual({ fromAgentId: 'novel-writer', text: '用户：看看第三章' })
  })

  it('自定义代理 id 形态同样通过（切换前的身份可能是自定义代理）', () => {
    // 渲染层以切换前的 currentAgent.agentId 组装交接块；自定义代理是选择器一等成员，
    // 若入口只认内置词表，「从自定义代理切走」后的第一条消息会直接被拒。
    expect(optionalHandoff({ fromAgentId: 'my-novel-coach', text: '用户：看看第三章' }))
      .toEqual({ fromAgentId: 'my-novel-coach', text: '用户：看看第三章' })
    expect(optionalHandoff({ fromAgentId: 'Consistency', text: 'x' })?.fromAgentId).toBe('Consistency')
  })

  it('非法代理 id 形态拒绝（内置词表 ∪ 自定义 id 形态之外）', () => {
    expect(() => optionalHandoff({ fromAgentId: 'Bad Agent!', text: 'x' })).toThrow('上下文交接代理无效')
    expect(() => optionalHandoff({ fromAgentId: '_starts-with-underscore', text: 'x' })).toThrow('上下文交接代理无效')
    expect(() => optionalHandoff({ fromAgentId: 42, text: 'x' })).toThrow('上下文交接代理无效')
  })

  it('非对象 / 文字稿缺失 / 超长拒绝', () => {
    expect(() => optionalHandoff('nope')).toThrow('上下文交接参数无效')
    expect(() => optionalHandoff({ fromAgentId: 'novel-writer' })).toThrow('上下文交接内容无效')
    const over = 'x'.repeat(C().limits.agentHandoffMaxChars + 1)
    expect(() => optionalHandoff({ fromAgentId: 'novel-writer', text: over })).toThrow('上下文交接内容无效')
  })
})

describe('requireRecord', () => {
  it('接受普通对象', () => {
    expect(requireRecord({ a: 1 }, MESSAGE)).toEqual({ a: 1 })
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['数组', [1, 2]],
    ['字符串', 'obj'],
    ['数字', 42],
  ])('拒绝：%s', (_label, value) => {
    expect(() => requireRecord(value, MESSAGE)).toThrow(MESSAGE)
  })

  it('errorFactory 注入自定义错误类型', () => {
    const factory = (msg: string) => Object.assign(new Error(msg), { code: 'EAGENT_CONFIG' as const })
    expect(() => requireRecord(null, MESSAGE, factory)).toThrow(expect.objectContaining({ code: 'EAGENT_CONFIG' }))
  })
})
