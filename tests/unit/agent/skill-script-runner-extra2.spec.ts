/**
 * 技能脚本运行器（agent/skill-script-runner.ts）边界补充分支：
 *
 * - 清单声明面：pathArgs.commands 分命令规格、声明形状非法（invalid）、未声明可执行脚本、
 *   扩展名不在白名单；
 * - 脚本定位面：声明脚本缺失（realpath 失败）、声明脚本实为目录、stat 探测失败、
 *   技能包真实路径越出 skills 根、会话 cwd 不可解析；
 * - 路径参数归一面：空参/含 NUL、URL、含冒号相对路径、Windows UNC（POSIX 主机口径）、
 *   realpath 失败回落词法相对、悬空自环链接、realpath 非 ENOENT 故障、上溯到盘符根、
 *   路径选项的 --opt=value 与 arity 形态（含值缺位）。
 *
 * mock 手法：node:fs / node:path 委托包装，只在命中本用例目标路径时改变行为。
 * 子进程经 fork 桩替换，断言 spawn 前校验结果与转发参数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'
import type * as Path from 'node:path'
import {
  runSkillScript,
  SkillScriptBoundaryError,
  type ScriptChildLike,
  type ScriptFork,
} from '../../../src/main/agent/skill-script-runner.js'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockRealpathSync, mockLstatSync, mockReadlinkSync, mockStatSync, mockIsAbsolute, realFs, realPath } = vi.hoisted(() => ({
  mockRealpathSync: vi.fn(),
  mockLstatSync: vi.fn(),
  mockReadlinkSync: vi.fn(),
  mockStatSync: vi.fn(),
  mockIsAbsolute: vi.fn(),
  realFs: {} as Record<string, unknown>,
  realPath: {} as Record<string, unknown>,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  realFs.realpathSync = actual.realpathSync
  realFs.lstatSync = actual.lstatSync
  realFs.readlinkSync = actual.readlinkSync
  realFs.statSync = actual.statSync
  mockRealpathSync.mockImplementation(actual.realpathSync as never)
  mockLstatSync.mockImplementation(actual.lstatSync as never)
  mockReadlinkSync.mockImplementation(actual.readlinkSync as never)
  mockStatSync.mockImplementation(actual.statSync as never)
  return { ...actual, default: actual, realpathSync: mockRealpathSync, lstatSync: mockLstatSync, readlinkSync: mockReadlinkSync, statSync: mockStatSync }
})

// isAbsolute 只在 POSIX 主机收到 Windows UNC 路径这一条用例里改判，其余委托真实实现
const UNC_SAMPLE = '\\\\fileserver\\share\\secret.txt'
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof Path>()
  realPath.isAbsolute = actual.isAbsolute
  mockIsAbsolute.mockImplementation(actual.isAbsolute as never)
  return { ...actual, default: actual, isAbsolute: mockIsAbsolute }
})

interface Fixture {
  root: string
  cwd: string
  skillDir: string
  scriptPath: string
}

function fakeChild(): ScriptChildLike {
  const child = new EventEmitter() as unknown as ScriptChildLike & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => true
  return child
}

function finish(child: ScriptChildLike): void {
  const emitter = child as unknown as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  emitter.emit('exit', 0)
  emitter.stdout.emit('end')
  emitter.stderr.emit('end')
}

/** 造一个技能包：SKILL.md + skill.json 清单 + 一个已声明的 .mjs 脚本 */
async function createFixture(manifest: Record<string, unknown>, options: { scriptName?: string; withScript?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-skill-extra2-'))
  const cwd = join(root, 'workspace')
  const skillDir = join(cwd, '.inkmind', 'skills', 'demo')
  const scriptName = options.scriptName ?? 'run.mjs'
  const scriptPath = join(skillDir, 'scripts', scriptName)
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(skillDir, 'scripts'), { recursive: true })
  await writeFile(join(cwd, '正文', '第一章.txt'), '正文', 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), '测试技能', 'utf-8')
  if (options.withScript !== false) await writeFile(scriptPath, 'console.log("ok")', 'utf-8')
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify(manifest), 'utf-8')
  return { root, cwd, skillDir, scriptPath }
}

