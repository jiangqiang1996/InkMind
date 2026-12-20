/**
 * transfer 补充覆盖（-extra，不改动既有 transfer.spec.ts）
 *
 * 补充覆盖点（真实临时 FS + 手工构造 zip）：
 * - walkCollect：原子写临时文件（.tmp- 前缀）不参与导出；排除目录整体跳过
 * - parseManifest：合法 JSON 但非对象（null/数组/原始值）、formatVersion 非整数或 < 1、
 *   异类型喂给小说导入的「不是小说导出包」分支
 * - assertSafeEntryName：空名/NUL/空段/'.' 段/目录条目（结尾 '/'）
 * - readArchive：目标不是文件、包体超 maxArchiveFileBytes、垃圾字节无法解析、
 *   缺清单文件、originalSize 预检超限（zip 炸弹 inflate 前拦截）、
 *   guardError 置位后其余条目不再展开
 * - resolveImportBaseName：非字符串与空白回退缺省名、超长与 \0 非法名回退、合法名原样
 * - sanitizeFileName：非法字符剥离、首尾空白点号修剪、全非法回退 fallback
 * - importNovelArchive：小说前缀之外条目拒绝并清理半截目录；
 *   非首段盘符条目在条目名守卫阶段被拒（段内冒号/备用数据流防线，跨平台一致）
 * - importSettingsArchive：设置范围之外的条目拒绝、伪造排除路径条目跳过不落盘、
 *   白名单外条目（models.json）计入 skippedUnsafe
 * - 落盘前逐段链接复核：写盘根（.inkmind）是链接即整体拒绝；白名单目标条目本身是链接时
 *   条目拒绝且包外宿主文件逐字节保留
 * - createArchive 数据源形态：data/abs 混合、磁盘源缺失上抛；
 *   导出超限跳过（单文件超 maxExportFileBytes / 累计超 maxArchiveFileBytes，skippedFiles 计数）
 * - exportSettingsArchive：.inkmind 缺失时只打包清单（根 AGENTS.md 不迁移）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink } from 'node:fs/promises'
import { existsSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8, strFromU8 } from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import {
  exportNovelArchive,
  exportSettingsArchive,
  importNovelArchive,
  importSettingsArchive,
  readArchive,
  createArchive,
  buildManifest,
  parseManifest,
  assertSafeEntryName,
  resolveImportBaseName,
  sanitizeFileName,
} from '../../../src/main/fs/transfer'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-x-'))
})

afterEach(async () => {
  await rmWithRetry(root)
})

/** 手工构造小说包（清单 + 任意条目），绕过导出侧防线以测导入侧守卫 */
async function makeNovelZip(name: string, entries: Record<string, string>, novelName = '测试书'): Promise<string> {
  const manifest = {
    app: C().transfer.manifestApp, kind: 'novel', formatVersion: C().transfer.formatVersion,
    exportedAt: '', appVersion: '0.1.0', novel: { name: novelName, createdAt: null },
  }
  const zipPath = join(root, name)
  await writeFile(zipPath, zipSync({
    [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
    ...Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])),
  }))
  return zipPath
}

/** 手工构造设置包 */
async function makeSettingsZip(name: string, entries: Record<string, string>): Promise<string> {
  const manifest = {
    app: C().transfer.manifestApp, kind: 'settings', formatVersion: C().transfer.formatVersion,
    exportedAt: '', appVersion: '0.1.0',
  }
  const zipPath = join(root, name)
  await writeFile(zipPath, zipSync({
    [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
    ...Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])),
  }))
  return zipPath
}

describe('walkCollect 导出收集', () => {
  it('原子写临时文件与排除目录下的深层内容均不进包', async () => {
    const novel = join(root, '小说')
    await mkdir(join(novel, '正文'), { recursive: true })
    await writeFile(join(novel, '正文', 'a.txt'), '正文内容', 'utf-8')
    await writeFile(join(novel, `${C().paths.atomicWriteTmpPrefix}半截.json`), '{}', 'utf-8')
    // 排除目录（novelExcludeRelative）内的深层文件：目录整体跳过，内容不可达
    const excluded = C().transfer.novelExcludeRelative[0]
    await mkdir(join(novel, excluded, '深', '更'), { recursive: true })
    await writeFile(join(novel, excluded, '深', '更', 'x.json'), '{}', 'utf-8')

    const zipPath = join(root, 'out.zip')
    const result = await exportNovelArchive(novel, zipPath, { name: '小说', createdAt: null }, '0.1.0')
    // 清单 + 正文/a.txt = 2（tmp 与排除目录内容均被跳过）
    expect(result.fileCount).toBe(2)
    const { entries } = await readArchive(zipPath, 'novel')
    expect([...entries.keys()]).toEqual(['novel/正文/a.txt'])
  })
})

