/**
 * 单元测试：导入收编层（原件/文本/清单三层落盘 + 编码与转换报告 + 断点续跑读回）。
 * 真源 src/main/agent/import-collect.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 *
 * 真实临时目录 + 真实文件系统：收编的核心承诺是「原件字节原样留档、文本按 UTF-8 规范化、
 * 落盘行数与磁盘一致」，只能靠真实落盘后回读比对来证，mock 掉 fs 就验不出这层承诺。
 */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import {
  collectSources,
  readManifest,
  type ImportManifest,
} from '../../../src/main/agent/import-collect.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup'

const fidelity = () => C().novelImport
const dirNames = () => C().dirNames

/**
 * lstat 注入桩（收编主流程对同一绝对路径会 lstat 两次：第 1 次在展开清单，第 2 次在 copyFile 前的复核）。
 * 复核那段的 `.catch(() => null)` 与 `!info.isFile()` 只在「收集之后、复核之前」文件消失或换了形态时命中，
 * 而 collectSources 从展开到复核之间没有可挂钩的时序点（依赖 fs 监听/定时器会引入不确定性与平台差异），
 * 故按「路径 + 第 N 次命中」注入确定性地复现该时序；未命中一律转调真实 lstat，
 * 本文件其余用例保持完全真实的文件系统语义。
 */
const lstatInjection = vi.hoisted(() => ({
  rule: null as null | { target: string; fromHit: number; fail: 'throw' | 'notFile'; hits: number },
}))

/** readdir 注入桩：`name` 追加一条「既不是文件也不是目录也不是符号链接」的异常条目（命名管道 / 设备节点
 *  一类），复现遍历里的 `!entry.isFile()` 防御分支——真实文件系统上造不出这种条目（Windows 无 FIFO）；
 *  `reject` 让该目录的 readdir 直接失败，复现无权列出/瞬时 I/O 故障——ACL deny 在本机造不出该状态（见下用例注释）。
 *  未命中一律转调真实 readdir，本文件其余用例保持完全真实的文件系统语义。 */
const readdirInjection = vi.hoisted(() => ({
  rule: null as null | { target: string; name?: string; reject?: true },
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
    const rule = lstatInjection.rule
    if (!rule || String(path) !== rule.target) return actual.lstat(path, options)
    const info = await actual.lstat(path, options)
    rule.hits += 1
    if (rule.hits < rule.fromHit) return info
    if (rule.fail === 'throw') {
      throw Object.assign(new Error(`ENOENT: 收集后被删除, lstat '${String(path)}'`), { code: 'ENOENT' })
    }
    // 派生真实 Stats（原型链保留其余判定行为），只把 isFile 判否 → 命中 !info.isFile() 那一侧
    const derived = Object.create(info) as import('node:fs').Stats
    derived.isFile = () => false
    return derived
  }
  const readdir = async (path: Parameters<typeof actual.readdir>[0], options?: Parameters<typeof actual.readdir>[1]) => {
    const rule = readdirInjection.rule
    if (rule && String(path) === rule.target && rule.reject) {
      throw Object.assign(new Error(`EACCES: 无权列出目录 '${String(path)}'`), { code: 'EACCES' })
    }
    const result = await (actual.readdir as (p: unknown, o: unknown) => Promise<unknown>)(path, options)
    if (!rule || String(path) !== rule.target || !Array.isArray(result)) return result
    const odd = {
      name: rule.name,
      isFile: () => false,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => true,
      isSocket: () => false,
    }
    return [...result, odd]
  }
  return { ...actual, lstat: lstat as typeof actual.lstat, readdir: readdir as typeof actual.readdir }
})

let novelPath: string
let externalDir: string

/** 收编目录（小说相对 posix），与被测模块同构拼法。 */
function sourceRoot(): string {
  return join(novelPath, dirNames().material, fidelity().sourceDir)
}
function originalRoot(): string {
  return join(sourceRoot(), fidelity().originalDir)
}
function textRoot(): string {
  return join(sourceRoot(), fidelity().textDir)
}

/** GBK 双字节夹具：Node 无 gb18030 编码器，手抄码位极易写错，故在双字节空间搜索能解出该字的字节对。 */
const gbkDecoder = new TextDecoder('gb18030', { fatal: true })
const gbkCache = new Map<string, [number, number]>()
function gbkPairOf(char: string): [number, number] {
  const cached = gbkCache.get(char)
  if (cached) return cached
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue
      let decoded = ''
      try { decoded = gbkDecoder.decode(Uint8Array.from([lead, trail])) } catch { continue }
      if (decoded === char) {
        const pair: [number, number] = [lead, trail]
        gbkCache.set(char, pair)
        return pair
      }
    }
  }
  throw new Error(`GBK 双字节空间内找不到该字：${char}`)
}
function gbk(text: string): string {
  let out = ''
  for (const char of text) {
    if (char.charCodeAt(0) < 0x80) { out += char; continue }
    const [lead, trail] = gbkPairOf(char)
    out += String.fromCharCode(lead, trail)
  }
  return out
}

