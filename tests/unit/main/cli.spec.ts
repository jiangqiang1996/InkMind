/**
 * ink-mind CLI（main/cli.ts）契约单测：命令面解析、输出形状、退出码与 run 的装配/直写/事件流。
 *
 * 覆盖：
 * - 用法面：无命令/帮助/版本/未知命令的退出码与输出通道（stdout/stderr）；
 * - config path（JSON 路径清单；工作空间未初始化中文失败）、config dump（关键常量段）、未知子命令；
 * - novel list/create/delete（含 --author/--keep-files 透传与缺参用法错误）；
 * - skills list/install/remove/disable/enable（启用态由停用清单派生；缺参用法错误）；
 * - run：非 JSON 流式正文与尾部换行、--json NDJSON（text/tool/final）、缺小说/未知小说、
 *   无小说回落全局会话面、直写回调经 writeAgentFile（基线=现有内容）、运行错误退出码 1。
 *
 * 依赖边界：除纯解析外全部经 mock 收口（各主进程模块桩化），不触真实磁盘/模型/网络。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { join, resolve } from 'node:path'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import { C } from '../../../src/shared/app-config.js'

const mockGetWorkspaceRoot = vi.hoisted(() => vi.fn())
const mockGetAppConfigPath = vi.hoisted(() => vi.fn(() => 'C:/ud/config.json'))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigPath: mockGetAppConfigPath,
}))

const mockListNovels = vi.hoisted(() => vi.fn())
const mockCreateNovel = vi.hoisted(() => vi.fn())
const mockDeleteNovel = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  listNovels: mockListNovels,
  // 记录级查询与列表共用同一桩数据（生产这两个入口读同一份记录）
  listNovelRecords: mockListNovels,
  getNovelRecord: async (_root: string, novelId: string) =>
    (await mockListNovels()).find((novel: { id: string }) => novel.id === novelId) ?? null,
  createNovel: mockCreateNovel,
  deleteNovel: mockDeleteNovel,
  validateNovelDisplayName: (name: unknown) => {
    const text = String(name ?? '').trim()
    if (text.length > C().validation.novelNameMaxLength) throw new Error(`小说名称不能超过 ${C().validation.novelNameMaxLength} 字符`)
    return text
  },
  validateAuthorName: (author: unknown) => {
    const text = String(author ?? '').trim()
    if (text.length > C().validation.authorNameMaxLength) throw new Error(`作者名不能超过 ${C().validation.authorNameMaxLength} 字符`)
    return text
  },
}))

const mockListSkillFiles = vi.hoisted(() => vi.fn())
const mockLoadDisabledSkills = vi.hoisted(() => vi.fn())
const mockSetSkillDisabled = vi.hoisted(() => vi.fn())
const mockInstallSkills = vi.hoisted(() => vi.fn())
const mockUninstallSkill = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/skills/skills-manager.js', () => ({
  listSkillFiles: mockListSkillFiles,
  loadDisabledSkills: mockLoadDisabledSkills,
  setSkillDisabled: mockSetSkillDisabled,
  installSkillsFromDirectory: mockInstallSkills,
  uninstallSkill: mockUninstallSkill,
}))

vi.mock('../../../src/main/app-version.js', () => ({ resolveAppVersion: () => '9.9.9-test' }))
vi.mock('../../../src/main/agent/agent-presets.js', () => ({ buildAgentPersona: vi.fn(async () => ({ prefix: '人设', suffix: '' })) }))
vi.mock('../../../src/main/agent/agent-write.js', () => ({
  writeAgentFile: vi.fn(async () => ({
    filePath: 'novel/正文/0001-开端.txt',
    novelId: 'nv-1',
    cwd: 'C:/ws/nv-1',
    fileChange: { versionId: '', filePath: 'novel/正文/0001-开端.txt', lineChanges: 0, operation: 'replace', addedLines: 0, removedLines: 0 },
  })),
  WriteOkHistoryFailedError: class WriteOkHistoryFailedError extends Error {},
}))

// ── 扩展命令面（novel export/import、REPL）依赖桩 ──
const mockCollectBookChapters = vi.hoisted(() => vi.fn())
const mockWriteBookTxt = vi.hoisted(() => vi.fn(async (_targetPath: string, _bookName: string, _chapters: unknown[]): Promise<void> => {}))
vi.mock('../../../src/main/fs/book-export.js', () => ({
  collectBookChapters: mockCollectBookChapters,
  writeBookTxt: mockWriteBookTxt,
}))
vi.mock('../../../src/main/fs/transfer.js', () => ({
  sanitizeFileName: (name: string, fallback: string) => (name || fallback).replace(/[\\/:*?"<>|]/g, '_'),
}))
const mockListCustomAgents = vi.hoisted(() => vi.fn(async () => [] as Array<{ id: string }>))
vi.mock('../../../src/main/fs/custom-agent-store.js', () => ({ listCustomAgents: mockListCustomAgents }))
const mockResolveImportSources = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/agent/import-staging.js', () => ({ resolveImportSources: mockResolveImportSources, isImportRunning: () => false, isImportBusy: async () => false }))
const mockRegisterImportIntent = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/agent/global-mount-registry.js', () => ({ registerImportIntent: mockRegisterImportIntent }))
const mockAssertAgentScopeForList = vi.hoisted(() => vi.fn(async () => {}))
const mockAssertAgentScopeForNovel = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../../src/main/ipc/agent-scope.js', () => ({
  assertAgentScopeForList: mockAssertAgentScopeForList,
  assertAgentScopeForNovel: mockAssertAgentScopeForNovel,
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))
// 落盘事实回读桩：默认透传真实实现（文件不存在返回 null），throwOnce 供「回读失败」分支定向注入
const mockReadText = vi.hoisted(() => ({ throwOnce: false }))
vi.mock('../../../src/main/fs/read-text.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/read-text.js')>()
  return {
    ...actual,
    readTextIfExists: async (path: string) => {
      if (mockReadText.throwOnce) {
        mockReadText.throwOnce = false
        throw new Error('落盘事实回读失败（测试）')
      }
      return actual.readTextIfExists(path)
    },
  }
})
const mockExistsSync = vi.hoisted(() => vi.fn(() => false))
const mockStatSync = vi.hoisted(() => vi.fn((): { isDirectory: () => boolean } => ({ isDirectory: () => false })))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: mockExistsSync, statSync: mockStatSync }
})

interface FakeEvent { type: string; [key: string]: unknown }
const mockSdk = vi.hoisted(() => ({
  events: [] as Array<FakeEvent>,
  lastOptions: null as Record<string, unknown> | null,
  runError: null as { message: string; code?: string } | null,
  disposed: 0,
  /** 会话终局原因（'max-tokens' 驱动 promptWithContinuation 的续写守卫闭包） */
  turnEndReason: 'completed',
  /** 最近一次会话提示词（模板替换断言用） */
  lastPromptText: '',
  /** dispose 拒绝桩：CLI 的 finally 必须吞掉销毁失败并按任务结果收口 */
  disposeRejects: false,
  /** 会话 prompt 返回的正文（空串用于驱动 max-tokens 无产出续写守卫） */
  promptText: 'ok',
}))
vi.mock('../../../src/main/agent/dsh-runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/dsh-runtime.js')>()
  return {
    ...actual,
    getDshRuntime: vi.fn(async () => ({})),
    createDshSession: vi.fn(async (options: Record<string, unknown>) => {
      mockSdk.lastOptions = options
      let subscriber: ((event: FakeEvent) => void) | null = null
      return {
        subscribe: (cb: (event: FakeEvent) => void) => { subscriber = cb; return () => { subscriber = null } },
        prompt: async (text?: string) => {
          mockSdk.lastPromptText = String(text ?? '')
          for (const event of mockSdk.events) subscriber?.(event)
          return { text: mockSdk.promptText, interrupted: false }
        },
        abort: () => {},
        dispose: async () => {
          mockSdk.disposed += 1
          if (mockSdk.disposeRejects) throw new Error('会话销毁失败')
        },
        lastRunError: () => mockSdk.runError,
        lastTurnEndReason: () => mockSdk.turnEndReason,
        steer: () => 'x', followup: () => 'x', removePending: () => true,
        pending: () => ({ nextStep: [], nextTurn: [] }),
        sessionSeq: () => 0, forkSeedThrough: () => [], snapshotPrefix: () => [], anchorSeqOfUserMessage: () => undefined,
        runCommand: async () => ({ success: true }),
      }
    }),
  }
})