describe('parseManifest 补充形状', () => {
  const base = { app: C().transfer.manifestApp, formatVersion: C().transfer.formatVersion, exportedAt: '', appVersion: '0.1.0' }

  it('合法 JSON 但非对象：null/数组/原始值一律「清单无效」', () => {
    expect(() => parseManifest('null', 'novel')).toThrow(`导出包清单无效，不是有效的小说导出包`)
    expect(() => parseManifest('[1]', 'novel')).toThrow('导出包清单无效')
    expect(() => parseManifest('"str"', 'settings')).toThrow('导出包清单无效，不是有效的设置导出包')
  })

  it('设置包喂给小说导入：kind 非 novel 走「不是小说导出包」分支', () => {
    expect(() => parseManifest(JSON.stringify({ ...base, kind: 'settings' }), 'novel')).toThrow('该文件不是小说导出包')
  })

  it('formatVersion 非整数或小于 1 抛清单无效', () => {
    expect(() => parseManifest(JSON.stringify({ ...base, kind: 'novel', formatVersion: 1.5 }), 'novel')).toThrow('导出包清单无效')
    expect(() => parseManifest(JSON.stringify({ ...base, kind: 'novel', formatVersion: 0 }), 'novel')).toThrow('导出包清单无效')
  })
})

describe('assertSafeEntryName 补充形状', () => {
  it('空名与含 NUL 条目拒绝', () => {
    expect(() => assertSafeEntryName('')).toThrow('导出包条目名无效')
    expect(() => assertSafeEntryName('a\0b.txt')).toThrow('导出包条目名无效')
  })

  it('空段、. 段与结尾斜杠（目录条目）按路径遍历统一拒绝', () => {
    expect(() => assertSafeEntryName('a//b.txt')).toThrow('路径遍历')
    expect(() => assertSafeEntryName('a/./b.txt')).toThrow('路径遍历')
    expect(() => assertSafeEntryName('novel/')).toThrow('路径遍历')
  })
})

describe('readArchive 入口与限额', () => {
  it('目标不是文件（目录）时拒绝', async () => {
    const dir = join(root, 'adir')
    await mkdir(dir)
    await expect(readArchive(dir, 'novel')).rejects.toThrow('导出包不是有效文件')
  })

  it('包体超过 maxArchiveFileBytes 拒绝（阈值临时调低驱动）', async () => {
    const original = C()
    setAppConstants({ ...original, transfer: { ...original.transfer, maxArchiveFileBytes: 4 } })
    try {
      const zipPath = await makeNovelZip('big.zip', { 'novel/a.txt': '内容' })
      await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包超过大小上限')
    } finally {
      setAppConstants(original)
    }
  })

  it('垃圾字节（非 zip 容器）不含清单，按缺清单拒绝', async () => {
    // fflate 流式 Unzip 对非 zip 数据不抛错、零条目产出：契约落在「缺少清单文件」
    const bad = join(root, 'bad.zip')
    await writeFile(bad, '这根本不是 zip 数据'.repeat(4), 'utf-8')
    await expect(readArchive(bad, 'novel')).rejects.toThrow('导出包缺少清单文件')
  })
  it('缺清单文件的 zip 拒绝（不是墨灵导出包）', async () => {
    const zipPath = join(root, 'nomanifest.zip')
    await writeFile(zipPath, zipSync({ 'novel/a.txt': strToU8('内容') }))
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包缺少清单文件')
  })

  it('解压后体积预检：originalSize 超限条目在 inflate 前拦截', async () => {
    const original = C()
    setAppConstants({ ...original, transfer: { ...original.transfer, maxTotalUncompressedBytes: 2 } })
    try {
      const zipPath = await makeNovelZip('bomb.zip', { 'novel/a.txt': '超过两个字节的内容' })
      await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包解压后体积超过上限')
    } finally {
      setAppConstants(original)
    }
  })

  it('首个坏条目置位 guardError 后其余条目不再展开，整体拒绝', async () => {
    // 两个坏条目：第一个（.. 遍历）置 guardError，第二个 onfile 直接早退
    const zipPath = await makeNovelZip('two-bad.zip', { '../evil1.txt': 'a', '../evil2.txt': 'b' })
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('路径遍历')
  })
})