/** 跑一次脚本：fork 桩记录转发参数，子进程立即结束 */
function runCapture(path: string, args: string[], cwd: string, captured: string[][], extra: { allowUnmanagedScript?: boolean; authorizePathArg?: (path: string, mode: 'read' | 'write') => void } = {}): Promise<unknown> {
  const child = fakeChild()
  const fork: ScriptFork = (_modulePath, forwarded) => {
    captured.push(forwarded)
    return child
  }
  const promise = runSkillScript({ scriptPath: path, args, cwd, timeoutMs: 1000, maxOutputBytes: 1024, fork, ...extra })
  finish(child)
  return promise
}

/** 找一个本机不存在的盘符根（上溯到根仍不可解析的场景） */
function freeDriveRoot(): string {
  if (process.platform !== 'win32') return '/'
  for (const letter of 'ZYXWVUTSRQPONMLKJIHGFEDC') {
    const root = `${letter}:\\`
    if (!existsSync(root)) return root
  }
  throw new Error('测试环境无可用空盘符')
}

const POSITIONAL = { id: 'demo', name: '测试技能', scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true } }] }

let fixture: Fixture

beforeEach(async () => {
  fixture = await createFixture(POSITIONAL)
  mockRealpathSync.mockReset()
  mockRealpathSync.mockImplementation(realFs.realpathSync as never)
  mockLstatSync.mockReset()
  mockLstatSync.mockImplementation(realFs.lstatSync as never)
  mockReadlinkSync.mockReset()
  mockReadlinkSync.mockImplementation(realFs.readlinkSync as never)
  mockStatSync.mockReset()
  mockStatSync.mockImplementation(realFs.statSync as never)
  mockIsAbsolute.mockReset()
  mockIsAbsolute.mockImplementation(realPath.isAbsolute as never)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  await rmWithRetry(fixture.root)
  vi.restoreAllMocks()
})

describe('脚本清单声明面', () => {
  it('pathArgs.commands：按首个子命令选中该命令的路径规格', async () => {
    const commands = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { commands: { check: { indices: [1] } } } }],
    })
    try {
      const captured: string[][] = []
      await runCapture(commands.scriptPath, ['check', join(commands.cwd, '正文', '第一章.txt')], commands.cwd, captured)
      expect(captured[0]).toEqual(['check', '正文/第一章.txt'])
    } finally {
      await rmWithRetry(commands.root)
    }
  })

  it('pathArgs.commands + positionals：子命令词本身不参与路径裁决，其后位置参数照常归一化', async () => {
    // 回归缺陷：带 `split <文件>...` 子命令的脚本，清单用
    // { positionals: true, commands: { split: { positionals: true } } } 声明。
    // 修复前 positionals 扫描从 argv[0] 起，"split" 被当路径裁决（解析到 cwd/split 不存在）
    // → 「技能脚本参数路径无效 / realpath 不在当前会话 cwd」，技能正文写的逐段调用跑不通。
    const commands = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true, commands: { split: { positionals: true } } } }],
    })
    try {
      const captured: string[][] = []
      await runCapture(
        commands.scriptPath,
        ['split', join(commands.cwd, '正文', '第一章.txt')],
        commands.cwd,
        captured,
      )
      // 子命令原样透传，路径参数归一化为工作空间相对路径
      expect(captured[0]).toEqual(['split', '正文/第一章.txt'])
    } finally {
      await rmWithRetry(commands.root)
    }
  })

  it('未给子命令时的顶层 positionals 形态照旧生效（args[0] 是真路径）', async () => {
    const commands = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true, commands: { split: { positionals: true } } } }],
    })
    try {
      const captured: string[][] = []
      await runCapture(commands.scriptPath, [join(commands.cwd, '正文', '第一章.txt')], commands.cwd, captured)
      expect(captured[0]).toEqual(['正文/第一章.txt'])
    } finally {
      await rmWithRetry(commands.root)
    }
  })

  it('子命令形态下越界路径仍被围栏拒绝（跳过前缀不放宽边界）', async () => {
    const commands = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true, commands: { split: { positionals: true } } } }],
    })
    try {
      const captured: string[][] = []
      await expect(runCapture(
        commands.scriptPath,
        ['split', join(commands.root, 'outside.txt')],
        commands.cwd,
        captured,
      )).rejects.toThrow(/脚本路径参数/)
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(commands.root)
    }
  })

  it('声明形状非法（pathArgs 非对象/数组/布尔）：按「技能脚本清单声明无效」失败关闭', async () => {
    const broken = await createFixture({ id: 'demo', scripts: [{ path: 'scripts/run.mjs', pathArgs: 42 }] })
    try {
      const captured: string[][] = []
      await expect(runCapture(broken.scriptPath, [], broken.cwd, captured)).rejects.toThrow('技能脚本清单声明无效: skill=demo')
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(broken.root)
    }
  })

  it('清单未声明可执行脚本：包内实际存在的脚本同样拒绝', async () => {
    const undeclared = await createFixture({ id: 'demo', name: '无脚本声明' })
    try {
      const captured: string[][] = []
      await expect(runCapture(undeclared.scriptPath, [], undeclared.cwd, captured))
        .rejects.toThrow('技能包未声明可执行脚本: skill=demo')
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(undeclared.root)
    }
  })

  it('脚本扩展名不在白名单：即便已声明也拒绝执行', async () => {
    const wrongExt = await createFixture(
      { id: 'demo', scripts: [{ path: 'scripts/run.sh' }] },
      { scriptName: 'run.sh' },
    )
    try {
      const captured: string[][] = []
      await expect(runCapture(wrongExt.scriptPath, [], wrongExt.cwd, captured))
        .rejects.toThrow('技能脚本扩展名不在允许范围')
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(wrongExt.root)
    }
  })
})