/** latin1 双射编码（保证 0x00-0xFF 一一对应），用于构造 GBK 字节原稿。 */
function latin1Bytes(text: string): Buffer {
  return Buffer.from(text, 'latin1')
}

function docxOf(paragraphs: readonly string[]): Uint8Array {
  const body = paragraphs.map(text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('')
  return zipSync({ 'word/document.xml': strToU8(`<w:document><w:body>${body}</w:body></w:document>`) })
}

beforeEach(async () => {
  novelPath = await mkdtemp(join(tmpdir(), 'inkmind-collect-novel-'))
  externalDir = await mkdtemp(join(tmpdir(), 'inkmind-collect-src-'))
})

afterEach(async () => {
  // 常量是进程级共享状态：即便某条用例在 try 之前就抛错，也要把出厂值还回去
  restoreFidelity()
  lstatInjection.rule = null
  readdirInjection.rule = null
  await rmWithRetry(novelPath)
  await rmWithRetry(externalDir)
})

/** 独立算一遍 sha256 作为期望值，避免用被测模块自证。 */
function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const factoryConstants = C()

/**
 * 临时改写 novelImport 的部分字段（仅 limits 这类纯阈值）。
 * 出厂 maxFileBytes 是 200MB、maxFileCount 是 5000，真造超限文件要落几百 MB/几千个文件，
 * 故按仓库既有做法（见 transfer.spec.ts）注入小阈值走同一条判定分支，用例结束必还原。
 */
function setFidelity(over: Partial<typeof factoryConstants.novelImport>): void {
  setAppConstants({ ...factoryConstants, novelImport: { ...factoryConstants.novelImport, ...over } })
}

function restoreFidelity(): void {
  setAppConstants(factoryConstants)
}

describe('import-collect / 文本原稿收编', () => {
  it('UTF-8 文本：原件字节原样留档，文本/ 落 UTF-8 规范化副本，清单与报告可回读', async () => {
    const text = '第一章 起风\n\n陆昭来药铺。\n\n白玉佩不是信物，是钥匙。\n'
    const source = join(externalDir, 'novel.txt')
    await writeFile(source, text, 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [source])

    expect(outcome.sourceDirRel).toBe(`${dirNames().material}/${fidelity().sourceDir}`)
    expect(outcome.usableTextCount).toBe(1)
    expect(outcome.texts).toHaveLength(1)
    expect(outcome.texts[0]).toMatchObject({ relPath: 'novel.txt', sourcePath: 'novel.txt', encoding: 'utf-8', lineCount: 5 })

    const entry = outcome.manifest.entries[0]!
    expect(entry).toMatchObject({
      sourcePath: 'novel.txt',
      originalPath: 'novel.txt',
      textPath: 'novel.txt',
      encoding: 'utf-8',
      fidelity: 'L1',
      provablyLossless: true,
      lineCount: 5,
      duplicateOf: null,
    })
    // 原件字节与源文件逐字节相同
    expect((await readFile(join(originalRoot(), 'novel.txt'))).equals(await readFile(source))).toBe(true)
    // 文本副本与清单登记的 sha256 相符
    const textBytes = await readFile(join(textRoot(), 'novel.txt'))
    expect(textBytes.toString('utf8')).toBe(text)
    expect(entry.textSha256).toBe(sha256Of(textBytes))
    expect(entry.sha256).toBe(sha256Of(await readFile(source)))

    // 清单与编码报告落盘，且报告逐条列出格式/编码/保真/行数
    const manifest = JSON.parse(await readFile(join(sourceRoot(), fidelity().manifestFile), 'utf8')) as ImportManifest
    expect(manifest.novelDirName).toBe('nv-1')
    expect(manifest.entries).toHaveLength(1)
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain('| 源文件 | 原件 | 格式 | 编码 | 保真 | 文本行数 | 备注 |')
    expect(report).toContain('novel.txt')
    expect(report).toContain('utf-8')
  })

  it('GBK 原稿：解码为 UTF-8 落盘，原件仍为 GBK 字节（编码不明的字节零丢失）', async () => {
    const source = join(externalDir, 'gbk.txt')
    const body = gbk('第一章 起风\n\n陆昭来药铺。\n\n白玉佩不是信物，是钥匙。')
    await writeFile(source, latin1Bytes(body), 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [source])

    const entry = outcome.manifest.entries[0]!
    expect(entry.encoding).toBe('gb18030')
    expect(entry.fidelity).toBe('L1')
    expect(entry.provablyLossless).toBe(false)
    // 原件是 GBK 字节，与源一致
    expect((await readFile(join(originalRoot(), 'gbk.txt'))).equals(await readFile(source))).toBe(true)
    // 文本副本是可读中文
    expect((await readFile(join(textRoot(), 'gbk.txt'), 'utf8'))).toContain('白玉佩不是信物，是钥匙。')
  })

  it('UTF-8 非 CJK 字母与弯引号/破折号文本：不被二进制闸门误归档，按 L1 正常收编', async () => {
    const russian = 'Глава первая\n\n«Привет», — сказала она…\n'
    const vietnamese = 'Chương một\n\n“Đây là” — cô ấy nói…\n'
    const ru = join(externalDir, 'ru.txt')
    const vi = join(externalDir, 'vi.txt')
    await writeFile(ru, russian, 'utf8')
    await writeFile(vi, vietnamese, 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [ru, vi])

    expect(outcome.usableTextCount).toBe(2)
    expect(outcome.manifest.entries.map(entry => ({ fidelity: entry.fidelity, textPath: entry.textPath }))).toEqual([
      { fidelity: 'L1', textPath: 'ru.txt' },
      { fidelity: 'L1', textPath: 'vi.txt' },
    ])
  })

  it('UTF-8 日文/韩文原稿：假名与谚文计入 CJK 族，不被二进制闸门归档', async () => {
    // 旧口径只认汉字/全角/ASCII：韩文整篇可打印占比 0、日文以假名为主时低于下限，会被整份当二进制
    const japaneseText = '第一章 起风\n\n静かな夜でした。\n猫が好きです。\n'
    const koreanText = '제1장 바람\n\n고요한 밤이었습니다.\n'
    const japanese = join(externalDir, 'jp.txt')
    const korean = join(externalDir, 'kr.txt')
    await writeFile(japanese, japaneseText, 'utf8')
    await writeFile(korean, koreanText, 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [japanese, korean])

    expect(outcome.usableTextCount).toBe(2)
    const jp = outcome.manifest.entries.find(entry => entry.sourcePath === 'jp.txt')!
    const kr = outcome.manifest.entries.find(entry => entry.sourcePath === 'kr.txt')!
    expect(jp).toMatchObject({ fidelity: 'L1', encoding: 'utf-8', textPath: 'jp.txt' })
    expect(kr).toMatchObject({ fidelity: 'L1', encoding: 'utf-8', textPath: 'kr.txt' })
    expect(await readFile(join(textRoot(), 'jp.txt'), 'utf8')).toBe(japaneseText)
    expect(await readFile(join(textRoot(), 'kr.txt'), 'utf8')).toBe(koreanText)
  })

  it('同名原稿（不同目录同名文件）按来源目录分置，各自保留原路径不互相覆盖', async () => {
    const root = join(externalDir, '整本稿')
    await mkdir(join(root, '上'), { recursive: true })
    await mkdir(join(root, '下'), { recursive: true })
    await writeFile(join(root, '上', 'novel.txt'), '上册正文。\n', 'utf8')
    await writeFile(join(root, '下', 'novel.txt'), '下册正文。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [root])

    // 目录源以来源目录名为首段，两份同名稿分处不同子树，来源目录结构原样保留
    const originalPaths = outcome.manifest.entries.map(item => item.originalPath).sort()
    expect(originalPaths).toEqual(['整本稿/上/novel.txt', '整本稿/下/novel.txt'])
    const textPaths = outcome.manifest.entries.map(item => item.textPath).sort()
    expect(textPaths).toEqual(['整本稿/上/novel.txt', '整本稿/下/novel.txt'])
    const contents = await Promise.all(textPaths.map(path => readFile(join(textRoot(), path!), 'utf8')))
    expect(contents.sort()).toEqual(['上册正文。\n', '下册正文。\n'])
    // 两条来源路径保持各自的相对位置
    expect(outcome.manifest.entries.map(item => item.sourcePath).sort()).toEqual(['上/novel.txt', '下/novel.txt'])
  })

  it('多源同名文件源按 -2 派生落盘名，外部来源路径仍按原文件名登记', async () => {
    await mkdir(join(externalDir, '甲'), { recursive: true })
    await mkdir(join(externalDir, '乙'), { recursive: true })
    const first = join(externalDir, '甲', '正文.txt')
    const second = join(externalDir, '乙', '正文.txt')
    await writeFile(first, '甲稿。\n', 'utf8')
    await writeFile(second, '乙稿。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [first, second])

    const originalPaths = outcome.manifest.entries.map(item => item.originalPath).sort()
    expect(originalPaths).toEqual(['正文-2.txt', '正文.txt'])
    expect(outcome.manifest.entries.map(item => item.sourcePath).sort()).toEqual(['正文.txt', '正文.txt'])
    const textPaths = outcome.manifest.entries.map(item => item.textPath).sort()
    expect(textPaths).toEqual(['正文-2.txt', '正文.txt'])
    const contents = await Promise.all(textPaths.map(path => readFile(join(textRoot(), path!), 'utf8')))
    expect(contents.sort()).toEqual(['乙稿。\n', '甲稿。\n'])
  })

  it('同内容不同格式的两份稿：按 sha256 标注副本，副本不进候选面', async () => {
    const body = '第一章 起风\n\n陆昭来药铺。\n'
    const root = join(externalDir, '整本稿')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'chapter-01.md'), body, 'utf8')
    await writeFile(join(root, 'chapter-01.txt'), body, 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [root])

    // 两条都全量留档（原件逐字节都在），但只有主条目提供可读文本
    expect(outcome.manifest.entries).toHaveLength(2)
    expect(outcome.manifest.entries.filter(item => item.duplicateOf !== null)).toHaveLength(1)
    expect(outcome.texts).toHaveLength(1)
    expect(outcome.usableTextCount).toBe(1)
    // 副本的文本投影派生名，不覆盖主条目那份
    const textPaths = outcome.manifest.entries.map(item => item.textPath).sort()
    expect(textPaths).toEqual(['整本稿/chapter-01-2.txt', '整本稿/chapter-01.txt'])
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain(fidelity().states.duplicateHint.split('{source}')[0]!)
  })

  it('同 stem 不同内容的 md / txt 并存：文本投影各占一份，不互相覆盖', async () => {
    const root = join(externalDir, '整本稿')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'chapter-01.md'), '# 第1章 起风\n\n甲稿正文。\n', 'utf8')
    await writeFile(join(root, 'chapter-01.txt'), '第一章 起风\n\n乙稿正文。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [root])

    expect(outcome.texts).toHaveLength(2)
    expect(outcome.manifest.entries.every(item => item.duplicateOf === null)).toBe(true)
    const bodies = await Promise.all(outcome.texts.map(item => readFile(join(textRoot(), item.relPath), 'utf8')))
    expect(bodies.join('')).toContain('甲稿正文。')
    expect(bodies.join('')).toContain('乙稿正文。')
  })

  it('仅含空白字符的文本判为不可读：原件留档但不入 texts', async () => {
    const source = join(externalDir, 'blank.txt')
    await writeFile(source, '   \n\t\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [source])

    expect(outcome.texts).toEqual([])
    expect(outcome.usableTextCount).toBe(0)
    expect(outcome.manifest.skipped).toEqual([{ sourcePath: 'blank.txt', reason: 'unreadable' }])
    // 原件仍留档，供人工核对
    expect((await readFile(join(originalRoot(), 'blank.txt'), 'utf8'))).toBe('   \n\t\n')
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain('## 跳过')
    expect(report).toContain(fidelity().skipReasons.unreadable)
  })

  it('二进制文件（可打印占比低）只留档不进 文本/', async () => {
    const source = join(externalDir, 'blob.bin')
    // latin1 解码后大半落在可打印区间之外，且无 NUL 字节
    const bytes = Buffer.from(Uint8Array.from({ length: 64 }, (_item, index) => 0x80 + (index % 0x20)))
    await writeFile(source, bytes)

    const outcome = await collectSources(novelPath, 'nv-1', [source])

    expect(outcome.texts).toEqual([])
    const entry = outcome.manifest.entries[0]!
    expect(entry.fidelity).toBe('archive')
    expect(entry.textPath).toBeNull()
    expect(entry.encoding).toBeNull()
    expect(entry.provablyLossless).toBe(true)
    expect((await readFile(join(originalRoot(), 'blob.bin'))).equals(bytes)).toBe(true)
    // 二进制留档不进 文本/ 目录
    expect(await readdir(textRoot())).toEqual([])
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain('二进制留档')
  })

  it('含 NUL 字节的文件直接判为二进制留档', async () => {
    const source = join(externalDir, 'nul.txt')
    await writeFile(source, Buffer.from([0x4a, 0x00, 0x4b, 0x0a]))

    const outcome = await collectSources(novelPath, 'nv-1', [source])
    expect(outcome.manifest.entries[0]!.fidelity).toBe('archive')
    expect(outcome.manifest.entries[0]!.textPath).toBeNull()
  })

  it('不存在的源路径记为不可读，不中断其余源', async () => {
    const good = join(externalDir, 'ok.txt')
    await writeFile(good, '正文。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [join(externalDir, '缺失.txt'), good])

    expect(outcome.texts.map(item => item.relPath)).toEqual(['ok.txt'])
    expect(outcome.manifest.skipped).toEqual([{ sourcePath: join(externalDir, '缺失.txt'), reason: 'unreadable' }])
  })

  it('符号链接源按 link_rejected 拒绝（不跟随链接读外部内容）', async () => {
    const real = join(externalDir, 'real.txt')
    await writeFile(real, '真实正文。\n', 'utf8')
    const link = join(externalDir, 'link.txt')
    await symlink(real, link, 'file')

    const outcome = await collectSources(novelPath, 'nv-1', [link])

    expect(outcome.texts).toEqual([])
    expect(outcome.manifest.skipped).toEqual([{ sourcePath: link.replace(/\\/g, '/'), reason: 'link_rejected' }])
  })

  it('目录源同名再派生：两个同名目录源各自成前缀（-2），互不覆盖', async () => {
    await mkdir(join(externalDir, '甲', '稿'), { recursive: true })
    await mkdir(join(externalDir, '乙', '稿'), { recursive: true })
    await writeFile(join(externalDir, '甲', '稿', 'a.txt'), '甲稿正文。\n', 'utf8')
    await writeFile(join(externalDir, '乙', '稿', 'b.txt'), '乙稿正文。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [join(externalDir, '甲', '稿'), join(externalDir, '乙', '稿')])

    const roots = outcome.manifest.entries.map(entry => entry.sourceRoot).sort()
    expect(roots).toEqual(['稿', '稿-2'])
    const textPaths = outcome.texts.map(item => item.relPath).sort()
    expect(textPaths).toEqual(['稿-2/b.txt', '稿/a.txt'])
    const bodies = await Promise.all(textPaths.map(path => readFile(join(textRoot(), path), 'utf8')))
    expect(bodies.sort()).toEqual(['乙稿正文。\n', '甲稿正文。\n'])
  })

  it('来源目录名是 `..` 时前缀回退固定名：原件与文本都留在各自根内，不向上逃逸', async () => {
    // `C:\x\子目录\..` 解析到 `C:\x`，basename 却是 `..`：直接当首段会让相对路径变成 `../a.txt`
    await mkdir(join(externalDir, '子目录'), { recursive: true })
    await writeFile(join(externalDir, 'a.txt'), '正文。\n', 'utf8')

    // 不能用 join 拼接：path.join 会把 `..` 归一掉，必须保留字面 `..` 段才能命中前缀守卫
    const outcome = await collectSources(novelPath, 'nv-1', [`${join(externalDir, '子目录')}${sep}..`])

    const entry = outcome.manifest.entries[0]!
    expect(entry.sourceRoot).toBe('source')
    expect(entry.originalPath).toBe('source/a.txt')
    expect(entry.textPath).toBe('source/a.txt')
    // 两份产物都落在各自根下（逐字节可读回），而不是导入原稿根或更上层
    expect(await readFile(join(originalRoot(), 'source', 'a.txt'), 'utf8')).toBe('正文。\n')
    expect(await readFile(join(textRoot(), 'source', 'a.txt'), 'utf8')).toBe('正文。\n')
  })

  it('遍历遇非文件非目录条目（命名管道一类）静默跳过，不登记也不中断', async () => {
    const dir = join(externalDir, '稿')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'a.txt'), '甲。\n', 'utf8')
    readdirInjection.rule = { target: dir, name: 'pipe' }
    try {
      const outcome = await collectSources(novelPath, 'nv-1', [dir])
      expect(outcome.texts.map(item => item.relPath)).toEqual(['稿/a.txt'])
      expect(outcome.manifest.entries).toHaveLength(1)
      expect(outcome.manifest.skipped).toEqual([])
    } finally {
      readdirInjection.rule = null
    }
  })

  it('目录源递归收编，目录内符号链接条目同样被拒绝', async () => {
    await mkdir(join(externalDir, '稿'), { recursive: true })
    await writeFile(join(externalDir, '稿', 'a.txt'), '甲。\n', 'utf8')
    const link = join(externalDir, '稿', 'link.txt')
    await symlink(join(externalDir, '稿', 'a.txt'), link, 'file')

    const outcome = await collectSources(novelPath, 'nv-1', [join(externalDir, '稿')])

    expect(outcome.texts.map(item => item.relPath)).toEqual(['稿/a.txt'])
    expect(outcome.manifest.entries.map(item => item.sourcePath)).toEqual(['a.txt'])
    expect(outcome.manifest.skipped).toEqual([{ sourcePath: 'link.txt', reason: 'link_rejected' }])
  })

  it('目录层级超出上限时该子树记 depth_exceed 并跳过', async () => {
    // 用出厂 maxDepth 构造刚好越界的层级：maxDepth+1 层子目录
    const deep = fidelity().limits.maxDepth + 1
    let dir = join(externalDir, '稿')
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < deep; i += 1) {
      dir = join(dir, `层${i}`)
      await mkdir(dir)
    }
    await writeFile(join(dir, '深处.txt'), '深处正文。\n', 'utf8')
    // 同级放一份浅层文本，确认浅层仍被收编
    await writeFile(join(externalDir, '稿', '浅.txt'), '浅层正文。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [join(externalDir, '稿')])

    expect(outcome.texts.map(item => item.relPath)).toEqual(['稿/浅.txt'])
    expect(outcome.manifest.skipped.some(item => item.reason === 'depth_exceed')).toBe(true)
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain(fidelity().skipReasons.depth_exceed)
  })

  it('文件数超出上限后其余文件记 count_exceed（不静默丢条目）', async () => {
    const dir = join(externalDir, '稿')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'a.txt'), '甲。\n', 'utf8')
    await writeFile(join(dir, 'b.txt'), '乙。\n', 'utf8')
    // 上限取 1：收第一份后即触顶，第二份在遍历条目时记 count_exceed
    setFidelity({ limits: { ...fidelity().limits, maxFileCount: 1 } })
    try {
      const outcome = await collectSources(novelPath, 'nv-1', [dir])
      expect(outcome.texts).toHaveLength(1)
      expect(outcome.manifest.skipped).toEqual([{ sourcePath: 'b.txt', reason: 'count_exceed' }])
      const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
      expect(report).toContain(fidelity().skipReasons.count_exceed)
    } finally {
      restoreFidelity()
    }
  })

  it('文件数已触顶时不再进入新目录，整棵子树记 count_exceed', async () => {
    await mkdir(join(externalDir, '稿', '子'), { recursive: true })
    await writeFile(join(externalDir, '稿', 'a.txt'), '甲。\n', 'utf8')
    await writeFile(join(externalDir, '稿', '子', '深处.txt'), '深处。\n', 'utf8')
    setFidelity({ limits: { ...fidelity().limits, maxFileCount: 1 } })
    try {
      const outcome = await collectSources(novelPath, 'nv-1', [join(externalDir, '稿')])
      expect(outcome.texts.map(item => item.relPath)).toEqual(['稿/a.txt'])
      // 子目录整棵跳过，目录名以 posix 相对路径登记
      expect(outcome.manifest.skipped).toEqual([{ sourcePath: '子', reason: 'count_exceed' }])
    } finally {
      restoreFidelity()
    }
  })

  it('文件数上限是跨源共享的全局预算：一个源触顶后其余源只记首条 count_exceed，不再逐文件膨胀', async () => {
    await mkdir(join(externalDir, '甲'), { recursive: true })
    await mkdir(join(externalDir, '乙'), { recursive: true })
    await writeFile(join(externalDir, '甲', 'a.txt'), '甲。\n', 'utf8')
    await writeFile(join(externalDir, '乙', 'b.txt'), '乙。\n', 'utf8')
    await writeFile(join(externalDir, '乙', 'c.txt'), '丙。\n', 'utf8')
    const direct = join(externalDir, '直选.txt')
    await writeFile(direct, '直。\n', 'utf8')
    setFidelity({ limits: { ...fidelity().limits, maxFileCount: 1 } })
    try {
      const outcome = await collectSources(novelPath, 'nv-1', [join(externalDir, '甲'), join(externalDir, '乙'), direct])
      expect(outcome.texts.map(item => item.relPath)).toEqual(['甲/a.txt'])
      expect(outcome.manifest.skipped).toEqual([
        { sourcePath: 'b.txt', reason: 'count_exceed' },
        { sourcePath: direct.replace(/\\/g, '/'), reason: 'count_exceed' },
      ])
    } finally {
      restoreFidelity()
    }
  })

  it('单文件超上限时记 size_exceed 且不入 texts', async () => {
    const big = join(externalDir, '大.txt')
    const small = join(externalDir, '小.txt')
    await writeFile(big, '大'.repeat(64), 'utf8')
    await writeFile(small, '小。\n', 'utf8')
    // 上限取 8 字节：大文件超限跳过，小文件照常迁入
    setFidelity({ limits: { ...fidelity().limits, maxFileBytes: 8 } })
    try {
      const outcome = await collectSources(novelPath, 'nv-1', [big, small])
      expect(outcome.texts.map(item => item.relPath)).toEqual(['小.txt'])
      expect(outcome.manifest.skipped).toEqual([{ sourcePath: '大.txt', reason: 'size_exceed' }])
      const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
      expect(report).toContain(fidelity().skipReasons.size_exceed)
    } finally {
      restoreFidelity()
    }
  })

  it('子目录 readdir 失败时该子树记 unreadable（不中断其余条目，也不伪装成空目录）', async () => {
    const dir = join(externalDir, '稿')
    const locked = join(dir, '锁定')
    await mkdir(locked, { recursive: true })
    await writeFile(join(dir, 'a.txt'), '甲。\n', 'utf8')
    await writeFile(join(locked, '深处.txt'), '深处。\n', 'utf8')
    // 不走真实权限：Windows 提权进程默认带「跳过遍历检查」特权，`icacls /deny :(RD)`（含 /inheritance:r 全拒）
    // 仍让 Node 的 readdir 成功——B0 门禁首轮实测七种 ACL 形态无一使 readdir 失败，用例会以「深处.txt 也被收编」假红。
    // 故经 readdir 注入桩复现目录级读取失败，走 collectSources 的 readdir 失败分支，两端平台同覆盖。
    readdirInjection.rule = { target: locked, reject: true }
    try {
      const outcome = await collectSources(novelPath, 'nv-1', [dir])
      // 不可读子树贡献零条目，但必须在清单/报告里登记 unreadable：静默丢失等于谎报「全部收编」
      expect(outcome.texts.map(item => item.relPath)).toEqual(['稿/a.txt'])
      expect(outcome.manifest.skipped).toEqual([{ sourcePath: '锁定', reason: 'unreadable' }])
      expect(outcome.manifest.entries.map(item => item.sourcePath)).toEqual(['a.txt'])
      const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
      expect(report).toContain(`锁定：${fidelity().skipReasons.unreadable}`)
    } finally {
      readdirInjection.rule = null
    }
  })

  it.skipIf(process.platform !== 'win32')('既非文件也非目录也非符号链接的源（字符设备）记为不可读', async () => {
    // //./NUL 是 Windows 字符设备：lstat 成功，但 isFile/isDirectory/isSymbolicLink 三个判定皆为 false，
    // 正好落到收编末尾那条「三者都不是」的兜底分支
    const device = '//./NUL'
    const outcome = await collectSources(novelPath, 'nv-1', [device])
    expect(outcome.texts).toEqual([])
    expect(outcome.manifest.entries).toEqual([])
    expect(outcome.manifest.skipped).toEqual([{ sourcePath: device, reason: 'unreadable' }])
  })

  it('用户中止时抛中文错误（不静默出半套产物）', async () => {
    const source = join(externalDir, 'a.txt')
    await writeFile(source, '正文。\n', 'utf8')
    const controller = new AbortController()
    controller.abort()
    await expect(collectSources(novelPath, 'nv-1', [source], controller.signal)).rejects.toThrow('导入已中止')
  })
})