describe('导入命名补充', () => {
  it('resolveImportBaseName：非字符串与纯空白回退缺省名，合法名原样', () => {
    expect(resolveImportBaseName(undefined)).toBe(C().transfer.importDefaultNovelName)
    expect(resolveImportBaseName(42)).toBe(C().transfer.importDefaultNovelName)
    expect(resolveImportBaseName('   ')).toBe(C().transfer.importDefaultNovelName)
    expect(resolveImportBaseName('合法书名')).toBe('合法书名')
  })

  it('resolveImportBaseName：展示名域非法（\\0 或超长）回退缺省名', () => {
    const original = C()
    setAppConstants({ ...original, validation: { ...original.validation, novelNameMaxLength: 4 } })
    try {
      expect(resolveImportBaseName('超过四个字符的书名')).toBe(C().transfer.importDefaultNovelName)
      expect(resolveImportBaseName('a\0b')).toBe(C().transfer.importDefaultNovelName)
      expect(resolveImportBaseName('四个字内')).toBe('四个字内')
    } finally {
      setAppConstants(original)
    }
  })

  it('sanitizeFileName：非法字符与首尾空白点号剥离，全非法回退 fallback', () => {
    expect(sanitizeFileName('a<b>c:d"e/f\\g|h?i*j', 'fb')).toBe('abcdefghij')
    expect(sanitizeFileName('  ..书名..  ', 'fb')).toBe('书名')
    expect(sanitizeFileName('???', 'nv-abc')).toBe('nv-abc')
    expect(sanitizeFileName('', 'nv-abc')).toBe('nv-abc')
    expect(sanitizeFileName('控制\u0001字符', 'fb')).toBe('控制字符')
  })
})

describe('importNovelArchive 结构与落盘防线', () => {
  it('小说前缀之外的条目拒绝导入并清理半截目录', async () => {
    const zipPath = await makeNovelZip('stray.zip', { 'novel/a.txt': '内容', '杂项/b.txt': '越界' })
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('存在小说目录之外的条目')
    // 书号解耦：目录名是随机 ID，失败清理后根下不留任何 nv- 目录
    expect((await readdir(importRoot)).filter(entry => entry.startsWith('nv-'))).toEqual([])
  })

  it('盘符条目在条目名守卫阶段被拒（段内冒号防线先于落盘包含性复核）', async () => {
    // 'novel/C:/逃逸.md' 的冒号位于非首段：条目名守卫直接拒绝（段内冒号 = Windows 盘符/ADS 语义），
    // 落盘前逐段 realpath 复核成为不可达的第二道防线——两个平台口径一致，POSIX 上同样拒绝
    const zipPath = await makeNovelZip('drive.zip', { 'novel/C:/逃逸.md': 'pwned' })
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('导出包含 Windows 路径/备用数据流条目')
    expect(existsSync('C:/逃逸.md')).toBe(false)
    // 拒绝发生在建目录之前：目标根下不留任何 nv- 目录
    expect((await readdir(importRoot)).filter(entry => entry.startsWith('nv-'))).toEqual([])
  })
})

