/**
 * novel-ops 补充覆盖分片三（-extra3）：收编链上各 IO 故障与判废分支
 *
 * 覆盖点（全部经公开 API scanUnregisteredNovels 驱动，真实临时文件系统 + node:fs 同步面故障注入）：
 * - hasNovelDirectoryStructure：目录同步读取失败（EACCES）→ 无结构证据可采，该目录不收编（不抛错）
 * - readAdoptedNovelName：指令文件读取失败但非 ENOENT（EACCES）→ 留痕 + 展示名回退占位名（不静默）
 * - readAdoptedNovelName：指令文件首行非标题 / 全空白 → 无可用展示名，回退占位名
 * - readAdoptedCreatedAt：目录创建时间读取失败 → 按未知时间收编（createdAt 空串，不伪造时间）
 * - scanUnregisteredNovels：展示名非法（超长 / 含 \0）→ 跳过该本并留痕，同批其余目录照常收编
 *
 * 桩口径：node:fs 同步面按「路径后缀 + 方法」命中注入故障，未命中一律委托真实实现；
 * 异步面（readdir / readFile）保持真实，故障只发生在 novel-ops 真正读取的那一次同步调用上。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'
import type * as NodeFs from 'node:fs'
import type * as LoggerModule from '../../../src/main/logger.js'

const ctl = vi.hoisted(() => ({
  /** 同步面故障规则；空数组 = 全量委托真实实现 */
  syncFaults: [] as Array<{ method: 'readdirSync' | 'statSync'; match: string; code: string }>,
  mockWriteLog: vi.fn(),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  const wrap = (method: 'readdirSync' | 'statSync') => ((path: unknown, ...rest: unknown[]) => {
    const normalized = String(path).replace(/\\/g, '/')
    const fault = ctl.syncFaults.find(rule => rule.method === method && normalized.endsWith(rule.match))
    if (fault) throw Object.assign(new Error(`注入的 ${method} 故障: ${fault.code}`), { code: fault.code })
    return (actual[method] as unknown as (...args: unknown[]) => unknown)(path, ...rest)
  }) as unknown as typeof NodeFs.readdirSync
  return {
    ...actual,
    default: actual,
    readdirSync: wrap('readdirSync'),
    statSync: wrap('statSync'),
  }
})

// importOriginal 展开保留真实导出（仅 writeLog 替换为 spy，其余消费方不受影响）
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: ctl.mockWriteLog }
})

import { scanUnregisteredNovels } from '../../../src/main/fs/novel-ops.js'
import { writeLog } from '../../../src/main/logger.js'

const { prefix: ID_PREFIX, randomBytes: ID_BYTES } = C().app.novelDirId
const INSTRUCTIONS_FILE = C().paths.workspaceInstructionsFile
const MAX_NAME = C().validation.novelNameMaxLength

/** 构造一条出厂书号形态的目录名（目录名即记录 id） */
function novelDirName(seed: string): string {
  return `${ID_PREFIX}${seed.repeat(ID_BYTES * 2).slice(0, ID_BYTES * 2)}`
}

/** warn 级别留痕的正文（告警文案断言的唯一可观测出口） */
function warnLines(): string[] {
  return vi.mocked(writeLog).mock.calls.filter(call => call[0] === 'warn').map(call => String(call[2]))
}

let workspaceRoot: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'novel-ops-x3-'))
  ctl.syncFaults.length = 0
  ctl.mockWriteLog.mockReset()
})

afterEach(async () => {
  ctl.syncFaults.length = 0
  await rmWithRetry(workspaceRoot)
})

describe('收编：目录结构探测读取失败', () => {
  it('目录名非书号形态且同步读取失败（EACCES）：无结构证据可采，该目录不收编且不抛错', async () => {
    // 目录名形态不符 → 唯一识别证据是「目录内含小说顶层目录」；
    // 该证据的读取故障时无据可采，按「不是小说」跳过整本，不让单条 IO 故障带崩整批收编
    const renamed = '我的小说'
    for (const dir of [C().dirNames.design, C().dirNames.mainText, C().dirNames.material]) {
      await mkdir(join(workspaceRoot, renamed, dir), { recursive: true })
    }
    ctl.syncFaults.push({ method: 'readdirSync', match: renamed, code: 'EACCES' })

    expect(await scanUnregisteredNovels(workspaceRoot, [])).toEqual([])
  })

  it('同一目录在读取正常时按结构收编（对照：上一例的跳过只由读取故障造成，不是目录形态问题）', async () => {
    const renamed = '我的小说'
    for (const dir of [C().dirNames.design, C().dirNames.mainText, C().dirNames.material]) {
      await mkdir(join(workspaceRoot, renamed, dir), { recursive: true })
    }

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted.map(item => item.id)).toEqual([renamed])
  })
})

