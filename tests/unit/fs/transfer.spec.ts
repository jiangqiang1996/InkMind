/**
 * 导出/导入传输单元测试（src/main/fs/transfer.ts）
 *
 * 覆盖核心契约：
 * - 小说包往返：导出整目录 → 导入还原文件内容（含 .inkmind 子树）
 * - 清单校验：异应用/异类型/高版本/损坏分别抛对应中文错误
 * - zip-slip 守卫：'..' 遍历与绝对路径条目在解压前被拒
 * - 导入命名：展示名与目录 ID 解耦（目录=随机 ID，允许重名并存）；非法名回退缺省名；文件名消毒
 * - 条目名守卫加固：任意路径段内冒号（Windows 盘符/备用数据流）拒绝、段尾空格点号拒绝、
 *   Windows 保留设备名拒绝、重复条目与重复清单拒绝
 * - 设置包：只收 transfer.settingsExportAllowedRelative 白名单（界面偏好四件套）；
 *   local/凭据、novels.json、种子标记、models.json、提示词、代理配置与根 AGENTS.md
 *   均不迁移；导入非破坏性合并，wroteConstants 恒 false
 * - 落盘防线：写盘前逐段 lstat/realpath 复核（链接/junction 逃逸在 inflate 之后仍被拒）
 * - 资源上限：解压后总字节超限拒绝（zip 炸弹防线）
 *
 * transfer.ts 无 Electron 依赖，直接在真实临时文件系统上协作（integration 口径）；
 * 常量经 setup 以出厂 defaults/constants.json 填充。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, strToU8, Zip, ZipDeflate } from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'
import {
  exportNovelArchive,
  importNovelArchive,
  exportSettingsArchive,
  importSettingsArchive,
  sanitizeFileName,
  assertSafeEntryName,
  isExcludedRelative,
  parseManifest
} from '../../../src/main/fs/transfer'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-'))
})

afterEach(async () => {
  await rmWithRetry(root)
})

/** 构造一个最小小说目录（含正文与 .inkmind 私有状态） */
async function seedNovel(dir: string): Promise<void> {
  await mkdir(join(dir, '正文'), { recursive: true })
  await writeFile(join(dir, '正文', '第一章.txt'), '第一章正文内容', 'utf-8')
  await writeFile(join(dir, 'AGENTS.md'), '# 测试小说\n', 'utf-8')
  await mkdir(join(dir, '.inkmind'), { recursive: true })
  await writeFile(join(dir, '.inkmind', 'status.json'), JSON.stringify({ schemaVersion: 3, files: {}, directories: {} }), 'utf-8')
  // 会话产物应被 novelExcludeRelative 排除（真源 defaults/constants.json 的 transfer 段）
  await mkdir(join(dir, '.inkmind', 'sessions'), { recursive: true })
  await writeFile(join(dir, '.inkmind', 'sessions', 's1.jsonl'), '{}\n', 'utf-8')
  // 工作流运行态与后台任务租约同属运行期数据：导出包不得携带可复活/过期的进程状态
  await mkdir(join(dir, '.inkmind', 'workflow-runs'), { recursive: true })
  await writeFile(join(dir, '.inkmind', 'workflow-runs', 'run-1.json'), '{"status":"running"}\n', 'utf-8')
  await mkdir(join(dir, '.inkmind', 'background-tasks'), { recursive: true })
  await writeFile(join(dir, '.inkmind', 'background-tasks', 'task-1.json'), '{}\n', 'utf-8')
}

/** 写入含重复条目名的 zip：zipSync 的对象键天然去重，重复条目只能经流式 Zip 逐条 add 构造 */
async function writeZipWithDuplicateNames(destPath: string, entries: Array<[string, Uint8Array]>): Promise<void> {
  const chunks: Uint8Array[] = []
  const zip = new Zip((err, chunk) => { if (err) throw err; chunks.push(chunk) })
  for (const [name, data] of entries) {
    const entry = new ZipDeflate(name)
    zip.add(entry)
    entry.push(data, true)
  }
  zip.end()
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  await writeFile(destPath, merged)
}