describe('脚本定位面', () => {
  it('声明脚本在盘上缺失：按「技能包或脚本无法解析」失败关闭', async () => {
    const missing = await createFixture({ id: 'demo', scripts: [{ path: 'scripts/run.mjs' }] }, { withScript: false })
    try {
      const captured: string[][] = []
      await expect(runCapture(missing.scriptPath, [], missing.cwd, captured)).rejects.toThrow('技能包或脚本无法解析')
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(missing.root)
    }
  })

  it('realpath 抛出的边界错误不被改写：原样上抛（错误语义保持单一真源）', async () => {
    const boundary = await createFixture(POSITIONAL)
    try {
      const boundaryError = new SkillScriptBoundaryError('上游围栏拒绝: 模拟')
      mockRealpathSync.mockImplementation(((target: string) => {
        if (target === boundary.scriptPath) throw boundaryError
        return (realFs.realpathSync as (p: string) => string)(target)
      }) as never)
      const captured: string[][] = []
      await expect(runCapture(boundary.scriptPath, [], boundary.cwd, captured)).rejects.toBe(boundaryError)
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(boundary.root)
    }
  })

  it('声明脚本实为目录：按「脚本不存在或越出技能包目录」失败关闭', async () => {
    const asDir = await createFixture({ id: 'demo', scripts: [{ path: 'scripts/run.mjs' }] }, { withScript: false })
    try {
      await mkdir(asDir.scriptPath, { recursive: true })
      const captured: string[][] = []
      await expect(runCapture(asDir.scriptPath, [], asDir.cwd, captured)).rejects.toThrow('脚本不存在或越出技能包目录')
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(asDir.root)
    }
  })

  it('realpath 通过但 stat 探测失败（句柄失效）：按「脚本不存在或越出技能包目录」失败关闭', async () => {
    const probe = await createFixture(POSITIONAL)
    try {
      mockStatSync.mockImplementation(((target: string) => {
        if (target === probe.scriptPath) throw Object.assign(new Error('句柄失效'), { code: 'EPERM' })
        return (realFs.statSync as (p: string) => Fs.Stats)(target)
      }) as never)
      const captured: string[][] = []
      await expect(runCapture(probe.scriptPath, [], probe.cwd, captured)).rejects.toThrow('脚本不存在或越出技能包目录')
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(probe.root)
    }
  })

  it('技能包真实路径越出 skills 根：按「技能包目录越出 skills 根」失败关闭', async () => {
    const escaped = await createFixture(POSITIONAL)
    try {
      // 同一份技能包另存到 skills 根之外；realpath 把 skills/demo 重定向过去，
      // 模拟技能目录被整体搬移/别名到 skills 根之外的情形
      const outsideCopy = join(escaped.cwd, '.inkmind', 'moved', 'demo')
      await mkdir(join(outsideCopy, 'scripts'), { recursive: true })
      await writeFile(join(outsideCopy, 'SKILL.md'), '测试技能', 'utf-8')
      await writeFile(join(outsideCopy, 'scripts', 'run.mjs'), 'console.log("ok")', 'utf-8')
      const realSkillDir = join(outsideCopy)
      const realScript = join(outsideCopy, 'scripts', 'run.mjs')
      mockRealpathSync.mockImplementation(((target: string) => {
        if (target === escaped.skillDir) return realSkillDir
        if (target === escaped.scriptPath) return realScript
        return (realFs.realpathSync as (p: string) => string)(target)
      }) as never)

      const captured: string[][] = []
      await expect(runCapture(escaped.scriptPath, [], escaped.cwd, captured))
        .rejects.toThrow(`技能包目录越出 skills 根: skill=demo dir=${escaped.skillDir}`)
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(escaped.root)
    }
  })

  it('会话 cwd 不可解析且声明带路径约束：按「当前会话 cwd 无法解析」失败关闭', async () => {
    const missingCwd = await createFixture({ id: 'demo', scripts: [{ path: 'scripts/run.mjs', pathArgs: [0] }] })
    try {
      const captured: string[][] = []
      const ghostCwd = join(missingCwd.root, '不存在的会话')
      await expect(runCapture(missingCwd.scriptPath, ['正文/第一章.txt'], ghostCwd, captured))
        .rejects.toThrow(`当前会话 cwd 无法解析: ${ghostCwd}`)
      expect(captured).toHaveLength(0)
    } finally {
      await rmWithRetry(missingCwd.root)
    }
  })
})