describe('收编：指令文件读取失败与展示名回退', () => {
  it('指令文件读取失败且非 ENOENT（EACCES）：留痕 + 展示名回退占位名，其余字段照常收编', async () => {
    const dirName = novelDirName('a')
    const novelPath = join(workspaceRoot, dirName)
    await mkdir(novelPath, { recursive: true })
    // 指令文件是目录形态：readFile 以 EISDIR/EACCES 失败（非 ENOENT），与「文件缺失」走不同分支
    await mkdir(join(novelPath, INSTRUCTIONS_FILE), { recursive: true })

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted).toHaveLength(1)
    expect(adopted[0]).toMatchObject({ id: dirName, name: C().app.untitledNovelName })
    expect(warnLines().some(line => line.includes('小说指令文件读取失败，展示名回退占位'))).toBe(true)
  })

  it('指令文件首个非空行不是标题：判定无可用展示名，回退占位名且不继续往下找', async () => {
    const dirName = novelDirName('b')
    const novelPath = join(workspaceRoot, dirName)
    await mkdir(novelPath, { recursive: true })
    // 首行是正文说明（非标题），后面才是标题行：按「首个非空行不是标题即无可用展示名」裁决
    await writeFile(join(novelPath, INSTRUCTIONS_FILE), '这里是作者的随手记\n# 真正的标题\n', 'utf-8')

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted).toHaveLength(1)
    expect(adopted[0].name).toBe(C().app.untitledNovelName)
  })

  it('指令文件全为空白行：同样判定无可用展示名，回退占位名', async () => {
    const dirName = novelDirName('c')
    const novelPath = join(workspaceRoot, dirName)
    await mkdir(novelPath, { recursive: true })
    await writeFile(join(novelPath, INSTRUCTIONS_FILE), '\n   \n\t\n', 'utf-8')

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted).toHaveLength(1)
    expect(adopted[0].name).toBe(C().app.untitledNovelName)
  })

  it('指令文件一级标题带井号与空格：展示名去掉前缀标记后取纯标题', async () => {
    const dirName = novelDirName('d')
    const novelPath = join(workspaceRoot, dirName)
    await mkdir(novelPath, { recursive: true })
    await writeFile(join(novelPath, INSTRUCTIONS_FILE), '\n\n##   雾港纪事  \n', 'utf-8')

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted[0].name).toBe('雾港纪事')
  })
})

describe('收编：目录创建时间读取失败', () => {
  it('创建时间读取失败（EACCES）：按未知时间收编，createdAt 留空串不伪造时间', async () => {
    const dirName = novelDirName('e')
    await mkdir(join(workspaceRoot, dirName), { recursive: true })
    ctl.syncFaults.push({ method: 'statSync', match: dirName, code: 'EACCES' })

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    // 目录仍被收编（识别证据来自书号形态，与创建时间无关），只是时间未知
    expect(adopted).toHaveLength(1)
    expect(adopted[0]).toMatchObject({ id: dirName, createdAt: '' })
    expect(warnLines().some(line => line.includes('小说目录创建时间读取失败，按未知时间收编'))).toBe(true)
  })

  it('无故障对照：创建时间读取成功时 createdAt 为可解析的 ISO 时间戳（空串只来自故障）', async () => {
    const dirName = novelDirName('f')
    await mkdir(join(workspaceRoot, dirName), { recursive: true })

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(Number.isNaN(Date.parse(adopted[0].createdAt))).toBe(false)
  })
})

describe('收编：展示名非法跳过该本', () => {
  it('展示名超长（超上限）：跳过该本并留痕，同批其余目录照常收编', async () => {
    const tooLong = novelDirName('1')
    const good = novelDirName('2')
    for (const dirName of [tooLong, good]) {
      const novelPath = join(workspaceRoot, dirName)
      await mkdir(novelPath, { recursive: true })
      await writeFile(
        join(novelPath, INSTRUCTIONS_FILE),
        `# ${'长'.repeat(MAX_NAME + 1)}\n`,
        'utf-8',
      )
    }
    // 只让其中一本超长：证明「跳过坏数据」不牵连同批好数据
    await writeFile(join(workspaceRoot, good, INSTRUCTIONS_FILE), '# 好好的一本\n', 'utf-8')

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted.map(item => item.id)).toEqual([good])
    expect(warnLines().some(line => line.includes(`小说展示名非法，跳过收编: ${tooLong}`))).toBe(true)
  })

  it('展示名含非法字符（\\0）：跳过该本并留痕', async () => {
    const bad = novelDirName('3')
    const novelPath = join(workspaceRoot, bad)
    await mkdir(novelPath, { recursive: true })
    await writeFile(join(novelPath, INSTRUCTIONS_FILE), '# 正常前缀\u0000 非法字符\n', 'utf-8')

    const adopted = await scanUnregisteredNovels(workspaceRoot, [])

    expect(adopted.map(item => item.id)).not.toContain(bad)
    expect(warnLines().some(line => line.includes(`小说展示名非法，跳过收编: ${bad}`))).toBe(true)
  })
})