describe('importSettingsArchive 落盘前逐段链接复核', () => {
  it('目标根被替换为符号链接时 fail-closed（落盘前逐段 lstat/realpath 复核）', async (ctx) => {
    // importSettingsArchive 的写盘根就是 <ws>/.inkmind：根被换成指向包外的链接即整体拒绝
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    const zipPath = await makeSettingsZip('link-root.zip', {
      [`workspace/${INKMIND_DIR}/${C().paths.modelBindingsFile}`]: '{"default":"a"}',
    })
    const ws = join(root, 'ws')
    await mkdir(ws, { recursive: true })
    // .inkmind 建成指向包外的链接：assertNoLinkBelowRoot 的根身份复核命中
    try {
      await symlink(outside, join(ws, INKMIND_DIR), 'junction')
    } catch {
      // 无创建链接权限的环境显式跳过，防线断言不静默通过
      ctx.skip()
      return
    }
    expect(lstatSync(join(ws, INKMIND_DIR)).isSymbolicLink()).toBe(true)
    await expect(importSettingsArchive(zipPath, ws)).rejects.toThrow('导出包目标目录包含链接或非目录，已拒绝导入')
    // 逃逸目标零写出
    expect(existsSync(join(outside, C().paths.modelBindingsFile))).toBe(false)
  })

  it('白名单目标条目本身是链接时 fail-closed（逐段 lstat 复核，宿主内容零覆盖）', async (ctx) => {
    const outside = join(root, 'outside2')
    await mkdir(outside, { recursive: true })
    const victim = join(outside, 'victim.json')
    await writeFile(victim, '{"host":"原值"}', 'utf-8')
    const zipPath = await makeSettingsZip('link-entry.zip', {
      [`workspace/${INKMIND_DIR}/${C().paths.modelBindingsFile}`]: '{"default":"攻击值"}',
    })
    const ws = join(root, 'ws2')
    await mkdir(join(ws, INKMIND_DIR), { recursive: true })
    // 目标条目是指向包外宿主文件的链接：逐段 lstat 命中链接形态，条目拒绝
    try {
      await symlink(victim, join(ws, INKMIND_DIR, C().paths.modelBindingsFile), 'file')
    } catch {
      ctx.skip()
      return
    }
    await expect(importSettingsArchive(zipPath, ws)).rejects.toThrow('已拒绝导入')
    // 宿主文件逐字节保留：链接目标未被写入
    expect(await readFile(victim, 'utf-8')).toBe('{"host":"原值"}')
  })
})

describe('importSettingsArchive 结构与排除防线', () => {
  it('设置范围之外的条目拒绝导入', async () => {
    const zipPath = await makeSettingsZip('stray-settings.zip', { '杂项/x.txt': '越界' })
    const target = join(root, 'ws')
    await mkdir(target, { recursive: true })
    await expect(importSettingsArchive(zipPath, target)).rejects.toThrow('存在设置范围之外的条目')
  })

  it('伪造排除路径条目（local/）与白名单外条目（models.json）均跳过不落盘', async () => {
    const zipPath = await makeSettingsZip('fake-local.zip', {
      [`workspace/${INKMIND_DIR}/local/secret.json`]: '{"secret":"x"}',
      [`workspace/${INKMIND_DIR}/models.json`]: '{"providers":[]}',
      // 白名单内的界面偏好照常写入
      [`workspace/${INKMIND_DIR}/${C().paths.modelBindingsFile}`]: '{"default":"a"}',
    })
    const target = join(root, 'ws')
    await mkdir(target, { recursive: true })
    const result = await importSettingsArchive(zipPath, target)
    expect(result.fileCount).toBe(1)
    expect(existsSync(join(target, INKMIND_DIR, 'local', 'secret.json'))).toBe(false)
    // models.json 属执行面配置（端点/凭据面），白名单双重收口后不迁移
    expect(existsSync(join(target, INKMIND_DIR, 'models.json'))).toBe(false)
    expect(existsSync(join(target, INKMIND_DIR, C().paths.modelBindingsFile))).toBe(true)
    expect(result.skippedExcludedCount).toBe(1)
    expect(result.skippedUnsafeCount).toBe(1)
  })
})