describe('路径参数归一面', () => {
  it('空白参数：按「脚本路径参数无效」失败关闭', async () => {
    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, ['   '], fixture.cwd, captured))
      .rejects.toThrow('脚本路径参数无效: args[0]')
    expect(captured).toHaveLength(0)
  })

  it('URL 形态参数：按「脚本路径参数不能是 URL」失败关闭', async () => {
    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, ['https://example.test/a.txt'], fixture.cwd, captured))
      .rejects.toThrow('脚本路径参数不能是 URL: args[0]=https://example.test/a.txt')
    expect(captured).toHaveLength(0)
  })

  it('含冒号的相对路径（NTFS 备用数据流形态）：按「脚本路径参数不允许冒号」失败关闭', async () => {
    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, ['正文/第一章.txt:zone'], fixture.cwd, captured))
      .rejects.toThrow('脚本路径参数不允许冒号: args[0]=正文/第一章.txt:zone')
    expect(captured).toHaveLength(0)
  })

  it('POSIX 主机收到 Windows UNC 路径：按「不受支持的绝对路径」失败关闭（不被当相对路径拼进 cwd）', async () => {
    mockIsAbsolute.mockImplementation(((target: string) =>
      target === UNC_SAMPLE ? false : (realPath.isAbsolute as (p: string) => boolean)(target)) as never)
    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, [UNC_SAMPLE], fixture.cwd, captured))
      .rejects.toThrow(`脚本路径参数为不受支持的绝对路径: args[0]=${UNC_SAMPLE}`)
    expect(captured).toHaveLength(0)
  })

  it('目标不存在：realpath 失败后回落词法相对路径，参数照常转发', async () => {
    const captured: string[][] = []
    await runCapture(fixture.scriptPath, ['正文/未落笔章节.txt'], fixture.cwd, captured)
    expect(captured[0]).toEqual(['正文/未落笔章节.txt'])
  })

  it('realpath 抛权限类错误（非 ENOENT）：按「经 realpath 越出当前会话 cwd」失败关闭', async () => {
    const target = join(fixture.cwd, '正文', '第一章.txt')
    mockRealpathSync.mockImplementation(((raw: string) => {
      if (raw === target) throw Object.assign(new Error('拒绝访问'), { code: 'EACCES' })
      return (realFs.realpathSync as (p: string) => string)(raw)
    }) as never)
    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, ['正文/第一章.txt'], fixture.cwd, captured))
      .rejects.toThrow('脚本路径参数经 realpath 越出当前会话 cwd')
    expect(captured).toHaveLength(0)
  })

  it('悬空自环链接：realpath 不可解析且链接指向自身时按越界失败关闭（不无限上溯）', async () => {
    const loop = join(fixture.cwd, '正文', '自环.txt')
    mockRealpathSync.mockImplementation(((raw: string) => {
      if (raw === loop) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return (realFs.realpathSync as (p: string) => string)(raw)
    }) as never)
    mockLstatSync.mockImplementation(((raw: string, options: unknown) => {
      if (raw === loop) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false } as unknown as Fs.Stats
      }
      return (realFs.lstatSync as (...a: unknown[]) => unknown)(raw, options)
    }) as never)
    mockReadlinkSync.mockImplementation(((raw: string) => {
      if (raw === loop) return loop
      return (realFs.readlinkSync as (p: string) => string)(raw)
    }) as never)

    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, ['正文/自环.txt'], fixture.cwd, captured))
      .rejects.toThrow('脚本路径参数经 realpath 越出当前会话 cwd')
    expect(captured).toHaveLength(0)
  })

  it('上溯到盘符根仍不可解析：按越界失败关闭', async () => {
    const captured: string[][] = []
    await expect(runCapture(fixture.scriptPath, [join(freeDriveRoot(), '不存在', 'x.txt')], fixture.cwd, captured))
      .rejects.toThrow('脚本路径参数经 realpath 越出当前会话 cwd')
    expect(captured).toHaveLength(0)
  })

  it('--out=值 形态：只归一等号右侧路径，前缀原样保留', async () => {
    const optFixture = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { pathOptions: ['--out'] } }],
    })
    try {
      const captured: string[][] = []
      await runCapture(optFixture.scriptPath, [`--out=${join(optFixture.cwd, '正文', '第一章.txt')}`], optFixture.cwd, captured)
      expect(captured[0]).toEqual(['--out=正文/第一章.txt'])
    } finally {
      await rmWithRetry(optFixture.root)
    }
  })

  it('路径选项带 arity 且末位缺值：按 arity 跳过多余参数，缺位不报错', async () => {
    const arityFixture = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { pathOptions: ['--out'], pathOptionArity: { '--out': 1 } } }],
    })
    try {
      const captured: string[][] = []
      await runCapture(arityFixture.scriptPath, ['--out', join(arityFixture.cwd, '正文', '第一章.txt')], arityFixture.cwd, captured)
      expect(captured[0]).toEqual(['--out', '正文/第一章.txt'])
      // 末位缺值：声明的 arity 槽位没有对应实参，按缺位放过而不是崩溃
      const tail: string[][] = []
      await runCapture(arityFixture.scriptPath, ['--out'], arityFixture.cwd, tail)
      expect(tail[0]).toEqual(['--out'])
    } finally {
      await rmWithRetry(arityFixture.root)
    }
  })

  it('readPathOptions 只归一路径并按 read 裁决（--compare 是只读参照，不是写入目标）', async () => {
    const compareFixture = await createFixture({
      id: 'demo',
      scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true, readPathOptions: ['--compare'] } }],
    })
    try {
      const captured: string[][] = []
      const modes: Array<'read' | 'write'> = []
      await runCapture(
        compareFixture.scriptPath,
        [join(compareFixture.cwd, '仿写.txt'), '--compare', join(compareFixture.cwd, '正文', '范文.txt')],
        compareFixture.cwd,
        captured,
        { authorizePathArg: (_path, mode) => modes.push(mode) },
      )
      expect(captured[0]).toEqual(['仿写.txt', '--compare', '正文/范文.txt'])
      expect(modes).toEqual(['read', 'read'])
    } finally {
      await rmWithRetry(compareFixture.root)
    }
  })
})

