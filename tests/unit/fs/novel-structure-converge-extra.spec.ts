/**
 * 出厂结构收敛补充覆盖（src/main/fs/novel-structure-converge.ts 的单项失败与空父目录分支）
 *
 * 契约补钉：
 * - 单个登记目标清理失败 → 保留现状、失败项进报告并 writeLog 留痕，其余目标照常清理（逐项隔离）；
 * - 非 Error 异常（抛字符串）→ 失败原因按 String() 归一，异常形态不影响失败入账；
 * - 登记目录被删后其上方空父目录自下而上清除，遇非空目录即停（作者内容一律不删）。
 *
 * 故障注入：node:fs/promises 的 rm 按「完整目标路径」精确注入（可抛任意形态的值），
 * 其余调用一律委托真实实现；logger 的 writeLog 替换为 spy 观察留痕文案。
 * 夹具名全部从 C().paths.removedFactoryArtifacts 现取，新增登记路径无需同步改测试。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fsp from 'node:fs/promises'
import type * as LoggerModule from '../../../src/main/logger.js'
import { rmWithRetry } from '../../helpers/cleanup'

// rm 故障规则：仅对完整目标路径命中，error 决定抛出的异常形态（Error / 非 Error 皆可）
const { rmCtl } = vi.hoisted(() => ({
  rmCtl: { rule: null as null | { target: string; error: unknown } },
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Fsp>()
  return {
    ...actual,
    default: actual,
    rm: (async (target: unknown, ...rest: unknown[]) => {
      if (rmCtl.rule && String(target).replace(/\\/g, '/') === rmCtl.rule.target) throw rmCtl.rule.error
      return (actual.rm as (...a: unknown[]) => unknown)(target, ...rest)
    }) as typeof Fsp.rm,
  }
})

// writeLog spy：单项失败与清理完成留痕的唯一可观测出口
const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

import { convergeNovelStructure } from '../../../src/main/fs/novel-structure-converge'
import { C } from '../../../src/shared/app-config'

const spec = C().paths.removedFactoryArtifacts
const DIRS = spec.dirs ?? []
const FILES = spec.files ?? []

let novelPath: string

/** 在小说目录内造一个文件（父目录自动补齐） */
async function write(relPath: string, content: string): Promise<void> {
  const abs = join(novelPath, relPath)
  await mkdir(join(abs, '..'), { recursive: true })
  await writeFile(abs, content, 'utf-8')
}

/** 给某个登记目标注入 rm 故障（路径按 POSIX 形态比对，跨平台一致） */
function failRmOf(rel: string, error: unknown): void {
  rmCtl.rule = { target: join(novelPath, rel).replace(/\\/g, '/'), error }
}

/** warn 级别留痕的正文 */
function warnLines(): string[] {
  return mockWriteLog.mock.calls.filter(call => call[0] === 'warn').map(call => String(call[2]))
}

beforeEach(async () => {
  novelPath = await mkdtemp(join(tmpdir(), 'inkmind-novel-converge-x-'))
  rmCtl.rule = null
  mockWriteLog.mockReset()
})

afterEach(async () => {
  rmCtl.rule = null
  await rmWithRetry(novelPath)
})