describe('import-collect / 收集后落盘前复核', () => {
  it('复核 lstat 抛错（收集后候选已被删除）：记 unreadable，其余候选照常收编', async () => {
    const doomed = join(externalDir, 'a.txt')
    const good = join(externalDir, 'b.txt')
    await writeFile(doomed, '甲。\n', 'utf8')
    await writeFile(good, '乙。\n', 'utf8')
    // 展开清单那次 lstat 放行（isFile 成立 → 进候选），第 2 次（copyFile 前的复核）抛 ENOENT
    lstatInjection.rule = { target: doomed, fromHit: 2, fail: 'throw', hits: 0 }

    const outcome = await collectSources(novelPath, 'nv-1', [doomed, good])

    expect(outcome.manifest.skipped).toEqual([{ sourcePath: 'a.txt', reason: 'unreadable' }])
    expect(outcome.manifest.entries.map(item => item.sourcePath)).toEqual(['b.txt'])
    expect(outcome.texts.map(item => item.relPath)).toEqual(['b.txt'])
    expect(outcome.usableTextCount).toBe(1)
    // 复核在 copyFile 之前：失效候选不得留下原件
    expect(await readdir(originalRoot())).toEqual(['b.txt'])
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain(`- a.txt：${fidelity().skipReasons.unreadable}`)
  })

  it('复核 lstat 返回非文件形态（收集后被换成目录）：同记 unreadable 且零产物', async () => {
    const victim = join(externalDir, 'ghost.md')
    await writeFile(victim, '幽灵正文。\n', 'utf8')
    lstatInjection.rule = { target: victim, fromHit: 2, fail: 'notFile', hits: 0 }

    const outcome = await collectSources(novelPath, 'nv-1', [victim])

    expect(outcome.manifest.skipped).toEqual([{ sourcePath: 'ghost.md', reason: 'unreadable' }])
    expect(outcome.manifest.entries).toEqual([])
    expect(outcome.manifest.rejected).toEqual([])
    expect(outcome.texts).toEqual([])
    expect(outcome.usableTextCount).toBe(0)
    // 原件/ 与 文本/ 都建好但空：形态不再成立的东西不留半截产物
    expect(await readdir(originalRoot())).toEqual([])
    expect(await readdir(textRoot())).toEqual([])
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain(`- ghost.md：${fidelity().skipReasons.unreadable}`)
  })
})

