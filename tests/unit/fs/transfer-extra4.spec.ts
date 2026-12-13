/**
 * transfer 落盘防线补充覆盖（-extra4，与 transfer/transfer-extra/transfer-errors/transfer-extra3 配套）
 *
 * 覆盖 zip-slip 第二防线（writeEntryFile）与设置导入原子落盘的身份复核缺口分支：
 * - 第二遍扫描：前一条目已置 guardError 后，后续条目直接跳过（不做解压）；
 * - 设置导入已存在目标是目录/链接时拒绝覆盖（不把文件写穿目录、不经链接写到目标外）；
 * - 落盘目标 lstat 非 ENOENT 故障（EACCES）原样上抛（不得当作「目标不存在」继续写）；
 * - 父目录真实路径复核：父目录在两次守卫之间被换成指向根外的路径时拒绝；
 * - 设置导入事务提交失败按备份回滚，回滚本身失败时保留原始错误并留痕；
 * - 设置导入：根指令文件条目与白名单内非法 JSON 条目均计入不安全跳过（不写进运行环境），
 *   并以合法条目作对照组钉住跳过计数口径。
 *
 * 注入方式：node:fs/promises 的 lstat/realpath 按路径与调用序号受控（默认委托真实实现），
 * 复现「守卫放行后条目/父目录被外部替换」的竞态窗口；包体一律用真实 zip 字节驱动。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import type * as Fsp from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, strToU8 } from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'
import { importSettingsArchive, importNovelArchive } from '../../../src/main/fs/transfer'

const ctl = vi.hoisted(() => ({
  /** lstat 故障：命中后缀的第 from 次起的 lstat 抛指定 code */
  lstatFault: null as null | { suffix: string; from: number; code: string; message: string },
  lstatFaultCounts: new Map<string, number>(),
  /** lstat 伪装：命中后缀的 lstat 返回「链接」形态（canonical 放行后条目被换成链接的竞态） */
  lstatAsLink: null as null | { suffix: string },
  /** realpath 改写：命中后缀的第 nth 次 realpath 返回 to（模拟父目录被换成根外路径） */
  realpathRewrite: null as null | { suffix: string; nth: number; to: string },
  realpathCounts: new Map<string, number>(),
  /** rename 目标后缀命中时抛错（事务回滚用例） */
  renameFaultSuffix: null as string | null,
  /** writeFile 目标与给定路径完全相等时抛错（回滚失败留痕用例） */
  writeFaultTarget: null as string | null,
}))

function pathKey(value: unknown): string {
  return String(value).replace(/\\/g, '/')
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Fsp>()
  return {
    ...actual,
    lstat: (async (target: Parameters<typeof actual.lstat>[0]) => {
      const key = pathKey(target)
      if (ctl.lstatAsLink && key.endsWith(ctl.lstatAsLink.suffix)) {
        const info = await actual.lstat(target)
        return { ...info, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false } as typeof info
      }
      const fault = ctl.lstatFault
      if (fault && key.endsWith(fault.suffix)) {
        const seen = (ctl.lstatFaultCounts.get(key) ?? 0) + 1
        ctl.lstatFaultCounts.set(key, seen)
        if (seen >= fault.from) throw errno(fault.code, fault.message)
      }
      return actual.lstat(target)
    }) as typeof actual.lstat,
    realpath: (async (target: Parameters<typeof actual.realpath>[0]) => {
      const key = pathKey(target)
      const rule = ctl.realpathRewrite
      if (rule && key.endsWith(rule.suffix)) {
        const seen = (ctl.realpathCounts.get(key) ?? 0) + 1
        ctl.realpathCounts.set(key, seen)
        if (seen === rule.nth) return rule.to
      }
      return actual.realpath(target)
    }) as typeof actual.realpath,
    rename: (async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (ctl.renameFaultSuffix && pathKey(to).endsWith(ctl.renameFaultSuffix)) {
        throw errno('EACCES', 'EACCES: permission denied')
      }
      return actual.rename(from, to)
    }) as typeof actual.rename,
    writeFile: (async (
      target: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      if (ctl.writeFaultTarget && pathKey(target) === pathKey(ctl.writeFaultTarget)) {
        throw errno('EACCES', 'EACCES: permission denied')
      }
      return actual.writeFile(target, data, options)
    }) as typeof actual.writeFile,
  }
})

let root: string
const originalConstants = C()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-x4-'))
  ctl.lstatFault = null
  ctl.lstatFaultCounts.clear()
  ctl.lstatAsLink = null
  ctl.realpathRewrite = null
  ctl.realpathCounts.clear()
  ctl.renameFaultSuffix = null
  ctl.writeFaultTarget = null
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  setAppConstants(originalConstants)
  vi.restoreAllMocks()
  await rmWithRetry(root).catch(() => undefined)
})

