/**
 * 全局查找/替换引擎单测（src/main/fs/search-ops.ts，unit 口径）
 *
 * 真实临时文件系统 + 受控故障层（node:fs/promises 的 stat/readFile 按路径注入失败与内容覆写，
 * 其余调用透传真实实现）——覆盖树快照与磁盘之间的读失败竞态防线。
 *
 * 覆盖设计契约：
 * - 作用域单一事实源 = readTree 展平（.inkmind、二进制文件不可达/跳过）
 * - File mask：include/exclude、按名/按全路径 glob、'?' 不跨 '/'、特殊字符转义、空串等价无 mask
 * - 匹配语义：大小写、整词（Unicode 环视）、跨行命中、m flag、空匹配防死循环、非法正则中文错误
 * - $ 反向引用展开全分支（$$ $& $` $' $n $0n $nn $<name>、无效引用原样保留、未命中组展开空串）
 * - 上限与截断：maxFileSize/maxTotalMatches/maxResultFiles 经 setAppConstants 临时调低驱动
 * - 版本契约：搜索发布 SearchFileResult.revision（mtimeMs/size/contentHash），替换必须原样回传；
 *   缺项/形态非法/漂移（mtime、size、内容 hash）一律整文件拒绝，替换前后各有一次写前复核
 * - 替换：锁定跳过、excludes 剔除、visibleLimits 裁剪、写入失败归因、CAS expectedContent 透传
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'
import type {
  ReplaceFileResult,
  SearchFileRevision,
  SearchInFilesInput,
} from '../../../src/shared/types/search.js'

// 受控故障层：命中集合的路径按 readFailCode 抛错，其余透传真实实现（模拟树快照与磁盘间的竞态删除/权限故障）；
// readOverride 让指定路径的第 N 次读取返回受控内容（模拟两次稳定读取之间文件被改写），
// readFailFrom 让指定路径自第 N 次读取起失败（模拟写后复核阶段的读取故障）
const ctl = vi.hoisted(() => ({
  statFail: new Set<string>(),
  statOverride: null as null | { suffix: string; call: number; sizeDelta: number },
  statCounts: new Map<string, number>(),
  readFail: new Set<string>(),
  readFailCode: 'EACCES',
  readOverride: null as null | { suffix: string; call: number; content: string },
  readFailFrom: null as null | { suffix: string; call: number },
  readCounts: new Map<string, number>(),
}))

/** 路径归一：Windows 反斜杠统一为 '/'，使后缀匹配与平台无关 */
function pathKey(value: unknown): string {
  return String(value).replace(/\\/g, '/')
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: (async (p: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
      if (ctl.statFail.has(String(p))) throw Object.assign(new Error('stat 失败'), { code: 'EACCES' })
      const key = pathKey(p)
      const seen = (ctl.statCounts.get(key) ?? 0) + 1
      ctl.statCounts.set(key, seen)
      const info = await (actual.stat as (...a: unknown[]) => Promise<{ size: number }>)(p, ...rest)
      const override = ctl.statOverride
      // 稳定读取的读前/读后两次 stat：第 N 次改写体积即制造「读取期间文件已变化」窗口
      if (override && key.endsWith(override.suffix) && seen === override.call) {
        return { ...info, size: info.size + override.sizeDelta }
      }
      return info
    }) as typeof actual.stat,
    readFile: (async (p: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
      const key = pathKey(p)
      const seen = (ctl.readCounts.get(key) ?? 0) + 1
      ctl.readCounts.set(key, seen)
      const failFrom = ctl.readFailFrom
      if (ctl.readFail.has(String(p)) || (failFrom && key.endsWith(failFrom.suffix) && seen >= failFrom.call)) {
        throw Object.assign(new Error('readFile 失败'), { code: ctl.readFailCode })
      }
      const override = ctl.readOverride
      if (override && key.endsWith(override.suffix) && seen === override.call) {
        return override.content as Awaited<ReturnType<typeof actual.readFile>>
      }
      return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    }) as typeof actual.readFile,
  }
})

import { searchInFiles, replaceInFiles } from '../../../src/main/fs/search-ops.js'

let root: string
let cwd: string

/** 落盘缝注入：直接写工作区文件，并记录 (path, content, expectedContent) 供 CAS 契约断言 */
const writeCalls: Array<{ path: string; content: string; expected: string | undefined }> = []
const write = async (filePath: string, content: string, expectedContent: string): Promise<void> => {
  writeCalls.push({ path: filePath, content, expected: expectedContent })
  await writeFile(join(cwd, filePath), content, 'utf-8')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-search-'))
  cwd = join(root, '书')
  for (const dir of ['正文', '资料库', '设计']) {
    await mkdir(join(cwd, dir), { recursive: true })
  }
  ctl.statFail.clear()
  ctl.statOverride = null
  ctl.statCounts.clear()
  ctl.readFail.clear()
  ctl.readFailCode = 'EACCES'
  ctl.readOverride = null
  ctl.readFailFrom = null
  ctl.readCounts.clear()
  writeCalls.length = 0
})

afterEach(async () => {
  await rmWithRetry(root).catch(() => undefined)
})

