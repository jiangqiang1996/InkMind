/**
 * workspace-context 补充单测：全局指令路径/读取与系统提示注入点。
 * - globalInstructionsPath：工作空间根命中 join(root, AGENTS.md)；根缺失回退用户配置目录
 * - readGlobalInstructions：文件存在返回内容；ENOENT 静默 null；其他故障（EISDIR）console.warn 后按缺失降级
 * - injectDirectoryGuide / injectWordCountPolicy / injectWritingPolicy：注入名与优先级取自 C()
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { C } from '../../../src/shared/app-config.js'
import {
  globalInstructionsPath,
  readGlobalInstructions,
  injectDirectoryGuide,
  injectTaskScopePolicy,
  injectReadPolicy,
  injectWordCountPolicy,
  injectWritingPolicy,
  normalizeContextPath,
  contextPathKey,
} from '../../../src/main/agent/workspace-context.js'
import { getWorkspaceRoot, getAppConfigDir } from '../../../src/main/fs/workspace-init.js'
import { rmWithRetry } from '../../helpers/cleanup'

// mock 整个 workspace-init 模块：被测代码只消费 getWorkspaceRoot/getAppConfigDir，
// 且避免真实模块顶层导入 electron（vi.mock 提升先于静态导入生效）
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(),
  getAppConfigDir: vi.fn(() => '/fake/configDir'),
}))

const mockRoot = vi.mocked(getWorkspaceRoot)
const mockConfigDir = vi.mocked(getAppConfigDir)

let tempDirs: string[] = []

async function makeRoot(withFile: 'content' | 'directory' | 'none'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-wsctx-'))
  tempDirs.push(root)
  const target = join(root, C().paths.workspaceInstructionsFile)
  if (withFile === 'content') await writeFile(target, '# 全局指令', 'utf-8')
  else if (withFile === 'directory') await mkdir(target, { recursive: true })
  return root
}

beforeEach(() => {
  mockRoot.mockReset()
  mockConfigDir.mockReset()
  mockConfigDir.mockReturnValue('/fake/configDir')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of tempDirs) await rmWithRetry(dir)
  tempDirs = []
})

describe('globalInstructionsPath', () => {
  it('工作空间已初始化：路径为根下 AGENTS.md', async () => {
    mockRoot.mockResolvedValue('/fake/workspace')
    expect(await globalInstructionsPath()).toBe(join('/fake/workspace', C().paths.workspaceInstructionsFile))
  })

  it('工作空间未初始化：回退用户配置目录遗留位置', async () => {
    mockRoot.mockResolvedValue(null)
    expect(await globalInstructionsPath()).toBe(join('/fake/configDir', C().paths.workspaceInstructionsFile))
  })
})

describe('readGlobalInstructions', () => {
  it('文件存在返回内容', async () => {
    mockRoot.mockResolvedValue(await makeRoot('content'))
    expect(await readGlobalInstructions()).toBe('# 全局指令')
  })

  it('文件缺失（ENOENT）静默返回 null（未创建 AGENTS.md 是常态）', async () => {
    mockRoot.mockResolvedValue(await makeRoot('none'))
    expect(await readGlobalInstructions()).toBeNull()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('其他故障（EISDIR）留痕后按缺失降级 null', async () => {
    // 同名目录触发 readFile EISDIR（非 ENOENT 的真实故障形态）
    mockRoot.mockResolvedValue(await makeRoot('directory'))
    expect(await readGlobalInstructions()).toBeNull()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(vi.mocked(console.warn).mock.calls[0][0]).toContain('代理指令文件读取失败')
  })
})

describe('系统提示注入点', () => {
  it('injectDirectoryGuide：guide 非 null 时按 C() 优先级注册', () => {
    const context = vi.fn()
    injectDirectoryGuide({ context }, '目录指南正文')
    expect(context).toHaveBeenCalledWith({
      name: 'inkmind:directory-guide',
      order: C().limits.directoryGuideOrder,
      text: '目录指南正文',
    })
  })

  it('injectDirectoryGuide：guide 为 null 不注入', () => {
    const context = vi.fn()
    injectDirectoryGuide({ context }, null)
    expect(context).not.toHaveBeenCalled()
  })

  it('injectTaskScopePolicy：非空文本按 C() 优先级注册系统提示段', () => {
    const section = vi.fn()
    injectTaskScopePolicy({ section }, '任务范围正文')
    expect(section).toHaveBeenCalledWith({
      name: 'inkmind:task-scope-policy',
      order: C().limits.taskScopePolicyOrder,
      text: '任务范围正文',
    })
  })

  it('injectTaskScopePolicy：null 与空串不注入', () => {
    const section = vi.fn()
    injectTaskScopePolicy({ section }, null)
    injectTaskScopePolicy({ section }, '')
    expect(section).not.toHaveBeenCalled()
  })

  it('injectReadPolicy：非空文本按 C() 优先级注册系统提示段', () => {
    const section = vi.fn()
    injectReadPolicy({ section }, '读取范围正文')
    expect(section).toHaveBeenCalledWith({
      name: 'inkmind:read-policy',
      order: C().limits.readPolicyOrder,
      text: '读取范围正文',
    })
  })

  it('injectReadPolicy：null 与空串不注入', () => {
    const section = vi.fn()
    injectReadPolicy({ section }, null)
    injectReadPolicy({ section }, '')
    expect(section).not.toHaveBeenCalled()
  })

  it('injectWordCountPolicy：装配期算好的文本按优先级注册，文本原样透传', () => {
    const context = vi.fn()
    injectWordCountPolicy({ context }, '区间文本 2100-2500')
    expect(context).toHaveBeenCalledTimes(1)
    const arg = context.mock.calls[0][0]
    expect(arg.name).toBe('inkmind:word-count-policy')
    expect(arg.order).toBe(C().limits.wordCountPolicyOrder)
    expect(arg.text).toBe('区间文本 2100-2500')
  })

  it('injectWordCountPolicy：文本为 null 不注入（非写作代理与区间缺失共此路径）', () => {
    const context = vi.fn()
    injectWordCountPolicy({ context }, null)
    expect(context).not.toHaveBeenCalled()
  })

  it('injectWritingPolicy：正文格式与冲突优先级作为硬规则段注入（不依赖 AGENTS.md）', () => {
    const section = vi.fn()
    injectWritingPolicy({ section }, 'novel')
    expect(section).toHaveBeenCalledTimes(1)
    const arg = section.mock.calls[0][0]
    expect(arg.name).toBe('inkmind:writing-policy')
    expect(arg.order).toBe(C().limits.writingPolicyOrder)
    expect(arg.text).toContain('段落之间不得出现任何空白行')
    expect(arg.text).toContain('世界观设定 > 角色设定 > 总纲 > 卷纲 > 章纲 > 正文/伏笔')
    expect(arg.text).toContain('导入保真例外')
  })

  it('injectWritingPolicy：按领域注入剧本硬规则，非作品会话不注入', () => {
    const section = vi.fn()
    injectWritingPolicy({ section }, 'screenplay')
    expect(section).toHaveBeenCalledTimes(1)
    expect(section.mock.calls[0][0].text).toContain('剧本设定')
    const empty = vi.fn()
    injectWritingPolicy({ section: empty }, null)
    expect(empty).not.toHaveBeenCalled()
  })
})

describe('POSIX 平台分支（platform 打桩）', () => {
  // 反斜杠归一与小写化仅限 win32：POSIX 上反斜杠是合法文件名字符、文件系统大小写敏感
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor)
  })

  it('normalizeContextPath 保留反斜杠，contextPathKey 保持大小写', () => {
    expect(normalizeContextPath('正文\\第一章.txt')).toBe('正文\\第一章.txt')
    const key = contextPathKey('/工作空间', 'A.TXT')
    expect(key).toContain('A.TXT')
  })
})