/** 真实设置包字节（清单 + 指定条目；条目名须带 workspace 前缀，值按 UTF-8 编码） */
async function makeSettingsZip(name: string, entries: Record<string, string>): Promise<string> {
  const manifest = {
    app: C().transfer.manifestApp,
    kind: 'settings',
    formatVersion: C().transfer.formatVersion,
    exportedAt: '',
    appVersion: '0.1.0',
    uiPreferences: { themeVariant: 'dark' },
  }
  const payload: Record<string, Uint8Array> = { [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)) }
  for (const [entryName, content] of Object.entries(entries)) payload[entryName] = strToU8(content)
  const zipPath = join(root, name)
  await writeFile(zipPath, zipSync(payload))
  return zipPath
}

/** 设置包内 .inkmind 段前缀（真源 transfer.workspacePrefix + INKMIND_DIR） */
function inkmindEntry(rel: string): string {
  return `${C().transfer.workspacePrefix}.inkmind/${rel}`
}

/** 全新工作空间根（.inkmind 目录已建） */
async function makeWorkspace(name: string): Promise<string> {
  const workspaceRoot = join(root, name)
  await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
  return workspaceRoot
}

describe('第二遍扫描：guardError 置位后跳过其余条目', () => {
  it('首个内容条目超出解压总限：后续条目不参与解压（不 start、不入账）', async () => {
    // 单条内容即超限 → 第二遍首个条目即置 guardError，随后的条目在 onfile 开头直接返回
    setAppConstants({ ...originalConstants, transfer: { ...originalConstants.transfer, maxTotalUncompressedBytes: 4 } })
    const zipPath = await makeSettingsZip('over-total.zip', {
      [inkmindEntry(C().paths.fontSizesFile)]: JSON.stringify({ 正文: 16 }),
      [inkmindEntry(C().paths.agentSuggestionsFile)]: JSON.stringify({ list: ['甲', '乙'] }),
    })

    await expect(importSettingsArchive(zipPath, await makeWorkspace('ws-over'))).rejects.toThrow('导出包解压后体积超过上限，已拒绝导入')
  })

  it('限额内的多条目设置包：全部按白名单判定（对照组，确认跳过口径与第二遍扫描一致）', async () => {
    const fontSizes = JSON.stringify({ 正文: 16 })
    const suggestions = JSON.stringify({ list: ['甲'] })
    const zipPath = await makeSettingsZip('ok-multi.zip', {
      [inkmindEntry(C().paths.fontSizesFile)]: fontSizes,
      [inkmindEntry(C().paths.agentSuggestionsFile)]: suggestions,
    })
    const workspaceRoot = await makeWorkspace('ws-ok')

    const result = await importSettingsArchive(zipPath, workspaceRoot)

    expect(result.fileCount).toBe(2)
    expect(result.skippedUnsafeCount).toBe(0)
    expect(await readFile(join(workspaceRoot, '.inkmind', C().paths.fontSizesFile), 'utf-8')).toBe(fontSizes)
    expect(await readFile(join(workspaceRoot, '.inkmind', C().paths.agentSuggestionsFile), 'utf-8')).toBe(suggestions)
  })
})