/** 内容 hash（与 search-ops 的 contentHash 同算法：sha256(utf-8 正文)） */
function hashOf(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** 直接快照磁盘上的文件版本（mtimeMs/size/contentHash 三元组） */
async function revisionOf(path: string): Promise<SearchFileRevision> {
  const info = await stat(join(cwd, path))
  const content = await readFile(join(cwd, path), 'utf-8')
  return { mtimeMs: info.mtimeMs, size: info.size, contentHash: hashOf(content) }
}

/** 搜索发布的版本快照（渲染端回传的 revisions 载荷，缺它即整文件拒绝） */
async function searchRevisionOf(path: string, input: Partial<SearchInFilesInput> = {}): Promise<SearchFileRevision> {
  const result = await searchInFiles(cwd, { query: '目标词', mode: 'replace', replacement: 'x', ...input })
  const file = result.files.find(item => item.path === path)
  if (!file) throw new Error(`搜索未命中 ${path}，无法取得版本快照`)
  return file.revision
}

/** 替换入参装配：revisions 以 path 为键（缺项即整文件拒绝，与渲染端回传形态同构） */
function replaceInput(
  paths: string[],
  revisions: Record<string, SearchFileRevision>,
  rest: Partial<{ query: string; replacement: string; mask: string; regex: boolean; excludes: Array<{ path: string; index: number }>; visibleLimits: Array<{ path: string; limit: number }> }> = {},
) {
  return {
    query: rest.query ?? '目标词',
    replacement: rest.replacement ?? '新词',
    paths,
    revisions: Object.entries(revisions).map(([path, revision]) => ({ path, revision })),
    ...(rest.mask === undefined ? {} : { mask: rest.mask }),
    ...(rest.regex === undefined ? {} : { regex: rest.regex }),
    ...(rest.excludes === undefined ? {} : { excludes: rest.excludes }),
    ...(rest.visibleLimits === undefined ? {} : { visibleLimits: rest.visibleLimits }),
  }
}

/** 成功替换的逐字段断言：含写后版本与磁盘真值一致（比裸 toEqual 更严） */
async function expectReplaced(
  entry: ReplaceFileResult | undefined,
  expected: { path: string; replacements: number; newContent: string; truncated?: boolean },
): Promise<void> {
  expect(entry).toBeDefined()
  expect(entry?.status).toBe('replaced')
  expect(entry?.path).toBe(expected.path)
  expect(entry?.replacements).toBe(expected.replacements)
  expect(entry?.newContent).toBe(expected.newContent)
  expect(entry?.truncated).toBe(expected.truncated)
  expect(entry?.revision).toEqual(await revisionOf(expected.path))
}

/** 写入 status.json 锁定指定文件（StatusStore.load 真实读取） */
async function lockFiles(paths: string[]): Promise<void> {
  const files: Record<string, { status: string; updatedAt: string }> = {}
  for (const path of paths) files[path] = { status: 'locked', updatedAt: new Date().toISOString() }
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({ schemaVersion: 3, files }), 'utf-8')
}

/** 以 replace 模式搜索单文件，返回逐命中 replacedPreview（$ 引用展开断言专用） */
async function previewsOf(content: string, query: string, replacement: unknown, regex = true): Promise<Array<string | null | undefined>> {
  await writeFile(join(cwd, '正文', 'r.txt'), content, 'utf-8')
  const input = { query, mode: 'replace', replacement, regex } as unknown as SearchInFilesInput
  const result = await searchInFiles(cwd, input)
  const file = result.files.find(f => f.path === '正文/r.txt')
  return file ? file.matches.map(m => m.replacedPreview) : []
}

describe('searchInFiles 作用域', () => {
  it('signal 已中止：立即拒绝（新搜索请求取代旧扫描，不再读完全部文件）', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(searchInFiles(cwd, { query: '任意', mode: 'find' }, controller.signal))
      .rejects.toThrow('搜索已被新请求取代')
  })

  it('仅文本文件参与：.inkmind 与二进制文件不可达，无命中文件不产生结果', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '根目录.md'), '目标词', 'utf-8')
    await writeFile(join(cwd, '正文', '无关.md'), '别的内容', 'utf-8')
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'notes.md'), '目标词', 'utf-8')
    await writeFile(join(cwd, '资料库', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'utf-8')

    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path).sort()).toEqual(['根目录.md', '正文/a.txt'])
    expect(result.truncated).toBe(false)
    expect(result.totalMatches).toBe(2)
    expect(result.totalFiles).toBe(2)
    expect(result.skippedOversize).toEqual([])
  })

  it('读取失败的文件静默跳过（树快照与磁盘的竞态窗口）', async () => {
    await writeFile(join(cwd, '正文', '好.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '正文', '坏.txt'), '目标词', 'utf-8')
    ctl.readFail.add(join(cwd, '正文', '坏.txt'))

    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path)).toEqual(['正文/好.txt'])
  })

  it('stat 失败的文件同样静默跳过', async () => {
    await writeFile(join(cwd, '正文', '好.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '正文', '坏.txt'), '目标词', 'utf-8')
    ctl.statFail.add(join(cwd, '正文', '坏.txt'))

    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files.map(f => f.path)).toEqual(['正文/好.txt'])
  })

  it('读取期间文件被改写（读前/读后体积不一致）：该文件跳过并标记结果不完整', async () => {
    await writeFile(join(cwd, '正文', '好.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '正文', '竞态.txt'), '目标词', 'utf-8')
    // 稳定读取的第 2 次 stat（读后复核）报告不同体积：快照不自洽，一律不发布
    ctl.statOverride = { suffix: '竞态.txt', call: 2, sizeDelta: 1 }

    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })

    expect(result.files.map(f => f.path)).toEqual(['正文/好.txt'])
    expect(result.truncated).toBe(true)
    expect(result.skippedErrors).toEqual([{ path: '正文/竞态.txt', reason: '读取期间文件已变化' }])
  })
})