describe('小说包导出导入往返', () => {
  it('导出整目录后导入还原文件内容与 .inkmind 私有状态', async () => {
    const srcDir = join(root, '我的小说')
    await seedNovel(srcDir)
    const zipPath = join(root, 'out.zip')

    const exported = await exportNovelArchive(srcDir, zipPath, { name: '我的小说', createdAt: '2026-01-01T00:00:00.000Z' }, '0.1.0')
    // 清单 + AGENTS.md + 第一章 + status.json = 4（sessions 被 novelExcludeRelative 排除）
    expect(exported.fileCount).toBe(4)
    expect(existsSync(zipPath)).toBe(true)

    const importRoot = join(root, 'import')
    await mkdir(importRoot, { recursive: true })
    const result = await importNovelArchive(zipPath, importRoot)
    expect(result.name).toBe('我的小说')
    expect(result.renamedFrom).toBeNull()
    // 目录名与展示名解耦：随机 ID，不落展示名
    expect(result.id).toMatch(/^nv-[0-9a-f]+$/)
    expect(result.novelDir).toBe(join(importRoot, result.id))
    expect(await readFile(join(result.novelDir, '正文', '第一章.txt'), 'utf-8')).toBe('第一章正文内容')
    expect(existsSync(join(result.novelDir, '.inkmind', 'status.json'))).toBe(true)
    // 排除项不进包，导入侧同样不存在
    expect(existsSync(join(result.novelDir, '.inkmind', 'sessions'))).toBe(false)
    expect(existsSync(join(result.novelDir, '.inkmind', 'workflow-runs'))).toBe(false)
    expect(existsSync(join(result.novelDir, '.inkmind', 'background-tasks'))).toBe(false)
  })

  it('manifest 携带原 createdAt，导入名沿用 manifest 名称', async () => {
    const srcDir = join(root, '原名')
    await seedNovel(srcDir)
    const zipPath = join(root, 'a.zip')
    await exportNovelArchive(srcDir, zipPath, { name: '原名', createdAt: '2025-06-01T00:00:00.000Z' }, '0.1.0')

    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    const result = await importNovelArchive(zipPath, importRoot)
    expect(result.manifest.novel?.createdAt).toBe('2025-06-01T00:00:00.000Z')
    expect(result.name).toBe('原名')
  })

  it('同名重复导入放行：目录由新随机 ID 隔离，原目录内容不被触碰', async () => {
    const srcDir = join(root, '冲突')
    await seedNovel(srcDir)
    const zipPath = join(root, 'b.zip')
    await exportNovelArchive(srcDir, zipPath, { name: '冲突', createdAt: null }, '0.1.0')

    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    const first = await importNovelArchive(zipPath, importRoot)
    const second = await importNovelArchive(zipPath, importRoot)
    // 展示名原样保留（允许重名），renamedFrom 仅在非法名回退时非 null
    expect(first.name).toBe('冲突')
    expect(second.name).toBe('冲突')
    expect(second.renamedFrom).toBeNull()
    // 两次导入落在不同随机目录，互不覆盖
    expect(second.id).not.toBe(first.id)
    expect(second.novelDir).not.toBe(first.novelDir)
    expect(await readFile(join(first.novelDir, '正文', '第一章.txt'), 'utf-8')).toBe('第一章正文内容')
    expect(await readFile(join(second.novelDir, '正文', '第一章.txt'), 'utf-8')).toBe('第一章正文内容')
  })

  it('manifest 名称超长（非法展示名）时回退缺省导入名并回报 renamedFrom', async () => {
    // 展示名域规则：长度超 validation.novelNameMaxLength 即非法（路径类规则已撤出）
    const tooLong = 'x'.repeat(C().validation.novelNameMaxLength + 1)
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: tooLong, createdAt: null } }
    const zipPath = join(root, 'illegal.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/x.txt': strToU8('内容')
    }))
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    const result = await importNovelArchive(zipPath, importRoot)
    // 非法名回退缺省导入名（transfer.importDefaultNovelName），原名留痕 renamedFrom
    expect(result.name).toBe(C().transfer.importDefaultNovelName)
    expect(result.renamedFrom).toBe(tooLong)
    expect(await readFile(join(result.novelDir, '正文', 'x.txt'), 'utf-8')).toBe('内容')
  })
})

describe('sanitizeFileName 导出文件名消毒', () => {
  it('剥离非法字符与首尾空白点号', () => {
    expect(sanitizeFileName('我的:小说?', 'fb')).toBe('我的小说')
    expect(sanitizeFileName('  书名.  ', 'fb')).toBe('书名')
    expect(sanitizeFileName('a/b\\c|d*e<f>g"h', 'fb')).toBe('abcdefgh')
  })

  it('全非法或空名回退 fallback（随机目录 ID 恒非空）', () => {
    expect(sanitizeFileName('???', 'nv-abc123')).toBe('nv-abc123')
    expect(sanitizeFileName('', 'nv-abc123')).toBe('nv-abc123')
    expect(sanitizeFileName('...', 'nv-abc123')).toBe('nv-abc123')
  })

  it('合法名原样保留', () => {
    expect(sanitizeFileName('墨灵传', 'fb')).toBe('墨灵传')
  })
})