describe('importSettingsArchive 安全 JSON 形态校验', () => {
  it('拒绝损坏 JSON、非对象与形状非法的模型绑定，合法绑定与其它偏好文件正常写入', async () => {
    const bindingRel = `workspace/${INKMIND_DIR}/${C().paths.modelBindingsFile}`
    const selectionRel = `workspace/${INKMIND_DIR}/${C().paths.selectionActionsFile}`
    const cases: Array<{ name: string; entry: Record<string, string>; accepted: boolean }> = [
      { name: 'bad-json', entry: { [bindingRel]: '{broken' }, accepted: false },
      { name: 'scalar', entry: { [bindingRel]: '"scalar"' }, accepted: false },
      { name: 'bad-default', entry: { [bindingRel]: '{"defaultModelId":12}' }, accepted: false },
      { name: 'bad-bindings', entry: { [bindingRel]: '{"bindings":{}}' }, accepted: false },
      { name: 'bad-element', entry: { [bindingRel]: '{"bindings":[null]}' }, accepted: false },
      { name: 'valid-bindings', entry: { [bindingRel]: '{"defaultModelId":null,"bindings":[{"agentId":"novel-writer","modelId":null}]}' }, accepted: true },
      { name: 'other-pref', entry: { [selectionRel]: '{"actions":[]}' }, accepted: true },
    ]
    for (const item of cases) {
      const zipPath = await makeSettingsZip(`shape-${item.name}.zip`, item.entry)
      const target = join(root, `target-${item.name}`)
      await mkdir(target, { recursive: true })
      const result = await importSettingsArchive(zipPath, target)
      expect(result.fileCount, item.name).toBe(item.accepted ? 1 : 0)
      if (!item.accepted) expect(result.skippedUnsafeCount, item.name).toBe(1)
    }
  })
})

describe('exportSettingsArchive 边界', () => {
  it('.inkmind 缺失时只打包清单（根 AGENTS.md 不再随包迁移）', async () => {
    const ws = join(root, 'ws')
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, C().paths.workspaceInstructionsFile), '# 指令\n', 'utf-8')
    const zipPath = join(root, 's.zip')
    const exported = await exportSettingsArchive(ws, zipPath, {}, '0.1.0')
    expect(exported.fileCount).toBe(1) // 仅清单

    const target = join(root, 'target')
    await mkdir(target, { recursive: true })
    const result = await importSettingsArchive(zipPath, target)
    expect(result.fileCount).toBe(0)
    expect(existsSync(join(target, C().paths.workspaceInstructionsFile))).toBe(false)
  })
})