describe('searchInFiles File mask', () => {
  beforeEach(async () => {
    await writeFile(join(cwd, '正文', '第一章.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '设计', '设定.md'), '目标词', 'utf-8')
    await writeFile(join(cwd, '资料库', '素材.md'), '目标词', 'utf-8')
  })

  it('include 不含 / 按文件名匹配', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '*.txt' })
    expect(result.files.map(f => f.path)).toEqual(['正文/第一章.txt'])
  })

  it('include 含 / 按全路径匹配', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '设计/*' })
    expect(result.files.map(f => f.path)).toEqual(['设计/设定.md'])
  })

  it('exclude 优先于 include：!设计/* 剔除后其余仍收', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '*.md,!设计/*' })
    expect(result.files.map(f => f.path)).toEqual(['资料库/素材.md'])
  })

  it('仅 exclude 规则时无 include 默认全收其余文件', async () => {
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '!*.md' })
    expect(result.files.map(f => f.path)).toEqual(['正文/第一章.txt'])
  })

  it("'?' 匹配单字符但不跨 '/'：全路径 mask 中 ? 不吃分隔符", async () => {
    // '正文?第一章.txt' 含 '/' 走全路径匹配，? 展开为 [^/]，无法命中 '正文/第一章.txt'
    const miss = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '正文?第一章.txt' })
    expect(miss.files).toEqual([])
    const hit = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '正文/*一章.txt' })
    expect(hit.files.map(f => f.path)).toEqual(['正文/第一章.txt'])
  })

  it('glob 特殊字符按字面转义：a+b.md 不匹配 aab.md', async () => {
    await writeFile(join(cwd, '设计', 'a+b.md'), '目标词', 'utf-8')
    await writeFile(join(cwd, '设计', 'aab.md'), '目标词', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: 'a+b.md' })
    expect(result.files.map(f => f.path)).toEqual(['设计/a+b.md'])
  })

  it('空串/纯空白/空项 mask 等价无 mask，项两侧与 ! 后空白被裁剪', async () => {
    const all = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    const blank = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: '  ,,  ' })
    expect(blank.files.map(f => f.path).sort()).toEqual(all.files.map(f => f.path).sort())

    const trimmed = await searchInFiles(cwd, { query: '目标词', mode: 'find', mask: ' !设计/* , *.md ' })
    expect(trimmed.files.map(f => f.path)).toEqual(['资料库/素材.md'])
  })
})