describe('设置导入落盘目标身份复核', () => {
  it('已存在目标是目录：拒绝覆盖（不把文件写穿目录）', async () => {
    const safeName = C().paths.fontSizesFile
    // 目标路径被占位成同名目录：逐段守卫按 any 形态放行，落盘前 lstat 复核判非普通文件即拒绝
    const workspaceRoot = await makeWorkspace('ws-dir-target')
    await mkdir(join(workspaceRoot, '.inkmind', safeName), { recursive: true })
    const zipPath = await makeSettingsZip('dir-target.zip', { [inkmindEntry(safeName)]: JSON.stringify({ 正文: 16 }) })

    await expect(importSettingsArchive(zipPath, workspaceRoot)).rejects.toThrow('导出包条目目标是链接或非普通文件，已拒绝导入')
    // 占位目录原样保留，未被写穿
    expect((await stat(join(workspaceRoot, '.inkmind', safeName))).isDirectory()).toBe(true)
  })

  it('落盘目标在校验后被换成链接：复核拦截，链接目标内容不受影响', async () => {
    const safeName = C().paths.fontSizesFile
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-transfer-outside-'))
    try {
      await writeFile(join(outside, safeName), '外部内容', 'utf-8')
      const workspaceRoot = await makeWorkspace('ws-link-target')
      await writeFile(join(workspaceRoot, '.inkmind', safeName), '工作空间原内容', 'utf-8')
      const zipPath = await makeSettingsZip('link-target.zip', { [inkmindEntry(safeName)]: JSON.stringify({ 正文: 16 }) })
      // 逐段守卫放行后，条目在落盘前 lstat 前被换成链接
      ctl.lstatAsLink = { suffix: safeName }

      await expect(importSettingsArchive(zipPath, workspaceRoot)).rejects.toThrow('导出包条目路径包含链接，已拒绝导入')
      // 链接目标与工作空间原内容都不被改写
      expect(await readFile(join(outside, safeName), 'utf-8')).toBe('外部内容')
      expect(await readFile(join(workspaceRoot, '.inkmind', safeName), 'utf-8')).toBe('工作空间原内容')
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('落盘目标 lstat 非 ENOENT 故障（EACCES）：原样上抛，不当作「目标不存在」继续写', async () => {
    const safeName = C().paths.fontSizesFile
    const workspaceRoot = await makeWorkspace('ws-eacces')
    await writeFile(join(workspaceRoot, '.inkmind', safeName), '工作空间原内容', 'utf-8')
    const zipPath = await makeSettingsZip('eacces.zip', { [inkmindEntry(safeName)]: JSON.stringify({ 正文: 16 }) })
    // 逐段守卫走两次（各 1 次 lstat），第 3 次是落盘前的目标 lstat 复核
    ctl.lstatFault = { suffix: safeName, from: 3, code: 'EACCES', message: 'EACCES: permission denied' }

    await expect(importSettingsArchive(zipPath, workspaceRoot)).rejects.toThrow('EACCES: permission denied')
    // 故障不得被当作「目标不存在」而跳过复核直接写入：原内容保留
    expect(await readFile(join(workspaceRoot, '.inkmind', safeName), 'utf-8')).toBe('工作空间原内容')
  })

  it('父目录在两次守卫之间被换成根外路径：落盘前父目录复核拒绝', async () => {
    // 小说包条目可带子目录（设置包仅白名单平铺文件），用小说导入走嵌套父目录形态
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-transfer-parent-'))
    try {
      const manifest = {
        app: C().transfer.manifestApp,
        kind: 'novel',
        formatVersion: C().transfer.formatVersion,
        exportedAt: '',
        appVersion: '0.1.0',
        novel: { name: '父目录包', createdAt: null },
      }
      const zipPath = join(root, 'parent-swap.zip')
      await writeFile(zipPath, zipSync({
        [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
        [`${C().transfer.novelPrefix}子目录/a.txt`]: strToU8('内容甲'),
      }))
      // 第一次逐段守卫时子目录尚不存在（realpath 短路不触达）；
      // mkdir 补齐后第二次守卫解析到该段（第 1 次），落盘前 dirname 复核为第 2 次
      // → 把第 2 次（落盘前复核）改写为根外路径
      ctl.realpathRewrite = { suffix: '子目录', nth: 2, to: outside }

      await expect(importNovelArchive(zipPath, root)).rejects.toThrow('导出包条目父目录包含链接，已拒绝导入')
      // 根外的同名路径未被写入；半截小说目录被整体清理
      expect(existsSync(join(outside, 'a.txt'))).toBe(false)
    } finally {
      await rmWithRetry(outside)
    }
  })
})

describe('设置导入分类', () => {
  it('包内含工作空间根指令文件：计入不安全跳过，不写进运行环境', async () => {
    // 根 AGENTS.md 属产物边界治理面，导出侧已排除；外来包/旧版包携带时只做跳过计数
    const safeName = C().paths.fontSizesFile
    const zipPath = await makeSettingsZip('with-instructions.zip', {
      [`${C().transfer.workspacePrefix}${C().paths.workspaceInstructionsFile}`]: '# 用户指令',
      [inkmindEntry(safeName)]: JSON.stringify({ 正文: 16 }),
    })
    const workspaceRoot = await makeWorkspace('ws-instructions')

    const result = await importSettingsArchive(zipPath, workspaceRoot)

    // 指令文件与合法条目并存：指令文件被跳过计数，合法条目照常写入
    expect(result.skippedUnsafeCount).toBe(1)
    expect(result.fileCount).toBe(1)
    expect(result.skippedCount).toBe(result.skippedUnsafeCount + result.skippedExcludedCount)
    expect(existsSync(join(workspaceRoot, C().paths.workspaceInstructionsFile))).toBe(false)
    expect(existsSync(join(workspaceRoot, '.inkmind', safeName))).toBe(true)
  })

  it('白名单内条目内容不是合法 JSON：计入不安全跳过（不落盘）', async () => {
    const safeName = C().paths.fontSizesFile
    const zipPath = await makeSettingsZip('bad-json.zip', { [inkmindEntry(safeName)]: '{ 不是 json' })
    const workspaceRoot = await makeWorkspace('ws-bad-json')

    const result = await importSettingsArchive(zipPath, workspaceRoot)

    expect(result.fileCount).toBe(0)
    expect(result.skippedUnsafeCount).toBe(1)
    expect(result.wroteConstants).toBe(false)
    // 非 JSON 内容不得落进运行环境
    expect((await readdir(join(workspaceRoot, '.inkmind')))).not.toContain(safeName)
  })

  it('合法白名单条目正常写入（对照组：uiPreferences 与跳过计数口径）', async () => {
    const safeName = C().paths.fontSizesFile
    const payload = JSON.stringify({ 正文: 16 })
    const zipPath = await makeSettingsZip('good-json.zip', { [inkmindEntry(safeName)]: payload })
    const workspaceRoot = await makeWorkspace('ws-good')

    const result = await importSettingsArchive(zipPath, workspaceRoot)

    expect(result.fileCount).toBe(1)
    expect(result.skippedUnsafeCount).toBe(0)
    expect(result.skippedCount).toBe(0)
    expect(await readFile(join(workspaceRoot, '.inkmind', safeName), 'utf-8')).toBe(payload)
    expect(result.uiPreferences).toEqual({ themeVariant: 'dark' })
  })
})

describe('设置导入事务提交', () => {
  it('第二条 rename 失败：第一条已覆盖的文件按备份回滚，临时文件清理', async () => {
    const workspaceRoot = await makeWorkspace('ws-rollback')
    const first = C().paths.modelBindingsFile
    const second = C().paths.fontSizesFile
    await writeFile(join(workspaceRoot, '.inkmind', first), '{"default":"old"}', 'utf-8')
    await writeFile(join(workspaceRoot, '.inkmind', second), '{"正文":12}', 'utf-8')
    const zipPath = await makeSettingsZip('rollback.zip', {
      [inkmindEntry(first)]: JSON.stringify({ default: 'new' }),
      [inkmindEntry(second)]: JSON.stringify({ 正文: 20 }),
    })
    ctl.renameFaultSuffix = second

    await expect(importSettingsArchive(zipPath, workspaceRoot)).rejects.toThrow('EACCES')
    expect(await readFile(join(workspaceRoot, '.inkmind', first), 'utf-8')).toBe('{"default":"old"}')
    expect(await readFile(join(workspaceRoot, '.inkmind', second), 'utf-8')).toBe('{"正文":12}')
    const leftovers = (await readdir(join(workspaceRoot, '.inkmind'))).filter(name => name.includes(C().paths.atomicWriteTmpPrefix))
    expect(leftovers).toEqual([])
  }, 60_000)

  it('回滚写入失败：保留原始错误并留痕，不把回滚故障当成导入结果', async () => {
    const workspaceRoot = await makeWorkspace('ws-rollback-fail')
    const first = C().paths.modelBindingsFile
    const second = C().paths.fontSizesFile
    const firstPath = join(workspaceRoot, '.inkmind', first)
    await writeFile(firstPath, '{"default":"old"}', 'utf-8')
    await writeFile(join(workspaceRoot, '.inkmind', second), '{"正文":12}', 'utf-8')
    const zipPath = await makeSettingsZip('rollback-fail.zip', {
      [inkmindEntry(first)]: JSON.stringify({ default: 'new' }),
      [inkmindEntry(second)]: JSON.stringify({ 正文: 20 }),
    })
    ctl.renameFaultSuffix = second
    ctl.writeFaultTarget = firstPath
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(importSettingsArchive(zipPath, workspaceRoot)).rejects.toThrow('EACCES')
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('设置导入回滚失败'))).toBe(true)
    // 回滚本身失败：已提交文件保持新内容并留痕（错误如实上抛，不静默吞掉）
    expect(await readFile(firstPath, 'utf-8')).toBe('{"default":"new"}')
  }, 60_000)

  it('覆盖白名单内已有文件：读取旧内容作备份并成功提交新内容', async () => {
    const workspaceRoot = await makeWorkspace('ws-overwrite')
    const rel = C().paths.modelBindingsFile
    await writeFile(join(workspaceRoot, '.inkmind', rel), '{"default":"old"}', 'utf-8')
    const zipPath = await makeSettingsZip('overwrite.zip', {
      [inkmindEntry(rel)]: JSON.stringify({ default: 'new' }),
    })
    await expect(importSettingsArchive(zipPath, workspaceRoot)).resolves.toMatchObject({ fileCount: 1 })
    expect(await readFile(join(workspaceRoot, '.inkmind', rel), 'utf-8')).toBe('{"default":"new"}')
  }, 60_000)
})
