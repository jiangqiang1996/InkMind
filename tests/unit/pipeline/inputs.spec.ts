// 声明式输入装配：写作上下文四件、缺省即缺省、指纹输入与注入文本
//
// 判定口径：编译期只派生 writing-context（其余输入形态已随死代码清理移除），
// 文件不存在与围栏拒绝都跳过并留痕，模型永远拿不到半个世界。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  declaredInputText,
  fingerprintInputs,
  resolveDeclaredInputs,
} from '../../../src/main/pipeline/inputs.js'
import type { PipelineReadSpec, PipelineWorkItem } from '../../../src/shared/types/pipeline.js'

let cwd: string

const item = (label: string, path?: string): PipelineWorkItem => ({
  label,
  ...(path ? { path } : {}),
  placeholders: { 'item.file': path ?? label, 'item.name': label, 'item.index': '1', 'item.total': '1' },
})

const resolve = (specs: PipelineReadSpec[], context: Record<string, unknown> = {}) =>
  resolveDeclaredInputs(specs, { cwd, ...context })

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-inputs-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('剧本上下文材料包', () => {
  async function seed() {
    const d = (await import('../../../src/shared/app-config')).C().dirNames
    await mkdir(join(cwd, d.mainOutline), { recursive: true })
    await mkdir(join(cwd, d.design, d.screenplaySettingsDir), { recursive: true })
    await mkdir(join(cwd, d.design, d.characterDesign), { recursive: true })
    await mkdir(join(cwd, d.foreshadow), { recursive: true })
    await mkdir(join(cwd, d.screenplayOutline), { recursive: true })
    await mkdir(join(cwd, d.screenplayBody), { recursive: true })
    await writeFile(join(cwd, d.mainOutline, '00-总纲.md'), '总纲内容', 'utf-8')
    await writeFile(join(cwd, d.design, d.screenplaySettingsDir, d.screenplaySettingsFile), '剧本设定内容', 'utf-8')
    await writeFile(join(cwd, d.design, d.characterDesign, d.screenplayCharacterFile), '角色表内容', 'utf-8')
    await writeFile(join(cwd, d.foreshadow, d.screenplayContinuityFile), '连续性内容', 'utf-8')
    await writeFile(join(cwd, d.screenplayOutline, '0001-开端.md'), '本集大纲内容', 'utf-8')
    await writeFile(join(cwd, d.screenplayOutline, '0002-承接.md'), '下一集大纲内容', 'utf-8')
    await writeFile(join(cwd, d.screenplayBody, '0001-开端.script'), '〔集〕第1集 开端\n〔改编自〕正文/0001-开端.txt abc12345\n\n场1 内景 房间 夜\n△ 甲。\n', 'utf-8')
    await writeFile(join(cwd, d.screenplayBody, '0002-承接.script'), '〔集〕第2集 承接\n\n场1 内景 房间 夜\n△ 乙。\n', 'utf-8')
    await writeFile(join(cwd, d.screenplayBody, '0001-开端.txt'), '来源章节内容', 'utf-8')
  }

  it('正文锚点：设定/总纲/本集大纲/前后集/角色表/连续性/来源；重复键只留首条', async () => {
    await seed()
    const inputs = await resolve(
      [{ of: 'script-context' }, { of: 'writing-context' }],
      { item: item('0001-开端', '正文/0001-开端.script'), scriptAnchor: '正文/0001-开端.script' },
    )
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('剧本设定内容')
    expect(text).toContain('总纲内容')
    expect(text).toContain('本集大纲内容')
    expect(text).toContain('角色表内容')
    expect(text).toContain('连续性内容')
    expect(text).toContain('【本集剧本大纲｜集纲/0001-开端.md】')
    expect(text).toContain('【前后集剧本｜正文/0002-承接.script】')
    expect(text).toContain('来源章节内容')
    // 大量重复路径只保留一条（创作宪章两域共享）
    expect(inputs.filter(input => input.content.includes('创作宪章')).length).toBeLessThanOrEqual(1)
  })

  it('大纲锚点：取同集正文并注入来源章节', async () => {
    await seed()
    const inputs = await resolve(
      [{ of: 'script-context' }],
      { item: item('0001-开端', '集纲/0001-开端.md'), scriptAnchor: '集纲/0001-开端.md' },
    )
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('本集大纲内容')
    expect(text).toContain('来源章节内容')
  })
})