describe('searchInFiles 匹配语义', () => {
  it('大小写敏感开关', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'Hello HELLO hello', 'utf-8')
    const insensitive = await searchInFiles(cwd, { query: 'hello', mode: 'find' })
    expect(insensitive.files[0].matchCount).toBe(3)
    const sensitive = await searchInFiles(cwd, { query: 'hello', mode: 'find', caseSensitive: true })
    expect(sensitive.files[0].matchCount).toBe(1)
  })

  it('整词匹配对中文成立（Unicode 环视）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼睛\n眼\n眼帘', 'utf-8')
    const result = await searchInFiles(cwd, { query: '眼', mode: 'find', wholeWord: true })
    expect(result.files[0].matchCount).toBe(1)
    expect(result.files[0].matches[0].line).toBe(2)
  })

  it('正则跨行命中：line/endLine/偏移换算正确，preview 换行渲染为 ⏎', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '第一行\n闭上眼\n深吸一口气\n缓缓说道\n末行', 'utf-8')
    const result = await searchInFiles(cwd, { query: '闭上眼[\\s\\S]*?说道', mode: 'find', regex: true })
    const match = result.files[0].matches[0]
    expect(match.from).toBe(4)
    expect(match.line).toBe(2)
    expect(match.column).toBe(1)
    expect(match.endLine).toBe(4)
    expect(match.preview.match).toContain('⏎')
  })

  it('m flag：^ 按行首匹配', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '行一开头\n行二开头', 'utf-8')
    const result = await searchInFiles(cwd, { query: '^行.开头', mode: 'find', regex: true })
    expect(result.files[0].matchCount).toBe(2)
    expect(result.files[0].matches[1].line).toBe(2)
    expect(result.files[0].matches[1].column).toBe(1)
  })

  it('非法正则抛中文错误', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '内容', 'utf-8')
    await expect(searchInFiles(cwd, { query: '([', mode: 'find', regex: true })).rejects.toThrow('正则表达式无效')
  })

  it('空匹配正则不死循环：每个空位各计一次命中', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'abc', 'utf-8')
    const result = await searchInFiles(cwd, { query: 'x*', mode: 'find', regex: true })
    expect(result.files[0].matchCount).toBe(4)
    // 末尾空匹配（to === from）：endLine 退化为起始行
    const last = result.files[0].matches[3]
    expect(last.from).toBe(3)
    expect(last.to).toBe(3)
    expect(last.endLine).toBe(1)
  })

  it('纯文本模式 query 中的正则元字符按字面匹配', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'a.c a+c', 'utf-8')
    const result = await searchInFiles(cwd, { query: 'a.c', mode: 'find' })
    expect(result.files[0].matchCount).toBe(1)
  })

  it('预览截断：半径外以 … 标记，半径内完整展示', async () => {
    const radius = C().search.previewRadius
    const content = 'z'.repeat(radius + 10) + '目标' + 'y'.repeat(radius + 10)
    await writeFile(join(cwd, '正文', 'a.txt'), content, 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标', mode: 'find' })
    const preview = result.files[0].matches[0].preview
    expect(preview.before).toBe('…' + 'z'.repeat(radius))
    expect(preview.match).toBe('目标')
    expect(preview.after).toBe('y'.repeat(radius) + '…')
  })

  it('短内容预览无省略号，CRLF 换行同样渲染为 ⏎', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), 'a\r\n目标', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标', mode: 'find' })
    const preview = result.files[0].matches[0].preview
    expect(preview.before).toBe('a⏎')
    expect(preview.after).toBe('')
  })

  it('锁定文件结果携带 locked 标记（查找仍展示）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await lockFiles(['正文/a.txt'])
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files[0].locked).toBe(true)
  })

  it('find 模式不产生 replacedPreview，replace 模式逐命中给出（含 $1）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '（甲）与（乙）', 'utf-8')
    const found = await searchInFiles(cwd, { query: '（(.)）', mode: 'find', regex: true })
    expect(found.files[0].matches.every(m => m.replacedPreview === undefined)).toBe(true)
    const replaced = await searchInFiles(cwd, { query: '（(.)）', mode: 'replace', replacement: '[$1]', regex: true })
    expect(replaced.files[0].matches.map(m => m.replacedPreview)).toEqual(['[甲]', '[乙]'])
  })

  it('替换预览计算异常时降级为 null（防御性归一，不影响其余命中）', async () => {
    // 恶意替换串对象：length 可读、索引访问即抛——expandReplacement 抛出后被 toSearchMatch 捕获
    const hostile = new Proxy(Object('[$1]'), {
      get(_target, prop) {
        if (prop === 'length') return 3
        throw new Error('替换串访问被拒绝')
      },
    })
    const previews = await previewsOf('（甲）', '（(.)）', hostile)
    expect(previews).toEqual([null])
  })
})

describe('$ 反向引用展开（String.replace 语义复刻）', () => {
  it('$$ 展开为字面 $，$& 展开为整个命中', async () => {
    expect(await previewsOf('ab', 'ab', '$$')).toEqual(['$'])
    expect(await previewsOf('ab', 'ab', '[$&]')).toEqual(['[ab]'])
  })

  it('$` 展开为前缀、$\' 展开为后缀', async () => {
    expect(await previewsOf('xxabyy', 'ab', '$`|$\'')).toEqual(['xx|yy'])
  })

  it('模板末尾孤立 $ 与非引用 $x 原样保留', async () => {
    expect(await previewsOf('ab', 'ab', 'A$')).toEqual(['A$'])
    expect(await previewsOf('ab', 'ab', '$x')).toEqual(['$x'])
  })

  it('$<name>：命名组命中展开、未参与命中展开空串、无命名组/未闭合保留字面量', async () => {
    expect(await previewsOf('ab', '(?<w>ab)', '<$<w>>')).toEqual(['<ab>'])
    expect(await previewsOf('b', '(?<p>a)|b', '[$<p>]')).toEqual(['[]'])
    expect(await previewsOf('a', '(a)', '$<a>')).toEqual(['$<a>'])
    expect(await previewsOf('a', '(?<w>a)', '$<w')).toEqual(['$<w'])
  })

  it('两位数引用：组数足够取第 10 组，不足时拆为 $1 + 字面 0', async () => {
    const ten = '(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)'
    expect(await previewsOf('abcdefghij', ten, '$10')).toEqual(['j'])
    expect(await previewsOf('abcdefghij', ten, '$01')).toEqual(['a'])
    expect(await previewsOf('ab', '(a)(b)', '$10')).toEqual(['a0'])
    expect(await previewsOf('ab', '(a)(b)', '$1x')).toEqual(['ax'])
  })

  it('$0/$00 不是引用原样保留，超范围单 digit 同样保留', async () => {
    expect(await previewsOf('ab', '(a)(b)', '$0')).toEqual(['$0'])
    expect(await previewsOf('ab', '(a)(b)', '$00')).toEqual(['$00'])
    expect(await previewsOf('a', '(a)', '$2')).toEqual(['$2'])
  })

  it('组存在但未参与本次命中：$n 与 $nn 均展开为空串', async () => {
    const optional = '(a)(b)?(c)?(d)?(e)?(f)?(g)?(h)?(i)?(j)?'
    expect(await previewsOf('a', optional, '$2')).toEqual([''])
    expect(await previewsOf('a', optional, '$10')).toEqual([''])
  })
})

