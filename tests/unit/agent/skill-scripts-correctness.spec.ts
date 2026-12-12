/**
 * 出厂技能脚本真实子进程回归测试。
 * 覆盖收集边界、章节拆分、输入重叠、台账 Markdown 文法（节/标题唯一/字段/连续章节）、
 * 格式候选项与正文目录范围，以及脚本侧自查的路径围栏（cwd 允许根 + 链接/junction 逃逸）、
 * 单文件字节上限与 stdout 输出预算。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const scripts = {
  // 参考作品分析合并了原拆书与仿写两个技能，两个统计脚本同属该包
  narrative: 'defaults/skills/reference-analysis/scripts/narrative-stats.mjs',
  style: 'defaults/skills/reference-analysis/scripts/style-fingerprint.mjs',
  plot: 'defaults/skills/plot-threads/scripts/ledger-check.mjs',
  audit: 'defaults/skills/consistency-guard/scripts/ledger-check.mjs',
  names: 'defaults/skills/build-character/scripts/name-check.mjs',
} as const

type ScriptName = keyof typeof scripts
interface ScriptResult {
  code: number | null
  stdout: string
  stderr: string
  json: Record<string, unknown>
}

const roots: string[] = []

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-skill-correctness-'))
  roots.push(root)
  return root
}

function runScript(name: ScriptName, args: string[], cwd: string, env?: Record<string, string>): Promise<ScriptResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, scripts[name]), ...args], {
      cwd,
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => {
      try {
        resolveResult({ code, stdout, stderr, json: JSON.parse(stdout) as Record<string, unknown> })
      } catch (error) {
        reject(new Error(`脚本 ${name} stdout 不是可解析 JSON：${error instanceof Error ? error.message : String(error)}\n${stdout}\n${stderr}`))
      }
    })
  })
}

/** 造一个「cwd 允许根之外」的对照目录：围栏用例的被拒目标都取自这里 */
async function outsideRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-skill-outside-'))
  roots.push(root)
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'secret.txt'), '外部秘密内容。\n', 'utf8')
  return root
}

afterAll(async () => {
  for (const root of roots) await rmWithRetry(root)
})