describe('清单校验', () => {
  const base = { app: C().transfer.manifestApp, formatVersion: 1, exportedAt: '', appVersion: '0.1.0' }

  it('异应用 zip 抛「不是墨灵导出包」', () => {
    expect(() => parseManifest(JSON.stringify({ ...base, app: 'Other', kind: 'novel' }), 'novel')).toThrow('不是墨灵导出包')
  })

  it('小说包喂给设置导入抛类型不符错误', () => {
    expect(() => parseManifest(JSON.stringify({ ...base, kind: 'novel' }), 'settings')).toThrow('小说导出包')
  })

  it('高版本包抛升级提示', () => {
    expect(() => parseManifest(JSON.stringify({ ...base, kind: 'novel', formatVersion: 999 }), 'novel')).toThrow('版本过新')
  })

  it('损坏 JSON 抛清单损坏', () => {
    expect(() => parseManifest('{not json', 'novel')).toThrow('清单损坏')
  })
})

describe('zip-slip 与条目名守卫', () => {
  it('assertSafeEntryName 拒绝 .. 遍历段', () => {
    expect(() => assertSafeEntryName('a/../../etc/passwd')).toThrow('路径遍历')
    // win32 路径归一会剥离每段尾随空格/点号：'.. ' 等价 '..'，段级守卫必须拒绝（🔴 zip-slip 变体回归钉）
    expect(() => assertSafeEntryName('novel/.. /evil.txt')).toThrow('导出包含尾随空格/点号的路径段，已拒绝导入')
    expect(() => assertSafeEntryName('novel/evil.')).toThrow('导出包含尾随空格/点号的路径段，已拒绝导入')
  })

  it('assertSafeEntryName 拒绝绝对路径与盘符', () => {
    expect(() => assertSafeEntryName('/etc/passwd')).toThrow('绝对路径')
    expect(() => assertSafeEntryName('C:/evil.txt')).toThrow('绝对路径')
  })

  it('assertSafeEntryName 拒绝任意段内冒号（Windows 盘符/备用数据流）', () => {
    // 顶层首段盘符走绝对路径分支
    expect(() => assertSafeEntryName('C:/evil.txt')).toThrow('绝对路径')
    // 非首段冒号（'novel/C:/逃逸.md'）在段级守卫被拒：落盘前复核成为不可达的第二道防线
    expect(() => assertSafeEntryName('novel/C:/逃逸.md')).toThrow('导出包含 Windows 路径/备用数据流条目，已拒绝导入')
    // NTFS 备用数据流：同名条目的 ADS 形态（写入会污染 auth.json 正文）
    expect(() => assertSafeEntryName('novel/正文/a.txt::$DATA')).toThrow('导出包含 Windows 路径/备用数据流条目，已拒绝导入')
    expect(() => assertSafeEntryName('novel/正文:流.txt')).toThrow('导出包含 Windows 路径/备用数据流条目，已拒绝导入')
  })

  it('assertSafeEntryName 拒绝 Windows 保留设备名（含带扩展名形态）', () => {
    for (const name of C().validation.windowsReservedNames) {
      expect(() => assertSafeEntryName(`novel/${name}`)).toThrow('导出包含 Windows 保留设备名条目，已拒绝导入')
      expect(() => assertSafeEntryName(`novel/${name}.txt`)).toThrow('导出包含 Windows 保留设备名条目，已拒绝导入')
    }
  })

  it('assertSafeEntryName 归一反斜杠并放行合法相对路径', () => {
    expect(assertSafeEntryName('a\\b\\c.txt')).toBe('a/b/c.txt')
    expect(assertSafeEntryName('novel/正文/x.txt')).toBe('novel/正文/x.txt')
  })

  it('导入含遍历条目的伪造包时整体拒绝并清理半截目录', async () => {
    // 构造合法清单 + 一条 ../ 逃逸条目的 zip
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: 'evil', createdAt: null } }
    const evil = zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/../../escaped.txt': strToU8('pwned')
    })
    const zipPath = join(root, 'evil.zip')
    await writeFile(zipPath, evil)
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('路径遍历')
    // 半截目录已清理，且逃逸目标未写出
    expect(existsSync(join(importRoot, 'escaped.txt'))).toBe(false)
    expect(existsSync(join(root, 'escaped.txt'))).toBe(false)
  })

  it('含 ADS 条目的包在 inflate 阶段即被拒（盘符语义零落盘尝试）', async () => {
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: 'ads', createdAt: null } }
    const zipPath = join(root, 'ads.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/a.txt::$DATA': strToU8('pwned'),
    }))
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('备用数据流条目')
    expect(existsSync('C:/逃逸.md')).toBe(false)
    // 拒绝发生在建目录之前：目标根下不留任何 nv- 目录
    expect((await readdir(importRoot)).filter(entry => entry.startsWith('nv-'))).toEqual([])
  })

  it('重复条目与重复清单条目一律拒绝（防中央目录与解压视图分叉）', async () => {
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: 'dup', createdAt: null } }
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })

    // zipSync 的对象键天然去重，手工拼中央目录做不到重复条目；
    // 重复清单条目改由 fflate Zip 流式写入两条同名清单驱动
    const dupManifest = join(root, 'dup-manifest.zip')
    await writeZipWithDuplicateNames(dupManifest, [
      [C().transfer.manifestFile, strToU8(JSON.stringify(manifest))],
      [C().transfer.manifestFile, strToU8(JSON.stringify({ ...manifest, novel: { name: 'other', createdAt: null } }))],
    ])
    await expect(importNovelArchive(dupManifest, importRoot)).rejects.toThrow('重复清单条目')

    const dupEntry = join(root, 'dup-entry.zip')
    await writeZipWithDuplicateNames(dupEntry, [
      [C().transfer.manifestFile, strToU8(JSON.stringify(manifest))],
      ['novel/正文/a.txt', strToU8('第一份')],
      ['novel/正文/a.txt', strToU8('第二份')],
    ])
    await expect(importNovelArchive(dupEntry, importRoot)).rejects.toThrow('重复条目')
    expect((await readdir(importRoot)).filter(entry => entry.startsWith('nv-'))).toEqual([])
  })

  it('仅大小写不同的条目名一律拒绝（Windows 上落盘同一路径，后者会静默覆盖前者）', async () => {
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: 'case', createdAt: null } }
    const zipPath = join(root, 'case.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/Chapter.txt': strToU8('第一份'),
      'novel/正文/chapter.txt': strToU8('第二份'),
    }))
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('重复条目')
    // 拒绝发生在建目录之前：两份内容都不会落盘
    expect((await readdir(importRoot)).filter(entry => entry.startsWith('nv-'))).toEqual([])
  })

  it('同名路径既是文件又是目录的包拒绝导入（与条目顺序无关）', async () => {
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: 'mixed', createdAt: null } }
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })

    // 文件在前：后一条需要把该路径当目录用
    const fileFirst = join(root, 'file-first.zip')
    await writeFile(fileFirst, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/A.txt': strToU8('文件'),
      'novel/正文/A.txt/ch.txt': strToU8('子文件'),
    }))
    await expect(importNovelArchive(fileFirst, importRoot)).rejects.toThrow('文件与目录同名冲突')

    // 目录在前：后一条需要把已有目录覆写成文件
    const dirFirst = join(root, 'dir-first.zip')
    await writeFile(dirFirst, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/A.txt/ch.txt': strToU8('子文件'),
      'novel/正文/A.txt': strToU8('文件'),
    }))
    await expect(importNovelArchive(dirFirst, importRoot)).rejects.toThrow('文件与目录同名冲突')

    // 大小写变体同样成立（Windows 不区分大小写）
    const caseMixed = join(root, 'case-mixed.zip')
    await writeFile(caseMixed, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/正文/A': strToU8('文件'),
      'novel/正文/a/ch.txt': strToU8('子文件'),
    }))
    await expect(importNovelArchive(caseMixed, importRoot)).rejects.toThrow('文件与目录同名冲突')

    expect((await readdir(importRoot)).filter(entry => entry.startsWith('nv-'))).toEqual([])
  })
})