describe('上限与截断（阈值以 setAppConstants 临时调低驱动）', () => {
  const original = C()
  afterEach(() => { setAppConstants(original) })

  it('超过 maxFileSize 的文件跳过并计入 skippedOversize', async () => {
    setAppConstants({ ...original, search: { ...original.search, maxFileSize: 1 } })
    await writeFile(join(cwd, '正文', 'big.txt'), '目标词', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    expect(result.files).toEqual([])
    expect(result.skippedOversize).toEqual(['正文/big.txt'])
  })

  it('单文件命中超过 maxTotalMatches：裁剪为前缀并置 truncated', async () => {
    setAppConstants({ ...original, search: { ...original.search, maxTotalMatches: 2 } })
    await writeFile(join(cwd, '正文', 'a.txt'), '眼 眼 眼 眼', 'utf-8')
    const result = await searchInFiles(cwd, { query: '眼', mode: 'find' })
    expect(result.files[0].matchCount).toBe(2)
    expect(result.files[0].matches.map(m => m.index)).toEqual([0, 1])
    expect(result.truncated).toBe(true)
    expect(result.totalMatches).toBe(2)
  })

  it('文件数超过 maxResultFiles：后续文件不再收录并置 truncated', async () => {
    setAppConstants({ ...original, search: { ...original.search, maxResultFiles: 1 } })
    await writeFile(join(cwd, '正文', 'A.txt'), '目标', 'utf-8')
    await writeFile(join(cwd, '正文', 'B.txt'), '目标', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标', mode: 'find' })
    expect(result.totalFiles).toBe(1)
    expect(result.truncated).toBe(true)
  })

  it('全局命中预算耗尽：后续文件即使有命中也直接截断', async () => {
    setAppConstants({ ...original, search: { ...original.search, maxTotalMatches: 2 } })
    await writeFile(join(cwd, '正文', 'A.txt'), '眼 眼', 'utf-8')
    await writeFile(join(cwd, '正文', 'B.txt'), '眼', 'utf-8')
    const result = await searchInFiles(cwd, { query: '眼', mode: 'find' })
    expect(result.files.map(f => f.path)).toEqual(['正文/A.txt'])
    expect(result.totalMatches).toBe(2)
    expect(result.truncated).toBe(true)
  })

  it('空匹配同样受 maxTotalMatches 哨兵约束', async () => {
    setAppConstants({ ...original, search: { ...original.search, maxTotalMatches: 1 } })
    await writeFile(join(cwd, '正文', 'a.txt'), 'abc', 'utf-8')
    const result = await searchInFiles(cwd, { query: 'x*', mode: 'find', regex: true })
    expect(result.files[0].matchCount).toBe(1)
    expect(result.truncated).toBe(true)
  })
})

describe('replaceInFiles', () => {
  it('替换落盘且 newContent 与磁盘一致，注入缝收到 CAS expectedContent 与写后版本', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '（甲）与（乙）', 'utf-8')
    // 版本快照直接取自搜索结果：渲染端原样回传即可替换
    const revision = await searchRevisionOf('正文/a.txt', { query: '（(.)）', regex: true })
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }, {
      query: '（(.)）', regex: true, replacement: '[$1]',
    }), write)
    await expectReplaced(result.results[0], { path: '正文/a.txt', replacements: 2, newContent: '[甲]与[乙]' })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('[甲]与[乙]')
    expect(writeCalls).toEqual([{ path: '正文/a.txt', content: '[甲]与[乙]', expected: '（甲）与（乙）' }])
  })

  it('excludes 按 (path, index) 精确剔除，同文件多剔除共用一个集合', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼 眼 眼', 'utf-8')
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': await revisionOf('正文/a.txt') }, {
      query: '眼', replacement: '目',
      excludes: [{ path: '正文/a.txt', index: 1 }, { path: '正文/a.txt', index: 2 }],
    }), write)
    expect(result.results[0].replacements).toBe(1)
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目 眼 眼')
  })

  it('锁定文件 skipped（锁定）且磁盘不变', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await lockFiles(['正文/a.txt'])
    // 锁定优先于版本校验：即便回传合法版本也拒绝
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': await revisionOf('正文/a.txt') }), write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '锁定' })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词')
  })

  it('读取失败的文件 skipped（ENOENT 归「已不存在」，其它错误归「读取失败」并带原因）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    // 版本快照取自故障装填前（此后该路径的读取一律失败）
    const revision = await revisionOf('正文/a.txt')
    ctl.readFailCode = 'ENOENT'
    ctl.readFail.add(join(cwd, '正文', 'a.txt'))
    const vanished = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)
    expect(vanished.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '已不存在' })

    ctl.readFailCode = 'EACCES'
    const denied = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)
    // 非 ENOENT 故障保留原因文本（不再一律谎称「已不存在」）
    expect(denied.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '读取失败：readFile 失败' })
    expect(writeCalls).toEqual([])
  })

  it('交集外路径 skipped（不在作用域），重复路径去重且结果按提交顺序排列', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'status.json'), '{"schemaVersion":3,"files":{},"directories":{}}', 'utf-8')
    // 交集外路径不进入作用域裁决（连版本校验都不做），作用域内路径按回传版本替换
    const revision = await revisionOf('正文/a.txt')
    const result = await replaceInFiles(
      cwd,
      replaceInput(['.inkmind/status.json', '正文/a.txt', '正文/a.txt', '幽灵.md'], { '正文/a.txt': revision }),
      write,
    )
    // 串行处理：去重后按提交顺序出结果（交集外项就位保留，重复项只出一项）
    expect(result.results).toEqual([
      { path: '.inkmind/status.json', status: 'skipped', reason: '不在作用域' },
      expect.objectContaining({ path: '正文/a.txt', status: 'replaced', replacements: 1, newContent: '新词' }),
      { path: '幽灵.md', status: 'skipped', reason: '不在作用域' },
    ])
    expect(result.results[1].revision).toEqual(await revisionOf('正文/a.txt'))
    expect(await readFile(join(cwd, '.inkmind', 'status.json'), 'utf-8')).toBe('{"schemaVersion":3,"files":{},"directories":{}}')
  })

  it('0 命中与全部剔除均 skipped（无命中，回带观察到的版本），不落盘', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '无关内容', 'utf-8')
    const noHitRevision = await revisionOf('正文/a.txt')
    const noHit = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': noHitRevision }), write)
    expect(noHit.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '无命中', revision: noHitRevision })

    await writeFile(join(cwd, '正文', 'b.txt'), '眼', 'utf-8')
    const allExcluded = await replaceInFiles(cwd, replaceInput(['正文/b.txt'], { '正文/b.txt': await revisionOf('正文/b.txt') }, {
      query: '眼', replacement: '目', excludes: [{ path: '正文/b.txt', index: 0 }],
    }), write)
    // 无命中跳过同样回带观察到的版本，供界面提示重新搜索
    expect(allExcluded.results[0]).toEqual({ path: '正文/b.txt', status: 'skipped', reason: '无命中', revision: await revisionOf('正文/b.txt') })
    expect(await readFile(join(cwd, '正文', 'b.txt'), 'utf-8')).toBe('眼')
    expect(writeCalls).toEqual([])
  })

  it('visibleLimits 裁剪替换范围：仅替换展示内命中并置 truncated', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼 眼 眼', 'utf-8')
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': await revisionOf('正文/a.txt') }, {
      query: '眼', replacement: '目', visibleLimits: [{ path: '正文/a.txt', limit: 2 }],
    }), write)
    await expectReplaced(result.results[0], { path: '正文/a.txt', replacements: 2, newContent: '目 目 眼', truncated: true })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目 目 眼')
  })

  it('非整数/负数 visibleLimit 被忽略，按哨兵上限全量替换', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼 眼 眼', 'utf-8')
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': await revisionOf('正文/a.txt') }, {
      query: '眼', replacement: '目',
      visibleLimits: [{ path: '正文/a.txt', limit: 1.5 }, { path: '正文/a.txt', limit: -1 }],
    }), write)
    expect(result.results[0].replacements).toBe(3)
    expect(result.results[0].truncated).toBeUndefined()
  })

  it('visibleLimit=0 无可替换命中，skipped（无命中）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '眼', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }, {
      query: '眼', replacement: '目', visibleLimits: [{ path: '正文/a.txt', limit: 0 }],
    }), write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '无命中', revision })
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('眼')
  })

  it('替换上限同时受 maxTotalMatches 哨兵钳制（取二者较小）', async () => {
    const original = C()
    setAppConstants({ ...original, search: { ...original.search, maxTotalMatches: 2 } })
    try {
      await writeFile(join(cwd, '正文', 'a.txt'), '眼 眼 眼', 'utf-8')
      const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': await revisionOf('正文/a.txt') }, {
        query: '眼', replacement: '目', visibleLimits: [{ path: '正文/a.txt', limit: 3 }],
      }), write)
      await expectReplaced(result.results[0], { path: '正文/a.txt', replacements: 2, newContent: '目 目 眼', truncated: true })
    } finally {
      setAppConstants(original)
    }
  })

  it('写入失败按错误类型归因：Error 携带消息，非 Error 归一「未知错误」', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    const boomError = async (): Promise<void> => { throw new Error('写盘炸了') }
    const withError = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), boomError)
    expect(withError.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '写入失败：写盘炸了' })

    const boomString = async (): Promise<void> => { throw '原始串' }
    const withString = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), boomString)
    expect(withString.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '写入失败：未知错误' })
    // 两次写入均失败，磁盘保持原样
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词')
  })

  it('跨行命中整体替换', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '前\n旧上\n旧下\n后', 'utf-8')
    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': await revisionOf('正文/a.txt') }, {
      query: '旧上\\n旧下', regex: true, replacement: '新',
    }), write)
    expect(result.results[0].replacements).toBe(1)
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('前\n新\n后')
  })

  it('mask 参与替换作用域：被 exclude 的文件交集外拒绝', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await writeFile(join(cwd, '资料库', 'b.md'), '目标词', 'utf-8')
    const result = await replaceInFiles(cwd, replaceInput(
      ['正文/a.txt', '资料库/b.md'],
      { '正文/a.txt': await revisionOf('正文/a.txt'), '资料库/b.md': await revisionOf('资料库/b.md') },
      { mask: '!资料库/*' },
    ), write)
    const byPath = new Map(result.results.map(r => [r.path, r]))
    expect(byPath.get('正文/a.txt')?.status).toBe('replaced')
    expect(byPath.get('资料库/b.md')).toEqual({ path: '资料库/b.md', status: 'skipped', reason: '不在作用域' })
    expect(await readFile(join(cwd, '资料库', 'b.md'), 'utf-8')).toBe('目标词')
  })
})