describe('出厂技能脚本真实执行', () => {
  it('narrative：单文件按明确第N章标题拆章，超大文件进入 skipped', async () => {
    const root = await fixtureRoot()
    const chapterFile = join(root, '正文', '卷一', '组合.txt')
    await mkdir(dirname(chapterFile), { recursive: true })
    await writeFile(chapterFile, '第一章 起点\n　　甲。\n第二章 继续\n　　乙。\n', 'utf8')
    const oversized = join(root, '正文', '超大.txt')
    const handle = await open(oversized, 'w')
    await handle.truncate(20 * 1024 * 1024 + 1)
    await handle.close()

    const result = await runScript('narrative', [chapterFile, oversized], root)
    const chapters = result.json.perChapter as Array<Record<string, unknown>>
    expect(chapters).toHaveLength(2)
    expect(chapters.map(chapter => chapter.chapter)).toEqual([1, 2])
    expect(result.json.aggregate).toMatchObject({ chapterCount: 2 })
    expect(result.json.skipped).toEqual(expect.arrayContaining(['正文/超大.txt']))
    expect(result.json.truncated).toBe(false)
  })

  it('style：文件与父目录重叠只统计一次，缺失样本不进 aggregate', async () => {
    const root = await fixtureRoot()
    await writeFile(join(root, 'sample.txt'), '短句。', 'utf8')
    const result = await runScript('style', ['sample.txt', '.', 'missing.txt'], root)
    const targets = result.json.targets as Array<Record<string, unknown>>
    const validTargets = targets.filter(target => target.metrics)
    expect(validTargets).toHaveLength(1)
    expect(result.json.aggregate).toMatchObject({ visibleChars: 3 })
    expect(result.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'missing.txt' })]))
    expect(result.json.truncated).toBe(false)
  })

  it('style：超过文件预算显式回显 truncated 与 omitted', async () => {
    const root = await fixtureRoot()
    const files = Array.from({ length: 2001 }, (_, index) => join(root, `样本-${String(index).padStart(4, '0')}.txt`))
    for (let start = 0; start < files.length; start += 100) {
      await Promise.all(files.slice(start, start + 100).map(file => writeFile(file, '字', 'utf8')))
    }
    const result = await runScript('style', ['.'], root)
    expect(result.json.truncated).toBe(true)
    expect(result.json.omittedFileCount).toBe(1)
    expect(result.json.omitted).toHaveLength(1)
  }, 120_000)

  it('plot：递归正文卷、标题唯一与真实连续章节 hook-repeat', async () => {
    const root = await fixtureRoot()
    await mkdir(join(root, '正文', '卷二'), { recursive: true })
    await writeFile(join(root, '正文', '卷二', '第1章.txt'), '一', 'utf8')
    await writeFile(join(root, '正文', '卷二', '第10章.txt'), '十', 'utf8')
    const ledger = [
      '# 伏笔台账',
      '',
      '## 伏笔',
      '',
      '### 短线伏笔示例',
      '',
      '- 类型：短线',
      '- 埋设章：1',
      '- 状态：已回收',
      '- 实际回收章：2',
      '',
      '## 钩子',
      '',
      '### 钩一',
      '',
      '- 章号：1',
      '- 类型：悬念',
      '- 内容：一',
      '- 状态：已兑现',
      '- 兑现章：2',
      '',
      '### 钩二',
      '',
      '- 章号：3',
      '- 类型：悬念',
      '- 内容：三',
      '- 状态：已兑现',
      '- 兑现章：4',
      '',
      '### 钩三',
      '',
      '- 章号：5',
      '- 类型：悬念',
      '- 内容：五',
      '- 状态：已兑现',
      '- 兑现章：6',
      '',
      '### 钩四',
      '',
      '- 章号：6',
      '- 类型：危机',
      '- 内容：六',
      '- 状态：已兑现',
      '- 兑现章：7',
      '',
      '### 钩五',
      '',
      '- 章号：7',
      '- 类型：危机',
      '- 内容：七',
      '- 状态：已兑现',
      '- 兑现章：8',
      '',
      '### 钩六',
      '',
      '- 章号：8',
      '- 类型：危机',
      '- 内容：八',
      '- 状态：已兑现',
      '- 兑现章：9',
      '',
    ].join('\n')
    await mkdir(join(root, '伏笔'), { recursive: true })
    await writeFile(join(root, '伏笔', '伏笔台账.md'), ledger, 'utf8')
    const result = await runScript('plot', [], root)
    expect(result.json.latestChapter).toBe(10)
    const issues = result.json.issues as Array<Record<string, unknown>>
    // 缺节（## 伏笔 存在但无缺；本夹具两节齐备 → 无 schema error）
    expect(issues.filter(issue => issue.level === 'error')).toHaveLength(0)
    const repeats = issues.filter(issue => issue.kind === 'hook-repeat')
    expect(repeats).toHaveLength(1)
    expect(repeats[0].chapters).toEqual([6, 7, 8])
  })

  it('plot：缺节/取值域外/重名标题/逾期均按 schema 与 warn 报出（不崩）', async () => {
    const root = await fixtureRoot()
    await mkdir(join(root, '正文'), { recursive: true })
    await writeFile(join(root, '正文', '第12章.txt'), '十二', 'utf8')
    const ledger = [
      '# 伏笔台账',
      '',
      '## 伏笔',
      '',
      '### 重复标题',
      '',
      '- 类型：长线',
      '- 埋设章：3',
      '- 状态：未回收',
      '- 计划回收章：6',
      '',
      '### 重复标题',
      '',
      '- 类型：短线',
      '- 埋设章：4',
      '- 状态：废弃',
      '',
      '## 钩子',
      '',
      '### 坏类型钩子',
      '',
      '- 章号：2',
      '- 类型：惊悚',
      '- 内容：二',
      '- 状态：待兑现',
      '',
    ].join('\n')
    await mkdir(join(root, '伏笔'), { recursive: true })
    await writeFile(join(root, '伏笔', '伏笔台账.md'), ledger, 'utf8')
    const result = await runScript('plot', [], root)
    const issues = result.json.issues as Array<Record<string, unknown>>
    const messages = issues.map(issue => String(issue.message))
    // 重名标题
    expect(messages.some(message => message.includes('重复标题') && message.includes('主键'))).toBe(true)
    // 取值域外
    expect(messages.some(message => message.includes('惊悚'))).toBe(true)
    // 废弃缺原因（status-gap）
    expect(issues.some(issue => issue.kind === 'status-gap' && String(issue.message).includes('废弃'))).toBe(true)
    // 计划回收章 6 ≤ 最新章 12 仍未回收（overdue-foreshadow）
    const overdue = issues.filter(issue => issue.kind === 'overdue-foreshadow')
    expect(overdue).toHaveLength(1)
    expect(overdue[0].title).toBe('重复标题')
    expect(result.code).toBe(1)
  })

  it('plot：缺钩子节 = schema error、两空节的新书台账 = 干净退出', async () => {
    const root = await fixtureRoot()
    await mkdir(join(root, '正文'), { recursive: true })
    await writeFile(join(root, '正文', '第1章.txt'), '一', 'utf8')
    await mkdir(join(root, '伏笔'), { recursive: true })
    await writeFile(join(root, '伏笔', '伏笔台账.md'), '# 伏笔台账\n\n## 伏笔\n\n### 一桩伏笔\n\n- 类型：短线\n- 埋设章：1\n- 状态：未回收\n', 'utf8')
    const missingHook = await runScript('plot', [], root)
    const missingIssues = missingHook.json.issues as Array<Record<string, unknown>>
    expect(missingIssues.some(issue => issue.level === 'error' && String(issue.message).includes('## 钩子'))).toBe(true)
    expect(missingHook.code).toBe(1)

    await writeFile(join(root, '伏笔', '伏笔台账.md'), '# 伏笔台账\n\n## 伏笔\n\n## 钩子\n', 'utf8')
    const empty = await runScript('plot', [], root)
    expect(empty.json.issues).toEqual([])
    expect(empty.code).toBe(0)
    expect((empty.json.stats as Record<string, { total: number }>).foreshadowing.total).toBe(0)
  })

  it('plot：相对窗口「计划回收章」是合法值，不再被误报为 schema 错误', async () => {
    const root = await fixtureRoot()
    await mkdir(join(root, '正文'), { recursive: true })
    await writeFile(join(root, '正文', '0001-开端.txt'), '正文', 'utf8')
    await mkdir(join(root, '伏笔'), { recursive: true })
    await writeFile(join(root, '伏笔', '伏笔台账.md'), [
      '# 伏笔台账', '', '## 伏笔', '',
      '### 长线线索', '', '- 类型：长线', '- 埋设章：1', '- 状态：未回收', '- 计划回收章：第三卷内', '',
      '## 钩子', '',
    ].join('\n'), 'utf8')
    const result = await runScript('plot', [], root)
    const issues = result.json.issues as Array<Record<string, unknown>>
    expect(issues.filter(issue => issue.kind === 'schema')).toEqual([])
    expect(result.code).toBe(0)
  })

  it('plot：钩子缺「内容」按结构错误报出；台账路径可推导同书正文目录（全局助手 cwd=工作空间根）', async () => {
    const root = await fixtureRoot()
    const novelDir = join(root, 'nv-0123456789abcdef')
    await mkdir(join(novelDir, '正文'), { recursive: true })
    await writeFile(join(novelDir, '正文', '0008-承上.txt'), '正文', 'utf8')
    await mkdir(join(novelDir, '伏笔'), { recursive: true })
    const ledgerPath = join(novelDir, '伏笔', '伏笔台账.md')
    await writeFile(ledgerPath, [
      '# 伏笔台账', '', '## 伏笔', '',
      '## 钩子', '',
      '### 巷口亮兵器', '', '- 章号：2', '- 类型：危机', '- 状态：待兑现', '',
    ].join('\n'), 'utf8')
    const result = await runScript('plot', [ledgerPath], root)
    const issues = result.json.issues as Array<Record<string, unknown>>
    expect(issues.some(issue => String(issue.message).includes('缺少字段 内容'))).toBe(true)
    // 最新章取台账同书 正文/，而不是工作空间根的 正文/（根下没有正文目录）
    expect(result.json.latestChapter).toBe(8)
    expect(result.code).toBe(1)
  })

  it('plot 与 audit 两个副本行为一致（同名多包刻意复制）', async () => {
    const root = await fixtureRoot()
    await mkdir(join(root, '伏笔'), { recursive: true })
    await writeFile(join(root, '伏笔', '伏笔台账.md'), '# 伏笔台账\n\n## 伏笔\n\n## 钩子\n', 'utf8')
    const fromPlot = await runScript('plot', [], root)
    const fromAudit = await runScript('audit', [], root)
    expect(fromAudit.json).toEqual(fromPlot.json)
  })
})