describe('设置包导出导入', () => {
  it('只收白名单界面偏好：local 凭据/小说记录、models.json 与根 AGENTS.md 均不迁移', async () => {
    const ws = join(root, 'ws')
    const inkmind = join(ws, '.inkmind')
    await mkdir(join(inkmind, 'local'), { recursive: true })
    await writeFile(join(inkmind, 'models.json'), '{"providers":[]}', 'utf-8')
    await writeFile(join(inkmind, 'local', 'auth.json'), '{"secret":"x"}', 'utf-8')
    await writeFile(join(inkmind, 'novels.json'), '{"novels":[]}', 'utf-8')
    // 白名单内的界面偏好随包迁移
    await writeFile(join(inkmind, C().paths.modelBindingsFile), '{"default":"a"}', 'utf-8')
    await writeFile(join(ws, C().paths.workspaceInstructionsFile), '# 工作空间指令\n', 'utf-8')

    const zipPath = join(root, 'settings.zip')
    const exported = await exportSettingsArchive(ws, zipPath, { themeVariant: 'dark' }, '0.1.0')
    // 清单 + 白名单内的 model-bindings.json
    expect(exported.fileCount).toBe(2)

    const target = join(root, 'target')
    await mkdir(target, { recursive: true })
    const result = await importSettingsArchive(zipPath, target)
    // 白名单文件落盘；models.json/AGENTS.md/auth.json/novels.json 全部不迁移
    expect(existsSync(join(target, '.inkmind', C().paths.modelBindingsFile))).toBe(true)
    expect(existsSync(join(target, '.inkmind', 'models.json'))).toBe(false)
    expect(existsSync(join(target, C().paths.workspaceInstructionsFile))).toBe(false)
    expect(existsSync(join(target, '.inkmind', 'local', 'auth.json'))).toBe(false)
    expect(existsSync(join(target, '.inkmind', 'novels.json'))).toBe(false)
    expect(result.fileCount).toBe(1)
    expect(result.uiPreferences?.themeVariant).toBe('dark')
  })

  it('导入为非破坏性合并：包外已有文件保持不变', async () => {
    const ws = join(root, 'ws')
    await mkdir(join(ws, '.inkmind'), { recursive: true })
    await writeFile(join(ws, '.inkmind', C().paths.modelBindingsFile), '{"default":"a"}', 'utf-8')
    const zipPath = join(root, 's.zip')
    await exportSettingsArchive(ws, zipPath, {}, '0.1.0')

    const target = join(root, 'target')
    await mkdir(join(target, '.inkmind'), { recursive: true })
    // 目标侧已有一个包外的独立文件，导入不得删除它
    await writeFile(join(target, '.inkmind', 'untouched.json'), '{}', 'utf-8')
    const result = await importSettingsArchive(zipPath, target)
    expect(existsSync(join(target, '.inkmind', 'untouched.json'))).toBe(true)
    expect(existsSync(join(target, '.inkmind', C().paths.modelBindingsFile))).toBe(true)
    expect(result.fileCount).toBe(1)
  })

  it('constants.json 覆盖层恒不写盘（wroteConstants=false，导入不触发协议常量重载）', async () => {
    const ws = join(root, 'ws')
    await mkdir(join(ws, '.inkmind'), { recursive: true })
    await writeFile(join(ws, '.inkmind', 'constants.json'), '{"app":{"name":"覆盖"}}', 'utf-8')
    const zipPath = join(root, 'c.zip')
    await exportSettingsArchive(ws, zipPath, {}, '0.1.0')
    const target = join(root, 'target')
    await mkdir(target, { recursive: true })
    const result = await importSettingsArchive(zipPath, target)
    expect(result.wroteConstants).toBe(false)
    expect(existsSync(join(target, '.inkmind', 'constants.json'))).toBe(false)
  })
})