import { writeAgentFile, WriteOkHistoryFailedError } from '../../../src/main/agent/agent-write.js'
import { runCli, parseCliArgs, tokenizeCliLine } from '../../../src/main/cli.js'

interface Capture { stdout: string[]; stderr: string[]; raw: string[] }
interface CaptureIo {
  stdout: (l: string) => void
  stderr: (l: string) => void
  raw: (c: string) => void
  readLine?: (prompt: string) => Promise<string | null>
}
/** 输出捕获 io；options.lines 提供 readLine（REPL 注入面） */
function makeIo(options: { lines?: Array<string | null> } = {}): Capture & { io: CaptureIo } {
  const capture: Capture = { stdout: [], stderr: [], raw: [] }
  const io: CaptureIo = {
    stdout: line => { capture.stdout.push(line) },
    stderr: line => { capture.stderr.push(line) },
    raw: chunk => { capture.raw.push(chunk) },
  }
  if (options.lines) {
    const queue = [...options.lines]
    io.readLine = async () => (queue.length > 0 ? queue.shift()! : null)
  }
  return { ...capture, io }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetWorkspaceRoot.mockResolvedValue('C:/ws')
  mockListNovels.mockResolvedValue([{ id: 'nv-1', name: '书甲', author: '甲', chapterCount: 3, path: 'C:/ws/nv-1', importState: undefined }])
  mockLoadDisabledSkills.mockResolvedValue([])
  mockListSkillFiles.mockResolvedValue([
    { id: 'write-body', name: '写正文', source: 'workspace' },
    { id: 'web-research', name: '联网检索', source: 'workspace' },
  ])
  mockSdk.events = []
  mockSdk.lastOptions = null
  mockSdk.runError = null
  mockSdk.disposed = 0
  mockSdk.turnEndReason = 'completed'
  mockSdk.lastPromptText = ''
  mockSdk.disposeRejects = false
  mockSdk.promptText = 'ok'
  mockExistsSync.mockReturnValue(false)
  mockStatSync.mockReturnValue({ isDirectory: () => false })
  mockReadText.throwOnce = false
})