describe('角色卡人名禁用表自查（只扫角色卡名字，不碰正文）', () => {
  /** 铺一份角色卡：frontMatter 为 null 时写无元数据块的纯正文文档 */
  async function writeCard(dir: string, fileName: string, frontMatter: string[] | null, body = '# 角色\n'): Promise<string> {
    await mkdir(dir, { recursive: true })
    const file = join(dir, fileName)
    const text = frontMatter === null ? body : `---\n${frontMatter.join('\n')}\n---\n\n${body}`
    await writeFile(file, text, 'utf8')
    return file
  }

  const charDirOf = (root: string): string => join(root, '设计', '角色设计')

  it('命中三种面：文件名禁用字、name 禁用字、aliases 禁用全名；干净卡进 clean 不报', async () => {
    const root = await fixtureRoot()
    const dir = charDirOf(root)
    await writeCard(dir, '沈砚舟.md', ['id: shen', 'name: 沈砚舟'])
    await writeCard(dir, '陆听.md', ['id: lu', 'name: 陆听', 'aliases: [林知夏, 阿听]'])
    await writeCard(dir, '周牧.md', ['id: zhou', 'name: 周牧'])

    const result = await runScript('names', [], root)
    const violations = result.json.violations as Array<Record<string, unknown>>
    expect(result.json.scanned).toBe(3)
    expect(result.json.clean).toBe(1)
    const fields = violations.map(item => `${item.file}|${item.field}|${item.name}`)
    // 文件名与 name 是同一角色名的两处，逐处各报一条
    expect(fields).toEqual(expect.arrayContaining([
      '设计/角色设计/沈砚舟.md|文件名|沈砚舟',
      '设计/角色设计/沈砚舟.md|name|沈砚舟',
      '设计/角色设计/陆听.md|aliases[0]|林知夏',
    ]))
    // 干净卡与未命中的别名都不进清单
    expect(fields.some(item => item.includes('周牧'))).toBe(false)
    expect(fields.some(item => item.includes('阿听'))).toBe(false)
    expect(String(violations[0].reasons)).toContain('禁用字')
  })

  it('禁用全名整名命中：不含禁用字的名单名（温阮 / 白浅）同样报出', async () => {
    const root = await fixtureRoot()
    const dir = charDirOf(root)
    await writeCard(dir, '温阮.md', ['id: wen', 'name: 温阮'])
    await writeCard(dir, '白浅.md', ['id: bai', 'name: 白浅'])
    const result = await runScript('names', [], root)
    const violations = result.json.violations as Array<Record<string, unknown>>
    // 每张卡的文件名与 name 是同一角色名的两处，逐处各报一条
    expect(violations.map(item => `${item.file}|${item.field}`)).toEqual([
      '设计/角色设计/温阮.md|文件名',
      '设计/角色设计/温阮.md|name',
      '设计/角色设计/白浅.md|文件名',
      '设计/角色设计/白浅.md|name',
    ])
    for (const item of violations) expect(String(item.reasons)).toContain('命中禁用全名')
    // 这两个名字不含任何禁用字：不能只靠禁用字判定
    for (const item of violations) expect(String(item.reasons)).not.toContain('禁用字')
  })

  it('只按字面匹配：同音换字（苏婉）与姓氏单字（苏）都不算命中', async () => {
    const root = await fixtureRoot()
    const dir = charDirOf(root)
    await writeCard(dir, '苏婉.md', ['id: su', 'name: 苏婉'])
    await writeCard(dir, '苏婉的师父.md', ['id: master', 'name: 沈括'])
    const result = await runScript('names', [], root)
    // 「沈括」不含禁用字（沈/括都不在表内）；苏婉整名不在禁用全名里
    expect(result.json.violations).toEqual([])
    expect(result.json.clean).toBe(2)
  })

  it('只看角色设计目录：正文与其他目录的同名内容不参与判定', async () => {
    const root = await fixtureRoot()
    await mkdir(join(root, '正文'), { recursive: true })
    await writeFile(join(root, '正文', '0001-开端.txt'), '林知夏走进屋里。\n', 'utf8')
    await mkdir(join(root, '总纲'), { recursive: true })
    await writeFile(join(root, '总纲', '00-总纲.md'), '# 苏晚与陆知珩\n', 'utf8')
    await writeCard(charDirOf(root), '周牧.md', ['id: zhou', 'name: 周牧'])
    const result = await runScript('names', [], root)
    expect(result.json.scanned).toBe(1)
    expect(result.json.violations).toEqual([])
  })

  it('递归子目录、跳过隐藏目录；无元数据块的角色卡按文件名判定', async () => {
    const root = await fixtureRoot()
    const dir = charDirOf(root)
    await writeCard(join(dir, '配角'), '谢景行.md', null)
    await writeCard(join(dir, '.draft'), '云昭.md', ['id: yun', 'name: 云昭'])
    const result = await runScript('names', [], root)
    const violations = result.json.violations as Array<Record<string, unknown>>
    expect(violations.map(item => item.file)).toContain('设计/角色设计/配角/谢景行.md')
    expect(violations.some(item => String(item.file).includes('.draft'))).toBe(false)
    expect(result.json.scanned).toBe(1)
  })

  it('角色设计目录不存在按新书正常态退出（exit 0 + note）', async () => {
    const root = await fixtureRoot()
    const result = await runScript('names', [], root)
    expect(result.code).toBe(0)
    expect(String(result.json.note)).toContain('目录不存在')
    expect(result.json.scanned).toBe(0)
  })

  it('路径围栏：越界目录与含 .. 的入参被拒（exit 2，不扫外部文件）', async () => {
    const root = await fixtureRoot()
    const outside = await outsideRoot()
    const escaped = await runScript('names', [outside], root)
    expect(escaped.code).toBe(2)
    expect(String(escaped.json.note)).toContain('路径非法')
    expect(escaped.stdout).not.toContain('外部秘密内容')
    const traversal = await runScript('names', ['../外部'], root)
    expect(traversal.code).toBe(2)
  })

  it('脚本导出的常量与技能正文、工作空间指令三处逐项相等', async () => {
    const { BANNED_CHARS, BANNED_NAMES, judgeName } = await import(
      '../../../defaults/skills/build-character/scripts/name-check.mjs'
    ) as {
      BANNED_CHARS: string[]
      BANNED_NAMES: string[]
      judgeName: (name: string) => { bannedChars: string[]; bannedName: boolean }
    }
    expect(BANNED_CHARS).toHaveLength(24)
    expect(BANNED_NAMES).toHaveLength(61)
    expect(new Set(BANNED_CHARS).size).toBe(24)
    expect(new Set(BANNED_NAMES).size).toBe(61)
    // 判据导出可直接复用：整名命中禁用字时 bannedChars 列出命中的字
    expect(judgeName('林知夏')).toEqual({ bannedChars: ['知'], bannedName: true })
    expect(judgeName('苏婉')).toEqual({ bannedChars: [], bannedName: false })
  })
})