describe('写作上下文四件', () => {
  it('缺省即缺省：四件各自独立，无 anchor 时不给内容', async () => {
    expect(await resolve([{ of: 'writing-context' }])).toEqual([])
  })

  it('有正文锚点时装配四件：总纲 + 本章卷纲 + 本章章纲 + 前后两章正文', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '总纲', '00-总纲.md'), '总纲内容', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第一卷.md'), '卷纲内容', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0002-承接.md'), '章纲内容', 'utf-8')
    await writeFile(join(cwd, '正文', '第一卷', '0001-开端.txt'), '前章正文', 'utf-8')
    await writeFile(join(cwd, '正文', '第一卷', '0003-转折.txt'), '后章正文', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }], { item: item('第一卷/0002-承接', '正文/第一卷/0002-承接.txt') })
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('总纲内容')
    expect(text).toContain('卷纲内容')
    expect(text).toContain('章纲内容')
    // 前后两章取章号严格大 / 严格小于本章的最近已写章（本章自己不在其中）
    expect(text).toContain('前章正文')
    expect(text).toContain('后章正文')
    // 类别标签让模型看清每一件是什么
    expect(text).toContain('【总纲｜')
    expect(text).toContain('【本章卷纲｜')
    expect(text).toContain('【本章章纲｜')
    expect(text).toContain('【前后两章正文｜')
  })

  it('.mind 章纲与 .tl 卷纲同样进入写作上下文（格式不因扩展名漏件）', async () => {
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '卷纲', '第一卷.tl'), '卷纲时间轴内容', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0001-开端.mind'), '章纲导图内容', 'utf-8')
    await writeFile(join(cwd, '正文', '第一卷', '0001-开端.txt'), '本章正文', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }], { item: item('第一卷/0001-开端', '正文/第一卷/0001-开端.txt') })
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('卷纲时间轴内容')
    expect(text).toContain('章纲导图内容')
  })

  it('本章正文不在四件之内（不把自己当邻章重复注入）', async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一卷', '0001-开端.txt'), '本章自己的正文', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }], { item: item('第一卷/0001-开端', '正文/第一卷/0001-开端.txt') })
    expect(inputs.map(input => input.content).join('\n')).not.toContain('本章自己的正文')
  })

  it('缺件即缺省：只有邻章在盘时只注入邻章，其余三件各自跳过', async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一卷', '0002-承接.txt'), '邻章正文', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }], { item: item('第一卷/0001-开端', '正文/第一卷/0001-开端.txt') })
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('邻章正文')
    expect(inputs).toHaveLength(1)
  })

  it('缺总纲不阻断其余件（各自独立缺省）', async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一卷', '0001-开端.txt'), '前章正文', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0002-承接.md'), '只有章纲', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }], { item: item('第一卷/0002-承接', '正文/第一卷/0002-承接.txt') })
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('只有章纲')
    expect(text).toContain('前章正文')
  })

  it('无锚点时只尝试创作宪章，其余三件缺省', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '设计', '00-创作宪章.md'), '宪章内容', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }])
    expect(inputs).toHaveLength(1)
    expect(inputs[0].content).toContain('宪章内容')
  })

  it('无卷形态（章节直放 正文/ 下）：卷纲不适用，同名卷纲条目不得被当成本章卷纲', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '00-总纲.md'), '总纲内容', 'utf-8')
    await writeFile(join(cwd, '卷纲', '0001-开端.md'), '不该被注入', 'utf-8')
    const inputs = await resolve([{ of: 'writing-context' }], { item: item('0001-开端', '正文/0001-开端.txt') })
    const text = inputs.map(input => input.content).join('\n')
    expect(text).toContain('总纲内容')
    expect(text).not.toContain('不该被注入')
  })
})

describe('指纹输入与注入文本', () => {
  it('指纹按内容 hash，内容变则指纹变', () => {
    const one = fingerprintInputs([{ key: 'a.md', content: '甲' }])
    const same = fingerprintInputs([{ key: 'a.md', content: '甲' }])
    const other = fingerprintInputs([{ key: 'a.md', content: '乙' }])
    expect(one).toEqual(same)
    expect(one[0].path).toBe('a.md')
    expect(one[0].hash).not.toBe(other[0].hash)
  })

  it('空声明的指纹为空数组（单元无输入不产生指纹项）', () => {
    expect(fingerprintInputs([])).toEqual([])
  })

  it('注入文本带块标题；空声明返回空串', () => {
    const text = declaredInputText([
      { key: 'a.md', content: '甲内容' },
      { key: 'b.md', content: '乙内容' },
    ])
    expect(text.startsWith('【本单元声明输入】')).toBe(true)
    expect(text).toContain('甲内容')
    expect(text).toContain('乙内容')
    expect(declaredInputText([])).toBe('')
  })
})