describe('解析与用法面', () => {
  it('parseCliArgs 分离位置参数与 --键 值/--开关', () => {
    const parsed = parseCliArgs(['run', '写点东西', '--agent', 'novel-writer', '--json'])
    expect(parsed.positional).toEqual(['run', '写点东西'])
    expect(parsed.flags.get('agent')).toBe('novel-writer')
    expect(parsed.flags.get('json')).toBe(true)
  })

  it('parseCliArgs 支持 --键=值 形态：值以 -- 开头或为空串时是唯一表达方式', () => {
    const parsed = parseCliArgs(['novel', 'import', '--input=--force', '--out='])
    expect(parsed.positional).toEqual(['novel', 'import'])
    expect(parsed.flags.get('input')).toBe('--force')
    expect(parsed.flags.get('out')).toBe('')
    // 等号形态不受「下一个 token 以 -- 开头吞成布尔开关」影响
    const mixed = parseCliArgs(['export', '--out', '书.txt', '--novel=n1'])
    expect(mixed.flags.get('out')).toBe('书.txt')
    expect(mixed.flags.get('novel')).toBe('n1')
  })

  it('无命令打印用法并退出 2；help 退出 0；version 打印版本', async () => {
    const a = makeIo()
    expect(await runCli([], a.io)).toBe(2)
    expect(a.stdout.join('\n')).toContain('inkmind')
    const b = makeIo()
    expect(await runCli(['--help'], b.io)).toBe(0)
    const c = makeIo()
    expect(await runCli(['version'], c.io)).toBe(0)
    expect(c.stdout[0]).toBe('9.9.9-test')
  })

  it('有效命令携带 --help：同一份用法清单短路输出，退出 0（不执行命令本体）', async () => {
    const io = makeIo()
    expect(await runCli(['version', '--help'], io.io)).toBe(0)
    expect(io.stdout.join('\n')).toContain('inkmind')
    // 短路优先于命令分派：版本号不落输出
    expect(io.stdout.join('\n')).not.toContain('9.9.9-test')
  })

  it('未知命令：stderr 中文原因 + 用法提示，退出 2', async () => {
    const io = makeIo()
    expect(await runCli(['nope'], io.io)).toBe(2)
    expect(io.stderr[0]).toContain('未知命令：nope')
    expect(io.stderr[1]).toContain('--help')
  })

  it('工作空间未初始化：业务失败退出 1（config path）', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const io = makeIo()
    expect(await runCli(['config', 'path'], io.io)).toBe(1)
    expect(io.stderr[0]).toContain('工作空间未初始化')
  })
})