describe('出厂技能脚本路径围栏与预算自查', () => {  it('三个带输出预算的脚本：预算触顶后 stdout 恒在宿主 maxOutputBytes 内且可解析', async () => {
    const root = await fixtureRoot()
    const body = join(root, '正文')
    await mkdir(body, { recursive: true })
    // 逐文件产出的明细远超预算：逼出「记账按紧凑 JSON、输出按缩进 JSON」这类放大，
    // 宿主按 maxOutputBytes 硬截断后 stdout 会变成半截 JSON（runScript 已按可解析性拒绝）
    const noisy = "他用 Node.js 写代码，don't 烦,还访问 https://example.com/a/very-long-path?x=1。"
    const chapter = (index: number) => `第${index}章 密集\n${Array.from({ length: 60 }, () => noisy).join('\n')}\n`
    for (let i = 1; i <= 700; i++) {
      await writeFile(join(body, `第${i}章.txt`), chapter(i), 'utf8')
    }

    const cap = C().skillScript.maxOutputBytes
    const cases: ScriptName[] = ['narrative', 'style']
    for (const name of cases) {
      const result = await runScript(name, ['.'], root)
      const bytes = Buffer.byteLength(result.stdout, 'utf8')
      // 收敛不变量：stdout 不得超过宿主上限（否则宿主截断 → 模型只看到语法错误）
      expect(bytes, `${name} stdout ${bytes}B 越出宿主上限 ${cap}B`).toBeLessThanOrEqual(cap)
      expect(result.json.truncated, `${name} 预算触顶须自述 truncated`).toBe(true)
      expect(String(result.json.note)).toContain('输出预算')
    }
  }, 120_000)

  it('narrative：越界路径进 errors 且不产出章节条目（围栏与统计口径分离）', async () => {
    const root = await fixtureRoot()
    const outside = await outsideRoot()
    const chapter = join(root, '正文', '第一章.txt')
    await mkdir(dirname(chapter), { recursive: true })
    await writeFile(chapter, '第一章 起点\n　　甲。\n', 'utf8')

    const result = await runScript('narrative', [join(outside, 'secret.txt'), chapter], root)
    const perChapter = result.json.perChapter as Array<Record<string, unknown>>
    expect(perChapter).toHaveLength(1)
    expect(perChapter[0].file).toBe('正文/第一章.txt')
    const errors = result.json.errors as Array<Record<string, unknown>>
    expect(errors).toEqual([expect.objectContaining({ error: expect.stringContaining('越出允许根') })])
    expect(JSON.stringify(errors)).not.toContain('外部秘密内容')
    // 围栏拒绝不计入文件预算省略：truncated 只表达预算触顶
    expect(result.json.truncated).toBe(false)
  }, 60_000)

  it('style：越界路径进 errors 且不进 targets（围栏同样覆盖统计脚本）', async () => {
    const root = await fixtureRoot()
    const outside = await outsideRoot()
    await writeFile(join(root, 'sample.txt'), '短句。', 'utf8')

    const result = await runScript('style', [join(outside, 'secret.txt'), 'sample.txt'], root)
    const targets = result.json.targets as Array<Record<string, unknown>>
    expect(targets.filter(target => target.metrics)).toHaveLength(1)
    const errors = result.json.errors as Array<Record<string, unknown>>
    expect(errors).toEqual([expect.objectContaining({ error: expect.stringContaining('越出允许根') })])
    expect(JSON.stringify(errors)).not.toContain('外部秘密内容')
    expect(result.json.truncated).toBe(false)
  }, 60_000)

  it('audit：一致性检查包内的台账对账脚本与 plot-threads 包逐字节一致（复制副本零漂移）', async () => {
    // 跨技能脚本调用被禁后，对账脚本复制进调用方包：两份必须同源，副本漂移即失去一致性
    const plot = readFileSync(join(repoRoot, scripts.plot), 'utf8')
    const audit = readFileSync(join(repoRoot, scripts.audit), 'utf8')
    // 仅允许包归属注释行不同，其余内容逐字节一致
    const normalize = (text: string): string => text.replace(/^ \* ledger-check\.mjs — .*$/m, '').replace(/\r\n/g, '\n')
    expect(normalize(audit)).toBe(normalize(plot))
  })
})