describe('createArchive 数据源形态', () => {
  it('内存数据源（data）与磁盘数据源（abs）混合打包均可读回', async () => {
    const diskFile = join(root, 'disk.txt')
    await writeFile(diskFile, '磁盘内容', 'utf-8')
    const zipPath = join(root, 'mixed.zip')
    const manifest = buildManifest('novel', '0.1.0', { novel: { name: '混合', createdAt: null } })
    const result = await createArchive(zipPath, manifest, [
      { name: 'novel/mem.txt', data: strToU8('内存内容') },
      { name: 'novel/disk.txt', abs: diskFile },
    ])
    expect(result.fileCount).toBe(3)
    expect(result.totalBytes).toBeGreaterThan(0)
    const { entries, manifest: readBack } = await readArchive(zipPath, 'novel')
    expect(strFromU8(entries.get('novel/mem.txt')!)).toBe('内存内容')
    expect(strFromU8(entries.get('novel/disk.txt')!)).toBe('磁盘内容')
    expect(readBack.novel?.name).toBe('混合')
  })

  it('磁盘源缺失（stat 失败）按 skipped 计数跳过，不中止整体导出（与 walkCollect 容错口径一致）', async () => {
    const zipPath = join(root, 'skip-missing.zip')
    const manifest = buildManifest('novel', '0.1.0')
    const result = await createArchive(zipPath, manifest, [{ name: 'novel/ghost.txt', abs: join(root, '不存在.txt') }])
    expect(result.skippedFiles).toBe(1)
  })

  it('导出超限跳过：单文件超 maxExportFileBytes / 累计超 maxTotalUncompressedBytes 都不计入包且计数上报', async () => {
    const small = join(root, 'small.txt')
    const big = join(root, 'big.txt')
    await writeFile(small, '小文件', 'utf-8') // 9 字节
    await writeFile(big, '大文件内容', 'utf-8') // 15 字节
    const original = C()
    try {
      // 分支一：单文件上限。big(15B) > 10 被跳过，small(9B) 收入
      setAppConstants({ ...original, transfer: { ...original.transfer, maxExportFileBytes: 10 } })
      const zipPath = join(root, 'skip-perfile.zip')
      const manifest = buildManifest('novel', '0.1.0', { novel: { name: '单文件超限', createdAt: null } })
      const result = await createArchive(zipPath, manifest, [
        { name: 'novel/big.txt', abs: big },
        { name: 'novel/small.txt', abs: small },
      ])
      expect(result.skippedFiles).toBe(1)
      expect(result.fileCount).toBe(2) // 清单 + small
      const perFile = await readArchive(zipPath, 'novel')
      expect(perFile.entries.has('novel/big.txt')).toBe(false)
      expect(strFromU8(perFile.entries.get('novel/small.txt')!)).toBe('小文件')

      // 分支二：累计上限（保证导出包自身可再导入）。上限=清单字节+9（small）：small 收入后
      // 累计恰达上限，第二个 small 超限被跳过。读包校验前恢复出厂上限——readArchive 对包
      // 文件本身按同一常量做导入闸，小上限会拦住自己的测试包
      const manifestBytes = Buffer.byteLength(JSON.stringify(manifest, null, 2), 'utf8')
      setAppConstants({ ...original, transfer: { ...original.transfer, maxExportFileBytes: 1024, maxTotalUncompressedBytes: manifestBytes + 9 } })
      const zipPath2 = join(root, 'skip-total.zip')
      const total = await createArchive(zipPath2, manifest, [
        { name: 'novel/a.txt', abs: small },
        { name: 'novel/b.txt', abs: small },
      ])
      expect(total.skippedFiles).toBe(1)
      expect(total.fileCount).toBe(2) // 清单 + a
      setAppConstants(original)
      const byTotal = await readArchive(zipPath2, 'novel')
      expect(byTotal.entries.has('novel/a.txt')).toBe(true)
      expect(byTotal.entries.has('novel/b.txt')).toBe(false)
    } finally {
      setAppConstants(original)
    }
  })

  it('读预取管线（exportReadAhead）与进度回调：条目齐全、进度单调递增至总数', async () => {
    const files: string[] = []
    for (let i = 0; i < 12; i++) {
      const p = join(root, `pread-${i}.txt`)
      await writeFile(p, `内容-${i}`, 'utf-8')
      files.push(p)
    }
    const zipPath = join(root, 'pread.zip')
    const manifest = buildManifest('novel', '0.1.0', { novel: { name: '预取', createdAt: null } })
    const progress: Array<{ done: number; total: number }> = []
    const result = await createArchive(zipPath, manifest, files.map(abs => ({ name: `novel/${abs.slice(root.length + 1).split('\\').join('/')}`, abs })), (done, total) => progress.push({ done, total }))
    expect(result.fileCount).toBe(13) // 清单 + 12 文件
    expect(result.skippedFiles).toBe(0)
    // 进度按消费顺序单调递增，末值 = 总条目数（清单 + 文件）
    expect(progress.length).toBe(12)
    expect(progress.map(p => p.done)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
    expect(progress.every(p => p.total === 13)).toBe(true)
    // readArchive 的 entries 不含清单（清单单独解析返回）：12 个内容条目齐全
    const { entries, manifest: readBack } = await readArchive(zipPath, 'novel')
    expect(entries.size).toBe(12)
    expect(readBack.novel?.name).toBe('预取')
  })

  it('消费点失败后等待残余预取结算：不产生未处理拒绝且保留原目标', async () => {
    const original = C()
    const directorySource = join(root, 'directory-source')
    await mkdir(directorySource)
    const zipPath = join(root, 'protected.zip')
    await writeFile(zipPath, '原导出包', 'utf-8')
    const failure = new Error('进度消费者失败')
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      setAppConstants({ ...original, transfer: { ...original.transfer, exportReadAhead: 3 } })
      await expect(createArchive(zipPath, buildManifest('novel', '0.1.0'), [
        { name: 'novel/first.txt', data: strToU8('首条') },
        { name: 'novel/dir-a', abs: directorySource },
        { name: 'novel/dir-b', abs: directorySource },
      ], () => { throw failure })).rejects.toBe(failure)
      expect(unhandled).not.toHaveBeenCalled()
      expect(await readFile(zipPath, 'utf-8')).toBe('原导出包')
      expect((await readdir(root)).filter(name => name.startsWith(C().paths.atomicWriteTmpPrefix))).toEqual([])
    } finally {
      process.off('unhandledRejection', unhandled)
      setAppConstants(original)
    }
  })
})