describe('config / novel / skills 命令面', () => {
  it('config path 输出 JSON 路径清单；config dump 输出关键常量；未知子命令退出 2', async () => {
    const pathIo = makeIo()
    expect(await runCli(['config', 'path'], pathIo.io)).toBe(0)
    const parsed = JSON.parse(pathIo.stdout.join('\n')) as Record<string, string>
    expect(parsed.workspaceRoot).toBe('C:/ws')
    expect(parsed.settingsFile).toContain('.inkmind')
    expect(parsed.agentPresetsFile).toContain('agent-presets.yml')
    expect(parsed.agentPresetsFile).toContain('.inkmind')
    expect(parsed.skillsDir).toContain('skills')

    const dumpIo = makeIo()
    expect(await runCli(['config', 'dump'], dumpIo.io)).toBe(0)
    const dump = JSON.parse(dumpIo.stdout.join('\n')) as { builtinTools: Array<{ id: string; toolName: string }>; agents: string[] }
    expect(dump.builtinTools.map(item => item.id)).toEqual(['jiang_de_kuai', 'zhuque', 'writing_params'])
    expect(dump.builtinTools.map(item => item.toolName)).toEqual(['humanize_text', 'detect_ai_text', ''])
    expect(dump.agents.length).toBeGreaterThan(0)

    const bad = makeIo()
    expect(await runCli(['config', 'nope'], bad.io)).toBe(2)
  })

  it('novel list/create/delete：透传参数并输出结果；缺名退出 2', async () => {
    const listIo = makeIo()
    expect(await runCli(['novel', 'list'], listIo.io)).toBe(0)
    expect(JSON.parse(listIo.stdout.join('\n'))[0]).toMatchObject({ id: 'nv-1', name: '书甲' })

    mockCreateNovel.mockResolvedValue({ id: 'nv-2', name: '新书', path: 'C:/ws/nv-2' })
    const createIo = makeIo()
    expect(await runCli(['novel', 'create', '新书', '--author', '乙'], createIo.io)).toBe(0)
    expect(mockCreateNovel).toHaveBeenCalledWith('C:/ws', { name: '新书', author: '乙' }, 'C:/ud/config.json')
    // 作者名走 authorNameMaxLength（255），不受书名 50 字上限约束
    const longAuthor = '甲'.repeat(80)
    const longAuthorIo = makeIo()
    expect(await runCli(['novel', 'create', '新书', '--author', longAuthor], longAuthorIo.io)).toBe(0)
    expect(mockCreateNovel).toHaveBeenLastCalledWith('C:/ws', { name: '新书', author: longAuthor }, 'C:/ud/config.json')

    const deleteIo = makeIo()
    expect(await runCli(['novel', 'delete', 'nv-1', '--keep-files'], deleteIo.io)).toBe(0)
    expect(mockDeleteNovel).toHaveBeenCalledWith('C:/ws', 'nv-1', false, 'C:/ud/config.json')

    // 布尔开关显式 true/false 均可解析；非法取值是用法错误且不得落盘删除
    const deleteFalseIo = makeIo()
    expect(await runCli(['novel', 'delete', 'nv-1', '--keep-files=false'], deleteFalseIo.io)).toBe(0)
    expect(mockDeleteNovel).toHaveBeenLastCalledWith('C:/ws', 'nv-1', true, 'C:/ud/config.json')
    const deleteTrueIo = makeIo()
    expect(await runCli(['novel', 'delete', 'nv-1', '--keep-files=true'], deleteTrueIo.io)).toBe(0)
    expect(mockDeleteNovel).toHaveBeenLastCalledWith('C:/ws', 'nv-1', false, 'C:/ud/config.json')
    const badBool = makeIo()
    expect(await runCli(['novel', 'delete', 'nv-1', '--keep-files=maybe'], badBool.io)).toBe(2)
    expect(badBool.stderr[0]).toContain('只接受布尔开关')
    expect(mockDeleteNovel).toHaveBeenCalledTimes(3)

    const missing = makeIo()
    expect(await runCli(['novel', 'create'], missing.io)).toBe(2)
    expect(missing.stderr[0]).toContain('缺少书名')
    const badSub = makeIo()
    expect(await runCli(['novel', 'nope'], badSub.io)).toBe(2)
  })

  it('novel delete 在途任务守卫：记录态 importing（任一进程的在途导入）拒绝删除且不动盘', async () => {
    // CLI 进程看不见桌面端的内存登记，守卫按磁盘事实裁决（记录态 + 跨进程租约，
    // 租约在 cli.spec 里替身恒 false，此处钉记录态分支）
    mockListNovels.mockResolvedValue([{ id: 'nv-1', name: '书甲', chapterCount: 3, path: 'C:/ws/nv-1', importState: 'importing' }])
    const busyIo = makeIo()
    expect(await runCli(['novel', 'delete', 'nv-1'], busyIo.io)).toBe(1)
    expect(busyIo.stderr.join('')).toContain(C().novelListUi.deleteDialog.busyHint)
    expect(mockDeleteNovel).not.toHaveBeenCalled()
  })

  it('skills list/install/remove/disable/enable：启用态由停用清单派生；缺参退出 2', async () => {
    mockLoadDisabledSkills.mockResolvedValue(['web-research'])
    const listIo = makeIo()
    expect(await runCli(['skills', 'list'], listIo.io)).toBe(0)
    const rows = JSON.parse(listIo.stdout.join('\n')) as Array<{ id: string; enabled: boolean }>
    expect(rows).toEqual([
      { id: 'write-body', name: '写正文', enabled: true, source: 'workspace' },
      { id: 'web-research', name: '联网检索', enabled: false, source: 'workspace' },
    ])

    mockInstallSkills.mockResolvedValue({ installed: [{ id: 'demo' }], skipped: [] })
    const installIo = makeIo()
    expect(await runCli(['skills', 'install', 'C:/pkgs'], installIo.io)).toBe(0)
    expect(mockInstallSkills).toHaveBeenCalledWith(join('C:/ws', INKMIND_DIR), 'C:/pkgs')

    for (const [sub, expected] of [['remove', undefined], ['disable', true], ['enable', false]] as const) {
      const io = makeIo()
      expect(await runCli(['skills', sub, 'write-body'], io.io)).toBe(0)
      if (sub === 'remove') expect(mockUninstallSkill).toHaveBeenCalledWith(join('C:/ws', INKMIND_DIR), 'write-body')
      else expect(mockSetSkillDisabled).toHaveBeenCalledWith(join('C:/ws', INKMIND_DIR), 'write-body', expected)
    }

    const missing = makeIo()
    expect(await runCli(['skills', 'remove'], missing.io)).toBe(2)
    expect(missing.stderr[0]).toContain('缺少技能 id')
    const badSub = makeIo()
    expect(await runCli(['skills', 'nope'], badSub.io)).toBe(2)
  })
})