describe('isExcludedRelative 排除判定', () => {
  it('命中目录本身与其子路径，未命中前缀相似名', () => {
    expect(isExcludedRelative('local', ['local'])).toBe(true)
    expect(isExcludedRelative('local/auth.json', ['local'])).toBe(true)
    expect(isExcludedRelative('locale', ['local'])).toBe(false)
    expect(isExcludedRelative('models.json', ['local'])).toBe(false)
  })
})

describe('解压资源上限', () => {
  // 临时调低 maxEntries 验证条目数守卫（zip 炸弹防线）：快照在用例内整体替换、afterEach 还原，
  // 避免泄漏到同文件其它用例（C() 持有者为模块级单例）
  const original = C()
  afterEach(() => { setAppConstants(original) })

  it('条目数超过 maxEntries 的包被拒绝导入', async () => {
    setAppConstants({ ...original, transfer: { ...original.transfer, maxEntries: 1 } })
    const manifest = { app: C().transfer.manifestApp, kind: 'novel', formatVersion: 1, exportedAt: '', appVersion: '0.1.0', novel: { name: 'many', createdAt: null } }
    const zipPath = join(root, 'many.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      'novel/a.txt': strToU8('a'),
      'novel/b.txt': strToU8('b')
    }))
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('条目数超过上限')
    // 拒绝后不落半截目录
    expect(existsSync(join(importRoot, 'many'))).toBe(false)
  })
})