describe('convergeNovelStructure · 单项清理失败逐项隔离', () => {
  it('目录 rm 失败：保留现状并入报告留痕，其余目录与文件照常清理', async () => {
    const blocked = DIRS[0]
    const survivors = DIRS.filter(rel => rel !== blocked)
    for (const rel of DIRS) await write(`${rel}/遗留内容.md`, '旧产物')
    for (const rel of FILES) await write(rel, '{"foreshadowing":[]}')
    failRmOf(blocked, new Error('注入的 rm 故障'))

    const report = await convergeNovelStructure(novelPath)

    // 失败项：原因取错误消息，登记路径回写报告，磁盘原样保留
    expect(report.failures).toEqual([{ target: blocked, reason: '注入的 rm 故障' }])
    expect(existsSync(join(novelPath, blocked, '遗留内容.md'))).toBe(true)
    expect(warnLines().some(line => line.includes(`目录清理失败（保留现状）: ${blocked}`))).toBe(true)
    // 其余目标不受牵连：未失败的登记目录与全部登记文件照常清理
    expect(report.removedDirs.sort()).toEqual([...survivors].sort())
    expect(report.removedFiles.sort()).toEqual([...FILES].sort())
    for (const rel of [...survivors, ...FILES]) expect(existsSync(join(novelPath, rel))).toBe(false)
  }, 30_000)

  it('文件 rm 失败：保留现状并入报告留痕，目录清理不受影响', async () => {
    const blocked = FILES[0]
    for (const rel of DIRS) await write(`${rel}/遗留内容.md`, '旧产物')
    for (const rel of FILES) await write(rel, '{"foreshadowing":[]}')
    failRmOf(blocked, new Error('注入的 rm 故障'))

    const report = await convergeNovelStructure(novelPath)

    expect(report.failures).toEqual([{ target: blocked, reason: '注入的 rm 故障' }])
    // 读回确认「保留现状」是真保留（不只是 existsSync 为真）
    expect(await readFile(join(novelPath, blocked), 'utf-8')).toBe('{"foreshadowing":[]}')
    expect(warnLines().some(line => line.includes(`文件清理失败（保留现状）: ${blocked}`))).toBe(true)
    expect(report.removedDirs.sort()).toEqual([...DIRS].sort())
    expect(report.removedFiles).toEqual([])
  }, 30_000)

  it('非 Error 异常（抛字符串）：失败原因按字符串归一，不因异常形态漏记', async () => {
    const blocked = DIRS[0]
    await write(`${blocked}/遗留内容.md`, '旧产物')
    failRmOf(blocked, '注入的字符串故障')

    const report = await convergeNovelStructure(novelPath)

    expect(report.failures).toEqual([{ target: blocked, reason: '注入的字符串故障' }])
    expect(existsSync(join(novelPath, blocked, '遗留内容.md'))).toBe(true)
    expect(warnLines().some(line => line.includes('注入的字符串故障'))).toBe(true)
  }, 30_000)
})

describe('convergeNovelStructure · 空父目录清除', () => {
  it('登记目录被删后其上方空父目录自下而上清除，直到撞到非空目录为止', async () => {
    // 空父目录清除的原语必须是 rmdir：rm({recursive:false}) 对目录恒抛 ERR_FS_EISDIR（空目录也一样），
    // 用它会让本契约整段失效；rm({recursive:true}) 则会在父目录非空时连作者内容一起删，同样不可用。
    const nested = DIRS[DIRS.length - 1]
    expect(nested.includes('/')).toBe(true)
    const firstParent = nested.split('/').slice(0, -1).join('/')
    const topParent = firstParent.split('/')[0]
    // topParent 下另有一份作者内容：上溯必须停在它面前（无内容即无损失，有内容一律保留）
    await write(`${topParent}/作者自建/正文提纲.md`, '作者的东西不能删')
    await write(`${nested}/遗留内容.md`, '旧产物')

    const report = await convergeNovelStructure(novelPath)

    expect(report.failures).toEqual([])
    expect(report.removedDirs).toEqual([nested])
    // 目标目录删完后 firstParent 已空 → 删；再上溯时 topParent 非空 → 停
    expect(report.removedEmptyParents).toEqual([firstParent])
    expect(existsSync(join(novelPath, nested))).toBe(false)
    expect(existsSync(join(novelPath, firstParent))).toBe(false)
    expect(existsSync(join(novelPath, topParent, '作者自建', '正文提纲.md'))).toBe(true)
    expect(warnLines().some(line => line.includes(`空父目录 ${firstParent}`))).toBe(true)
  }, 30_000)
})