describe('run 一次性任务', () => {
  it('非 JSON：正文流式写 raw、结束补换行；装配带小说域 scope 与观察台账写入车道', async () => {
    mockSdk.events = [{ type: 'text_delta', delta: '你好' }, { type: 'text_delta', delta: '，世界' }]
    const io = makeIo()
    expect(await runCli(['run', '打个招呼'], io.io)).toBe(0)
    expect(io.raw.join('')).toBe('你好，世界\n')
    const options = mockSdk.lastOptions as {
      scope: { novelId: string; hostSurface: string }
      cwd: string
      onWrite: (params: Record<string, unknown>) => Promise<{ filePath: string }>
      onRead: (observation: { relPath: string; content: string }) => void
      getWriteBaseline: (relPath: string) => Promise<string | null>
    }
    expect(options.scope).toMatchObject({ novelId: 'nv-1', hostSurface: 'novel' })
    expect(options.cwd).toBe('C:/ws/nv-1')
    // 观察台账语义：未观察 → 基线 null（既有文件按「必须仍不存在」裁决）
    await expect(options.getWriteBaseline('正文/0001-开端.txt')).resolves.toBeNull()
    const written = await options.onWrite({ relPath: '正文/0001-开端.txt', content: '正文', agentId: 'novel-general', taskId: 't' })
    expect(written.filePath).toBe('novel/正文/0001-开端.txt')
    expect(writeAgentFile).toHaveBeenCalledWith(expect.objectContaining({ baseline: null, relPath: '正文/0001-开端.txt' }))
    // 写成功后按落盘事实回填台账（落盘文件不存在时回落请求内容），下一次写入基线跟着走；
    // onRead 观察同样入台账并覆盖先写（最近一次胜出）
    await expect(options.getWriteBaseline('正文/0001-开端.txt')).resolves.toBe('正文')
    await options.onWrite({ relPath: '正文/0001-开端.txt', content: '正文二', agentId: 'novel-general', taskId: 't' })
    expect(writeAgentFile).toHaveBeenLastCalledWith(expect.objectContaining({ baseline: '正文', relPath: '正文/0001-开端.txt' }))
    options.onRead({ relPath: '正文/0001-开端.txt', content: '模型刚读到的' })
    await expect(options.getWriteBaseline('正文/0001-开端.txt')).resolves.toBe('模型刚读到的')
    expect(mockSdk.disposed).toBe(1)
  })

  it('直写车道错误面：非法路径拒绝；回填读失败按请求内容兜底；部分成功（历史提交失败）按落盘事实回填再上抛', async () => {
    mockSdk.events = [{ type: 'text_delta', delta: 'A' }]
    const io = makeIo()
    expect(await runCli(['run', '任务'], io.io)).toBe(0)
    const options = mockSdk.lastOptions as {
      onWrite: (params: Record<string, unknown>) => Promise<{ filePath: string }>
      getWriteBaseline: (relPath: string) => Promise<string | null>
    }
    // 非法路径在触 writeAgentFile 前拒绝（不产生任何落盘）
    await expect(options.onWrite({ relPath: '../escape.txt', content: 'x', agentId: 'novel-general', taskId: 't' }))
      .rejects.toThrow('写入目标路径无效')
    expect(writeAgentFile).not.toHaveBeenCalled()

    const okResult = {
      filePath: 'novel/正文/0001-开端.txt', novelId: 'nv-1', cwd: 'C:/ws/nv-1',
      fileChange: { versionId: '', filePath: 'novel/正文/0001-开端.txt', lineChanges: 0, operation: 'replace' as const, addedLines: 0, removedLines: 0 },
    }
    // 写成功但落盘事实回读失败：按请求内容回填台账并照常返回（回读失败只留痕不冒泡）
    vi.mocked(writeAgentFile).mockResolvedValueOnce(okResult as never)
    mockReadText.throwOnce = true
    await expect(options.onWrite({ relPath: '正文/0001-开端.txt', content: '正文A', agentId: 'novel-general', taskId: 't' }))
      .resolves.toEqual({ filePath: okResult.filePath })
    await expect(options.getWriteBaseline('正文/0001-开端.txt')).resolves.toBe('正文A')
    // 部分成功（磁盘已落、仅历史提交失败）：回读落盘事实回填基线后原样上抛。
    // 构造参数按真实类形状给齐（message/fileChange/cwd）；mock 类不消费参数，
    // Object.assign 仍负责把摘要挂到实例上（被测代码按鸭子类型读取）
    const whf = Object.assign(
      new WriteOkHistoryFailedError('历史提交失败（测试）', okResult.fileChange, okResult.cwd),
      { cwd: okResult.cwd, fileChange: okResult.fileChange },
    )
    vi.mocked(writeAgentFile).mockRejectedValueOnce(whf)
    await expect(options.onWrite({ relPath: '正文/0001-开端.txt', content: '正文B', agentId: 'novel-general', taskId: 't' }))
      .rejects.toThrow('历史提交失败（测试）')
    await expect(options.getWriteBaseline('正文/0001-开端.txt')).resolves.toBe('正文B')
    // 部分成功且回读也失败：按请求内容兜底（不把陈旧基线留给下一次写入）
    vi.mocked(writeAgentFile).mockRejectedValueOnce(
      Object.assign(
        new WriteOkHistoryFailedError('历史提交失败（测试二）', okResult.fileChange, okResult.cwd),
        { cwd: okResult.cwd, fileChange: okResult.fileChange },
      ))
    mockReadText.throwOnce = true
    await expect(options.onWrite({ relPath: '正文/0001-开端.txt', content: '正文C', agentId: 'novel-general', taskId: 't' }))
      .rejects.toThrow('历史提交失败（测试二）')
    await expect(options.getWriteBaseline('正文/0001-开端.txt')).resolves.toBe('正文C')
  })

  it('--json：NDJSON 事件流（text/tool/final）', async () => {
    mockSdk.events = [
      { type: 'text_delta', delta: 'A' },
      { type: 'tool_start', tool: 'read' },
      { type: 'tool_end', tool: 'read', success: true },
    ]
    const io = makeIo()
    expect(await runCli(['run', '任务', '--json'], io.io)).toBe(0)
    const lines = io.stdout.map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines).toEqual([
      { type: 'text', text: 'A' },
      { type: 'tool', phase: 'start', tool: 'read' },
      { type: 'tool', phase: 'end', tool: 'read', success: true },
      { type: 'final', interrupted: false },
    ])
  })

  it('无小说：回落到全局会话面（hostSurface=list）；未知 --novel 退出 1', async () => {
    mockListNovels.mockResolvedValue([])
    const io = makeIo()
    expect(await runCli(['run', '任务'], io.io)).toBe(0)
    const options = mockSdk.lastOptions as { scope: { novelId: string; hostSurface: string }; cwd: string }
    expect(options.scope.hostSurface).toBe('list')
    expect(options.cwd).toBe('C:/ws')

    mockListNovels.mockResolvedValue([{ id: 'nv-1', name: '书甲', chapterCount: 0, path: 'C:/ws/nv-1' }])
    const bad = makeIo()
    expect(await runCli(['run', '任务', '--novel', 'nv-404'], bad.io)).toBe(1)
    expect(bad.stderr[0]).toContain('未找到小说：nv-404')
  })

  it('--agent：已注册内置/自定义代理可用；未注册代理拒绝（不静默降级为零工具默认人设）', async () => {
    mockListCustomAgents.mockResolvedValueOnce([{ id: 'my-run-agent' }])
    const custom = makeIo()
    expect(await runCli(['run', '任务', '--agent', 'my-run-agent'], custom.io)).toBe(0)
    expect((mockSdk.lastOptions as { agentId: string }).agentId).toBe('my-run-agent')
    expect(mockAssertAgentScopeForNovel).toHaveBeenLastCalledWith('my-run-agent', undefined)

    const bad = makeIo()
    expect(await runCli(['run', '任务', '--agent', 'nope'], bad.io)).toBe(1)
    expect(bad.stderr[0]).toContain('代理无效：nope')
  })

  it('run 走小说域作用域/作品类型裁决：按目标小说 kind 校验；无小说走列表域裁决', async () => {
    mockListNovels.mockResolvedValue([{ id: 'nv-1', name: '剧本甲', chapterCount: 0, path: 'C:/ws/nv-1', kind: 'screenplay' }])
    expect(await runCli(['run', '任务', '--agent', 'novel-writer'], makeIo().io)).toBe(0)
    expect(mockAssertAgentScopeForNovel).toHaveBeenLastCalledWith('novel-writer', 'screenplay')

    mockAssertAgentScopeForNovel.mockRejectedValueOnce(new Error('代理「写作」不适用于当前剧本项目'))
    const denied = makeIo()
    expect(await runCli(['run', '任务', '--agent', 'novel-writer'], denied.io)).toBe(1)
    expect(denied.stderr[0]).toContain('不适用于当前剧本项目')

    mockListNovels.mockResolvedValue([])
    expect(await runCli(['run', '任务'], makeIo().io)).toBe(0)
    expect(mockAssertAgentScopeForList).toHaveBeenLastCalledWith(C().globalAssistant.agentId)
    mockAssertAgentScopeForList.mockRejectedValueOnce(new Error('代理「全局助手」不可在列表页使用'))
    const listDenied = makeIo()
    expect(await runCli(['run', '任务'], listDenied.io)).toBe(1)
    expect(listDenied.stderr[0]).toContain('不可在列表页使用')
  })

  it('运行失败时退出码 1 并回显原因', async () => {
    mockSdk.runError = { message: '网关 500' }
    const failed = makeIo()
    expect(await runCli(['run', '任务'], failed.io)).toBe(1)
    expect(failed.stderr[0]).toContain('模型调用失败：网关 500')
  })

  it('max-tokens 截断且无可见产出：续写守卫闭包被求值并同会话续写；结束补空行', async () => {
    // 截断 + 无产出驱动 promptWithContinuation 的 hasOutput/aborted 两个守卫闭包（都取值为假 → 续写）
    mockSdk.turnEndReason = 'max-tokens'
    mockSdk.promptText = ''
    const io = makeIo()
    expect(await runCli(['run', '任务'], io.io)).toBe(0)
    // 无流式产出：非 JSON 模式补一行空行（与有产出时的尾部换行对称）
    expect(io.stdout).toEqual([''])
    expect(mockSdk.disposed).toBe(1)
  })

  it('会话销毁失败被吞：任务结果照常收口（退出码不受 finally 影响）', async () => {
    mockSdk.events = [{ type: 'text_delta', delta: '好' }]
    mockSdk.disposeRejects = true
    const io = makeIo()
    expect(await runCli(['run', '任务'], io.io)).toBe(0)
    expect(io.raw.join('')).toBe('好\n')
    expect(mockSdk.disposed).toBe(1)
  })
})