describe('import-collect / 容器格式收编', () => {
  it('docx 转纯文本落 文本/ 并记 L2 字符级保真，转换文本与磁盘一致', async () => {
    const source = join(externalDir, 'a.docx')
    await writeFile(source, docxOf(['第一章 甲', '他终于明白这道理。']))

    const outcome = await collectSources(novelPath, 'nv-1', [source])

    const entry = outcome.manifest.entries[0]!
    expect(entry).toMatchObject({ originalPath: 'a.docx', textPath: 'a.txt', converted: 'docx', fidelity: 'L2', encoding: 'utf-8' })
    const textBytes = await readFile(join(textRoot(), 'a.txt'))
    expect(textBytes.toString('utf8')).toContain('第一章 甲')
    expect(entry.textSha256).toBe(sha256Of(textBytes))
    // 原件与转换源字节一致
    expect((await readFile(join(originalRoot(), 'a.docx'))).equals(await readFile(source))).toBe(true)
  })

  it('epub 转纯文本落 文本/ 并记 L2', async () => {
    const source = join(externalDir, 'b.epub')
    const bytes = zipSync({
      'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
      'OEBPS/content.opf': strToU8('<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
      'OEBPS/ch1.xhtml': strToU8('<html><body><p>第一章 甲</p></body></html>'),
    })
    await writeFile(source, bytes)

    const outcome = await collectSources(novelPath, 'nv-1', [source])
    const entry = outcome.manifest.entries[0]!
    expect(entry).toMatchObject({ converted: 'epub', fidelity: 'L2', textPath: 'b.txt' })
    expect((await readFile(join(textRoot(), 'b.txt'), 'utf8'))).toContain('第一章 甲')
  })

  it('容器解包失败（缺 word/document.xml）记 container_convert_failed 并留档', async () => {
    const source = join(externalDir, '坏.docx')
    await writeFile(source, zipSync({ '其他.xml': strToU8('<a/>') }))

    const outcome = await collectSources(novelPath, 'nv-1', [source])

    expect(outcome.texts).toEqual([])
    expect(outcome.manifest.rejected).toEqual([{ sourcePath: '坏.docx', reason: 'container_convert_failed' }])
    expect(outcome.manifest.entries[0]!.fidelity).toBe('archive')
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain('## 未纳入识别（仅留原件）')
    expect(report).toContain(fidelity().skipReasons.container_convert_failed)
  })

  it('PDF 记 pdf_unsupported 并在报告给出转出指引，其余文件照常迁入', async () => {
    const pdf = join(externalDir, '稿.pdf')
    await writeFile(pdf, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]))
    const text = join(externalDir, '稿.txt')
    await writeFile(text, '正文。\n', 'utf8')

    const outcome = await collectSources(novelPath, 'nv-1', [pdf, text])

    expect(outcome.manifest.rejected).toEqual([{ sourcePath: '稿.pdf', reason: 'pdf_unsupported' }])
    expect(outcome.texts.map(item => item.relPath)).toEqual(['稿.txt'])
    const report = await readFile(join(sourceRoot(), fidelity().encodingReportFile), 'utf8')
    expect(report).toContain(fidelity().rejectedPdfHint)
  })

  it('其它排版/专有格式（mobi）记 unsupported_type', async () => {
    const source = join(externalDir, 'x.mobi')
    await writeFile(source, 'MOBI-ish')

    const outcome = await collectSources(novelPath, 'nv-1', [source])
    expect(outcome.manifest.rejected).toEqual([{ sourcePath: 'x.mobi', reason: 'unsupported_type' }])
    expect(outcome.manifest.entries[0]!.fidelity).toBe('archive')
  })
})

describe('import-collect / 断点续跑读回', () => {
  it('readManifest 读回收编清单；目录尚未建立时返回 null', async () => {
    const source = join(externalDir, 'a.txt')
    await writeFile(source, '正文。\n', 'utf8')
    expect(await readManifest(novelPath)).toBeNull()

    await collectSources(novelPath, 'nv-1', [source])
    const manifest = await readManifest(novelPath)
    expect(manifest).not.toBeNull()
    expect(manifest!.novelDirName).toBe('nv-1')
    expect(manifest!.entries[0]!.textPath).toBe('a.txt')
  })

  it('readManifest 遇损坏 JSON 或非数组 entries 时返回 null（不抛给上层）', async () => {
    await mkdir(sourceRoot(), { recursive: true })
    await writeFile(join(sourceRoot(), fidelity().manifestFile), '{ 坏掉的 JSON', 'utf8')
    expect(await readManifest(novelPath)).toBeNull()

    await writeFile(join(sourceRoot(), fidelity().manifestFile), JSON.stringify({ version: 1, entries: '不是数组' }), 'utf8')
    expect(await readManifest(novelPath)).toBeNull()
  })

})