describe('replaceInFiles 版本契约（内容级 revision）', () => {
  it('搜索结果逐文件发布 revision（mtimeMs/size/contentHash 三元组）', async () => {
    const content = '目标词 目标词'
    await writeFile(join(cwd, '正文', 'a.txt'), content, 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    const info = await stat(join(cwd, '正文', 'a.txt'))
    expect(result.files[0].revision).toEqual({
      mtimeMs: info.mtimeMs,
      size: info.size,
      contentHash: hashOf(content),
    })
  })

  it('revisions 缺项：整文件拒绝（提示重新搜索），不落盘', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const result = await replaceInFiles(cwd, { query: '目标词', replacement: '新词', paths: ['正文/a.txt'] }, write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '缺少文件版本，请重新搜索' })
    expect(writeCalls).toEqual([])
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词')
  })

  it('revisions 形态非法（mtime 非有限 / size 非整数 / hash 非 hex）一律按缺版本拒绝', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const valid = await revisionOf('正文/a.txt')
    const malformed: Array<Record<string, unknown>> = [
      { mtimeMs: Number.NaN, size: valid.size, contentHash: valid.contentHash },
      { mtimeMs: valid.mtimeMs, size: 1.5, contentHash: valid.contentHash },
      { mtimeMs: valid.mtimeMs, size: -1, contentHash: valid.contentHash },
      { mtimeMs: valid.mtimeMs, size: valid.size, contentHash: 'ZZZZ' },
      { mtimeMs: valid.mtimeMs, size: valid.size },
    ]
    for (const revision of malformed) {
      const result = await replaceInFiles(cwd, {
        query: '目标词', replacement: '新词', paths: ['正文/a.txt'],
        revisions: [{ path: '正文/a.txt', revision: revision as never }],
      }, write)
      expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '缺少文件版本，请重新搜索' })
    }
    expect(writeCalls).toEqual([])
  })

  it('磁盘在搜索后被改写（mtime/size 漂移）：整文件拒绝并回带观察到的版本', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const stale = await revisionOf('正文/a.txt')
    // 另一进程改写：命中数与长度都变了
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词目标词', 'utf-8')
    const observed = await revisionOf('正文/a.txt')

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': stale }), write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '文件已变化，请重新搜索', revision: observed })
    expect(writeCalls).toEqual([])
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe('目标词目标词')
  })

  it('内容漂移（mtime/size 相同、仅正文改写）由 contentHash 拦截', async () => {
    const original = '目标词AAA'
    await writeFile(join(cwd, '正文', 'a.txt'), original, 'utf-8')
    const stale = await revisionOf('正文/a.txt')
    // 篡改 contentHash 而保持 mtimeMs/size 不变：只有内容级复核能识破
    const tampered = { ...stale, contentHash: hashOf('目标词BBB') }
    expect(tampered.mtimeMs).toBe(stale.mtimeMs)
    expect(tampered.size).toBe(stale.size)

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': tampered }), write)
    expect(result.results[0]).toEqual({
      path: '正文/a.txt', status: 'skipped', reason: '文件已变化，请重新搜索', revision: stale,
    })
    expect(writeCalls).toEqual([])
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe(original)
  })

  it('写前复核窗口漂移（两次稳定读取之间被改写）：拒绝写入，磁盘保持调用前内容', async () => {
    const original = '目标词AAA'
    await writeFile(join(cwd, '正文', 'a.txt'), original, 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    // 读取序列（revisionOf 已消耗第 1 次）：第 2 次=命中计算快照，第 3 次=写前复核
    // 让写前复核读到被改写后的正文：命中计算与落盘基线都建立在旧内容上，必须被拦下
    ctl.readOverride = { suffix: 'a.txt', call: 3, content: '目标词BBB' }
    const drifted = { ...revision, contentHash: hashOf('目标词BBB') }

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)
    expect(result.results[0]).toEqual({
      path: '正文/a.txt', status: 'skipped', reason: '文件已变化，请重新搜索', revision: drifted,
    })
    // 写前复核拦下：注入缝零调用，磁盘正文仍是调用前内容
    expect(writeCalls).toEqual([])
    expect(await readFile(join(cwd, '正文', 'a.txt'), 'utf-8')).toBe(original)
  })

  it('写后复核发现文件已变：按 replaced 计数并回带观察到的版本（写已落盘是磁盘事实）', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    // 第 4 次读取（写后复核）返回与落盘预期不符的正文
    ctl.readOverride = { suffix: 'a.txt', call: 4, content: '目标词被抢占' }

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)
    // 观察到的版本 = 复核读到的元数据（磁盘已落 '新词'）+ 复核读到的正文 hash
    const observed = { ...(await revisionOf('正文/a.txt')), contentHash: hashOf('目标词被抢占') }
    // 写入成功 + CAS 通过在先，哈希不合只说明写入后又被改过：按 replaced 计数（磁盘事实），
    // 不返回 newContent（磁盘已是别人的内容，界面不得据此写回标签）
    expect(writeCalls).toEqual([{ path: '正文/a.txt', content: '新词', expected: '目标词' }])
    expect(result.results[0]).toEqual({
      path: '正文/a.txt', status: 'replaced', replacements: 1, revision: observed,
    })
    expect(result.results[0].newContent).toBeUndefined()
  })

  it('写后复核读取失败：按 replaced 计数（写已落盘并留版本），不携带 newContent/revision', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    // 自第 4 次读取（写后复核）起注入 EACCES：命中计算与写前复核均已完成
    ctl.readFailFrom = { suffix: 'a.txt', call: 4 }

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'replaced', replacements: 1 })
    // 落盘已发生但复核读不回：结果不携带 newContent，界面不得据此写回标签
    expect(result.results[0].newContent).toBeUndefined()
    expect(result.results[0].revision).toBeUndefined()
  })

  it('落盘缝失败后文件被改写：回带观察到的版本并按「文件已变化，请重新搜索」跳过', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    // 落盘缝先改写盘面再失败：失败归因必须以盘上现内容判定，不得把并发改写报成写入失败
    const racingWrite = async (filePath: string): Promise<void> => {
      await writeFile(join(cwd, filePath), '目标词被抢占', 'utf-8')
      throw new Error('模拟落盘缝失败')
    }

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), racingWrite)

    expect(result.results[0]).toEqual({
      path: '正文/a.txt',
      status: 'skipped',
      reason: '文件已变化，请重新搜索',
      revision: await revisionOf('正文/a.txt'),
    })
    expect(result.results[0].newContent).toBeUndefined()
  })

  it('落盘缝失败且文件已被删除：复核读取不可用，按写入失败归因', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    const removingWrite = async (filePath: string): Promise<void> => {
      await rm(join(cwd, filePath), { force: true })
      throw new Error('模拟落盘缝失败')
    }

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), removingWrite)

    // 复核读取同样不可用（文件已删）：不得凭空断言漂移，按写入失败原样归因
    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '写入失败：模拟落盘缝失败' })
    expect(result.results[0].revision).toBeUndefined()
  })

  it('写前复核读取失败：归入 skipped（写入前复核失败），注入缝零调用', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const revision = await revisionOf('正文/a.txt')
    // 读取序列（revisionOf 已消耗第 1 次）：第 2 次=命中计算快照，第 3 次=写前复核
    ctl.readFailFrom = { suffix: 'a.txt', call: 3 }

    const result = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)

    expect(result.results[0]).toEqual({ path: '正文/a.txt', status: 'skipped', reason: '写入前复核失败：readFile 失败' })
    // 复核不可信即不落盘：注入缝零调用（磁盘内容不再读取，避免与故障注入互相干扰）
    expect(writeCalls).toEqual([])
  })
})