describe('novel export 整书导出', () => {
  it('导出成功：章节收集 + 写盘 + JSON 回执；缺省输出到当前目录 <书名>.txt', async () => {
    mockCollectBookChapters.mockResolvedValue([{ name: '第1章', body: 'x' }])
    const outPath = resolve('C:/out/book.txt')
    const io = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1', '--out', 'C:/out/book.txt'], io.io)).toBe(0)
    expect(mockCollectBookChapters).toHaveBeenCalledWith('C:/ws/nv-1')
    expect(mockWriteBookTxt).toHaveBeenCalledWith(outPath, '书甲', [{ name: '第1章', body: 'x' }])
    expect(JSON.parse(io.stdout.join('\n'))).toEqual({ exported: outPath, novel: 'nv-1', chapters: 1 })

    const def = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1'], def.io)).toBe(0)
    const lastOut = mockWriteBookTxt.mock.calls.at(-1)![0] as string
    expect(lastOut.endsWith('书甲.txt')).toBe(true)
  })

  it('目标已存在拒绝（--force 覆盖）；目录目标拒绝；空正文与未知小说失败', async () => {
    mockCollectBookChapters.mockResolvedValue([{ name: '第1章', body: 'x' }])
    mockExistsSync.mockReturnValue(true)
    const exists = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1', '--out', 'C:/out/book.txt'], exists.io)).toBe(1)
    expect(exists.stderr[0]).toContain('已存在')
    expect(mockWriteBookTxt).not.toHaveBeenCalled()

    const force = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1', '--out', 'C:/out/book.txt', '--force'], force.io)).toBe(0)
    expect(mockWriteBookTxt).toHaveBeenCalledTimes(1)

    const badOut = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1', '--out'], badOut.io)).toBe(2)
    expect(badOut.stderr[0]).toContain('--out 需要取值')

    mockStatSync.mockReturnValue({ isDirectory: () => true })
    const dir = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1', '--out', 'C:/out'], dir.io)).toBe(1)
    expect(dir.stderr[0]).toContain('不能是目录')

    mockExistsSync.mockReturnValue(false)
    mockCollectBookChapters.mockResolvedValue([])
    const empty = makeIo()
    expect(await runCli(['novel', 'export', 'nv-1'], empty.io)).toBe(1)
    expect(empty.stderr[0]).toContain('正文为空')

    const missing = makeIo()
    expect(await runCli(['novel', 'export', 'nv-404'], missing.io)).toBe(1)
    expect(missing.stderr[0]).toContain('未找到小说')
  })
})