describe('非技能包调用：缺省 fail-closed，显式放行才保留通用子进程能力', () => {
  it('缺省拒绝：不进入 fork（SKILL.md 被删/移动不得让调用路径静默降级）', async () => {
    const loose = await mkdtemp(join(tmpdir(), 'inkmind-skill-loose-'))
    try {
      const scriptPath = join(loose, 'tool.mjs')
      await writeFile(scriptPath, 'console.log(1)', 'utf-8')
      const fork: ScriptFork = () => { throw new Error('不应进入 fork') }
      await expect(runSkillScript({ scriptPath, args: [], cwd: loose, timeoutMs: 1000, maxOutputBytes: 1024, fork }))
        .rejects.toThrow('脚本不在技能包内')
    } finally {
      await rmWithRetry(loose)
    }
  })

  it('显式放行：参数原样透传', async () => {
    const loose = await mkdtemp(join(tmpdir(), 'inkmind-skill-loose-'))
    try {
      const scriptPath = join(loose, 'tool.mjs')
      await writeFile(scriptPath, 'console.log(1)', 'utf-8')
      const captured: string[][] = []
      await runCapture(scriptPath, ['--flag', '值', 'x.txt'], loose, captured, { allowUnmanagedScript: true })
      expect(captured[0]).toEqual(['--flag', '值', 'x.txt'])
    } finally {
      await rmWithRetry(loose)
    }
  })
})