describe('搜索/替换的只读锁定台账契约', () => {
  it('台账缺失时查询与替换都不创建 .inkmind/status.json', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    const result = await searchInFiles(cwd, { query: '目标词', mode: 'find' })
    const revision = result.files[0]!.revision
    expect(existsSync(join(cwd, '.inkmind'))).toBe(false)

    const replaced = await replaceInFiles(cwd, replaceInput(['正文/a.txt'], { '正文/a.txt': revision }), write)
    expect(replaced.results[0]?.status).toBe('replaced')
    expect(existsSync(join(cwd, '.inkmind'))).toBe(false)
  })

  it('台账损坏时搜索与替换 fail-closed，且不备份/重建/覆盖原台账', async () => {
    await writeFile(join(cwd, '正文', 'a.txt'), '目标词', 'utf-8')
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    const statusPath = join(cwd, '.inkmind', 'status.json')
    await writeFile(statusPath, '{broken', 'utf-8')

    await expect(searchInFiles(cwd, { query: '目标词', mode: 'find' })).rejects.toThrow('状态文件损坏')
    await expect(replaceInFiles(cwd, replaceInput([], {}), write)).rejects.toThrow('状态文件损坏')

    expect(await readFile(statusPath, 'utf-8')).toBe('{broken')
    expect(existsSync(`${statusPath}.bak`)).toBe(false)
    expect(writeCalls).toEqual([])
  })
})