describe('novel import 外部导入', () => {
  it('登记授权 + 全局助手一轮对话（模板替换、list 面、global-assistant 记账）', async () => {
    mockResolveImportSources.mockResolvedValue(['C:/src/a.txt', 'C:/src/b'])
    mockSdk.events = [{ type: 'text_delta', delta: '开始导入' }]
    const io = makeIo()
    expect(await runCli(['novel', 'import', 'C:/src/a.txt', 'C:/src/b'], io.io)).toBe(0)
    expect(mockResolveImportSources).toHaveBeenCalledWith(['C:/src/a.txt', 'C:/src/b'])
    // 授权登记键与随后对话轮同键（agent:<id>）
    expect(mockRegisterImportIntent).toHaveBeenCalledWith(`${C().paths.agentSessionPrefix}${C().globalAssistant.agentId}`, ['C:/src/a.txt', 'C:/src/b'])
    const options = mockSdk.lastOptions as { scope: { novelId: string; hostSurface: string }; cwd: string; feature: string }
    expect(options.cwd).toBe('C:/ws')
    expect(options.feature).toBe('global-assistant')
    expect(options.scope.hostSurface).toBe('list')
    expect(options.scope.novelId).toBe(C().globalAssistant.sessionId)
    expect(mockSdk.lastPromptText).toBe(C().novelImport.assistantTemplate.replace('{sources}', 'C:/src/a.txt、C:/src/b'))
    expect(io.raw.join('')).toContain('开始导入')
  })

  it('--agent 走列表域裁决；未知代理拒绝', async () => {
    mockResolveImportSources.mockResolvedValue(['C:/src/a.txt'])
    mockListCustomAgents.mockResolvedValue([{ id: 'my-list-agent' }])
    const io = makeIo()
    expect(await runCli(['novel', 'import', 'C:/src/a.txt', '--agent', 'my-list-agent'], io.io)).toBe(0)
    expect(mockAssertAgentScopeForList).toHaveBeenCalledWith('my-list-agent')

    const bad = makeIo()
    expect(await runCli(['novel', 'import', 'C:/src/a.txt', '--agent', 'nope'], bad.io)).toBe(1)
    expect(bad.stderr[0]).toContain('全局助手代理无效')
  })
})


describe('交互式 shell（REPL）', () => {
  it('banner/命令分派/help/空行/exit；未知命令只打印原因不退出', async () => {
    mockSdk.events = [{ type: 'text_delta', delta: '嗨' }]
    const io = makeIo({ lines: ['', '--help', 'version', 'nope', 'run 你好', 'help', 'exit'] })
    expect(await runCli([], io.io)).toBe(0)
    expect(io.stdout[0]).toContain('墨灵命令行')
    const joined = io.stdout.join('\n')
    expect(joined).toContain('9.9.9-test')
    expect(joined).toContain('inkmind')
    expect(io.stderr.join('\n')).toContain('未知命令：nope')
    expect(io.raw.join('')).toContain('嗨')
    expect(joined).toContain('再见')
  })

  it('交互行分词：引号分组、未闭合引号宽松处理', () => {
    expect(tokenizeCliLine('run "任务 文本" --json')).toEqual(['run', '任务 文本', '--json'])
    expect(tokenizeCliLine("novel create '书 名' --author 乙")).toEqual(['novel', 'create', '书 名', '--author', '乙'])
    expect(tokenizeCliLine('run "未闭合')).toEqual(['run', '未闭合'])
    expect(tokenizeCliLine('   ')).toEqual([])
  })

  it('quit 退出；EOF（null）自然收尾返回 0', async () => {
    const a = makeIo({ lines: ['quit'] })
    expect(await runCli([], a.io)).toBe(0)
    expect(a.stdout.join('\n')).toContain('再见')
    const b = makeIo({ lines: [] })
    expect(await runCli([], b.io)).toBe(0)
  })

  it('--help 或无 readLine 时不进入 REPL（保持一次性语义）', async () => {
    const help = makeIo({ lines: ['version'] })
    expect(await runCli(['--help'], help.io)).toBe(0)

    const plain = makeIo()
    expect(await runCli([], plain.io)).toBe(2)
  })
})
