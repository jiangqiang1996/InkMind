// 出厂模板读取（templates.ts）：逐条过校验，坏条目使整份清单失败
//
// getBundledTemplates 要求「整体可用」：任一非法条目都拒绝返回，绝不把合法子集当作出厂全集。
// 捆绑文件本身合法，坏条目只在测试里构造——它模拟的是捆绑内容未来损坏时的降级行为。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getBundledTemplates } from '../../../src/main/pipeline/templates.js'
import { validatePipelineTemplate } from '../../../src/main/pipeline/template-store.js'
import { compilePlan } from '../../../src/main/pipeline/compile.js'
import { C } from '../../../src/shared/app-config.js'
import type { PipelineBlock, PipelineTemplate } from '../../../src/shared/types/pipeline.js'

/** 出厂读取结果由用例逐次给定（默认空集，避免任何用例依赖捆绑内容） */
const bundled = vi.hoisted(() => ({ value: [] as unknown[] }))

vi.mock('../../../src/main/fs/builtin-defaults.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/builtin-defaults.js')>()
  return { ...actual, readBundledPipelineTemplates: async () => bundled.value as never }
})

const block = (id: string): PipelineBlock => ({
  kind: 'task', id, goal: '做点事', agentId: 'writer',
} as PipelineBlock)

const template = (id: string, name = id, blocks: unknown = [block('a')]): unknown => ({ id, name, description: '', blocks })

const FACTORY_TEMPLATE_IDS = [
  'template-long-form',
  'template-mid-length',
  'template-ultra-short',
  'template-golden-three',
  'template-continue-missing',
  'template-chapter-outline',
  'template-body-writing',
  'template-body-rework',
  'template-deai-polish',
  'template-design-backfill',
  'template-consistency-audit',
  'template-foreshadow-audit',
  'template-cover-publish',
  'template-full-delivery',
  'template-golden-three-full',
  'template-body-full',
  'template-review-repair',
  'template-genre-hotlist-teardown',
  'template-genre-research-input',
  'template-genre-benchmark',
  'template-blank-skeleton',
  'template-auto-authoring',
  'template-short-drama-adapt',
  'template-short-drama-original',
  'template-script-novelize',
  'template-script-outline',
  'template-script-writing',
  'template-script-polish',
  'template-script-review',
  'template-script-assets',
  'template-script-continuity',
]

/** 出厂模板总数（列表与编译用例共用一份，新增模板只改这里） */
const FACTORY_TEMPLATE_COUNT = FACTORY_TEMPLATE_IDS.length

beforeEach(() => {
  bundled.value = []
})

afterEach(() => {
  bundled.value = []
})

describe('getBundledTemplates 逐条过校验', () => {
  it('合法条目原样返回（含空白骨架模板的零区块）', async () => {
    bundled.value = [template('long', '长篇'), template('blank', '空白骨架', [])]
    const list = await getBundledTemplates()
    expect(list.map(item => item.id)).toEqual(['long', 'blank'])
    expect(list[1].blocks).toEqual([])
  })

  it('坏条目使整份出厂清单失败，绝不把合法子集当作出厂全集', async () => {
    bundled.value = [template('long', '长篇'), template('坏 id', '非法 ID'), template('short', '中短')]
    await expect(getBundledTemplates()).rejects.toThrow('第 2 项无效')
  })

  it('条目缺字段同样拒绝（不静默放行半成品模板）', async () => {
    bundled.value = [template('long', '长篇'), { id: 'no-name', blocks: [] }]
    await expect(getBundledTemplates()).rejects.toThrow('第 2 项无效')
  })

  it('出厂为空时返回空数组（不抛错）', async () => {
    bundled.value = []
    await expect(getBundledTemplates()).resolves.toEqual([])
  })
})

// 出厂真身（defaults/pipeline-templates.json）逐套过新 schema：模板是产品默认交付面，
// 只靠 mock 的读取器用例会漏掉「模板文件本身过期」——它只会在用户建书时才暴露。
describe('出厂模板全量校验（defaults 真身）', () => {
  it('全部模板过新 schema、无旧配置字段、代理与范围字段可解析', async () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const raw = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8'),
    ) as { templates: unknown[] }
    expect(raw.templates).toHaveLength(FACTORY_TEMPLATE_COUNT)

    const agentIds = new Set(Object.keys(C().agents.labels))
    const legacyKeys = ['label', 'instruction', 'reads', 'checks', 'keeps', 'onFailure', 'gate', 'budgets', 'auditOnly', 'onItemFailure']
    const seenIds = new Set<string>()
    const legacyHits: string[] = []
    let readonlyTasks = 0
    let blankTemplates = 0

    const walk = (templateId: string, blocks: PipelineBlock[]): void => {
      for (const block of blocks) {
        for (const key of Object.keys(block)) {
          if (legacyKeys.includes(key)) legacyHits.push(`${templateId}:${block.id}:${key}`)
        }
        if (block.kind === 'task') {
          expect(block.goal.trim().length, `${templateId}:${block.id} 目标为空`).toBeGreaterThan(0)
          expect(agentIds.has(block.agentId), `${templateId}:${block.id} 代理未注册：${block.agentId}`).toBe(true)
          if (block.mode !== undefined) expect(['write', 'readonly']).toContain(block.mode)
          if (block.mode === 'readonly') readonlyTasks += 1
        } else if (block.kind === 'loop') {
          expect(block.children.length, `${templateId}:${block.id} 循环没有子区块`).toBeGreaterThan(0)
          if (block.concurrency !== undefined) expect(Number.isInteger(block.concurrency) && block.concurrency >= 1).toBe(true)
          for (const key of Object.keys(block.select ?? {})) expect(['only', 'limit']).toContain(key)
          walk(templateId, block.children)
        } else if (block.kind === 'group') {
          expect(['sequence', 'parallel']).toContain(block.mode)
          expect(block.children.length, `${templateId}:${block.id} 分组没有子区块`).toBeGreaterThan(0)
          walk(templateId, block.children)
        }
      }
    }

    for (const entry of raw.templates) {
      const template = validatePipelineTemplate(entry)
      expect(seenIds.has(template.id), `模板 id 重复：${template.id}`).toBe(false)
      seenIds.add(template.id)
      if (template.blocks.length === 0) blankTemplates += 1
      walk(template.id, template.blocks)
    }
    expect([...seenIds].sort()).toEqual([...FACTORY_TEMPLATE_IDS].sort())
    expect(legacyHits, `模板残留旧字段：${legacyHits.join(', ')}`).toEqual([])
    // 巡查类只读模板与空白骨架各至少一套（产品形态完整性）
    expect(readonlyTasks).toBeGreaterThan(0)
    expect(blankTemplates).toBe(1)
  })
})

// 出厂模板全量编译兜底：schema 校验只证明「形状合法」，编译器才证明「语义可执行」。
// 模板是用户建书/干跑的直接交付面，非法占位符、未注册代理、并行写同产物等结构错误
// 必须在出厂前被编译器当场拦下，不能等用户第一次使用才暴露。
describe('出厂模板全量编译（defaults 真身逐套过 compilePlan）', () => {
  let cwd = ''
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'inkmind-template-compile-')) })
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

  const readFactory = async (): Promise<PipelineTemplate[]> => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const raw = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8'),
    ) as { templates: unknown[] }
    return raw.templates.map(entry => validatePipelineTemplate(entry))
  }

  it('全部非空模板编译通过；空白骨架由 createPipelineFromTemplate 短路不进编译', async () => {
    const templates = await readFactory()
    expect(templates.length).toBe(FACTORY_TEMPLATE_COUNT)
    let compiledCount = 0
    let blankCount = 0
    for (const template of templates) {
      if (template.blocks.length === 0) { blankCount += 1; continue }
      // 结构错误（未注册代理 / 非法占位符 / 并行写同产物 / 规模越界）在编译期抛错：
      // 空工作空间下数据缺失只产生警告（零单元循环是合法形态），不产生错误
      await expect(compilePlan({
        id: template.id,
        novelId: 'n1',
        name: template.name,
        blocks: template.blocks,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }, cwd, undefined), `${template.id} 编译失败`).resolves.toBeTruthy()
      compiledCount += 1
    }
    expect(blankCount).toBe(1)
    expect(compiledCount).toBe(FACTORY_TEMPLATE_COUNT - 1)
  })

  it('剧本小说化单元同时注入剧本上下文与小说上下文（来源集 + 目标章纲/前后章）', async () => {
    const templates = await readFactory()
    const template = templates.find(item => item.id === 'template-script-novelize')!
    const caseDir = join(cwd, 'script-novelize-context')
    const refRoot = join(caseDir, '资料库', '来源剧本')
    await mkdir(join(refRoot, '正文'), { recursive: true })
    await mkdir(join(refRoot, '集纲'), { recursive: true })
    await writeFile(join(refRoot, '正文', '0001-开端.script'), '〔集〕第1集 开端\n\n场1 内景 房间 夜\n△ 甲。\n', 'utf-8')
    await writeFile(join(refRoot, '集纲', '0001-开端.md'), '# 0001 开端\n本集：一句话。\n', 'utf-8')
    const compiled = await compilePlan({
      id: template.id,
      novelId: 'n1',
      name: template.name,
      blocks: template.blocks,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }, caseDir, undefined)
    const unit = compiled.plan.units.find(entry => entry.blockPath.includes('draft-novel-chapter'))
    expect(unit?.reads).toEqual([{ of: 'script-context' }, { of: 'writing-context' }])
    expect(unit?.scriptAnchor).toBe('资料库/来源剧本/正文/0001-开端.script')
    expect(unit?.bodyAnchor).toBe('正文/0001-开端.txt')
  })

  it('全部模板中的每个循环都至少展开一个真实工作项', async () => {
    const templates = await readFactory()
    const loopsOf = (blocks: PipelineBlock[]): Array<Extract<PipelineBlock, { kind: 'loop' }>> => {
      const loops: Array<Extract<PipelineBlock, { kind: 'loop' }>> = []
      const walk = (nodes: PipelineBlock[]): void => {
        for (const node of nodes) {
          if (node.kind === 'loop') loops.push(node)
          if (node.kind !== 'task') walk(node.children)
        }
      }
      walk(blocks)
      return loops
    }

    for (const template of templates) {
      const loops = loopsOf(template.blocks)
      if (loops.length === 0) continue
      const caseDir = join(cwd, template.id)
      await mkdir(join(caseDir, '章纲'), { recursive: true })
      await writeFile(join(caseDir, '章纲', '0001-开端.md'), '# 章纲\n\n真实工作项。\n', 'utf-8')
      const needsBody = loops.some(loop => (loop.source.kind === 'chapters' && loop.source.from === 'body')
        || loop.select?.only === 'unsatisfied')
      if (needsBody) {
        await mkdir(join(caseDir, '正文'), { recursive: true })
        await writeFile(join(caseDir, '正文', '0001-开端.txt'), '只有半段，必须进入返工工作集。', 'utf-8')
      }
      // 剧本循环种子：大纲循环与正文循环各自需要至少一个 NNNN-标题 契约文件
      const needsScriptOutline = loops.some(loop => loop.source.kind === 'scripts' && loop.source.from === 'outline')
      if (needsScriptOutline) {
        await mkdir(join(caseDir, '集纲'), { recursive: true })
        await writeFile(join(caseDir, '集纲', '0001-开端.md'), '# 0001 开端\n本集：一句话。\n', 'utf-8')
      }
      const needsScriptBody = loops.some(loop => loop.source.kind === 'scripts' && loop.source.from === 'body')
      if (needsScriptBody) {
        await mkdir(join(caseDir, '正文'), { recursive: true })
        await writeFile(join(caseDir, '正文', '0001-开端.script'), '〔集〕第1集 开端\n\n场1 内景 房间 夜\n△ 真实工作项。\n', 'utf-8')
      }
      const compiled = await compilePlan({
        id: template.id,
        novelId: 'n1',
        name: template.name,
        blocks: template.blocks,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }, caseDir, undefined)
      for (const loop of loops) {
        expect(compiled.plan.units.some(unit => unit.blockPath.includes(loop.id)), `${template.id}:${loop.id} 未展开真实工作项`).toBe(true)
      }
    }
  })
})

describe('自动创作出厂模板的审阅修复闭环', () => {
  it('先持久化问题清单，再由写作代理按顺序修复作品并回写报告', async () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const raw = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8'),
    ) as { templates: unknown[] }
    const template = validatePipelineTemplate(raw.templates.find(item =>
      (item as { id?: string }).id === 'template-auto-authoring'))
    const review = template.blocks.find(block =>
      block.kind === 'group' && block.id === 'stage-review')
    expect(review).toMatchObject({ kind: 'group', mode: 'sequence' })
    if (review?.kind !== 'group') throw new Error('自动创作缺少审阅阶段')
    expect(review.children.map(block => block.kind === 'task' ? block.id : block.kind))
      .toEqual(['auto-review-report', 'auto-review-repair'])
    const [report, repair] = review.children
    if (report.kind !== 'task' || repair.kind !== 'task') throw new Error('审阅阶段必须由两个任务组成')
    expect(report.writes).toEqual(['设计/审阅报告.md'])
    expect(report.goal).toContain('完整问题清单')
    expect(repair.goal).toContain('先读取 设计/审阅报告.md')
    expect(repair.goal).toContain('不得只改报告不改作品')
    expect(repair.writes).toEqual(expect.arrayContaining([
      '设计/', '正文/', '总纲/', '章纲/', '伏笔/',
    ]))
    expect(repair.writes).not.toContain('卷纲/')
  })
})

// 题材调研类模板（正式写书 / 创建设计之前的资料节点）：两种提示词口径都要覆盖——
// 任务写死（热榜取书）与随运行时输入变化（{{input}}）；产物一律落资料库目录。
describe('题材调研类出厂模板', () => {
  const readFactory = async (): Promise<PipelineTemplate[]> => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const raw = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8'),
    ) as { templates: unknown[] }
    return raw.templates.map(entry => validatePipelineTemplate(entry))
  }

  const goalsOf = (blocks: PipelineBlock[]): string[] => {
    const out: string[] = []
    const walk = (nodes: PipelineBlock[]): void => {
      for (const node of nodes) {
        if (node.kind === 'task') out.push(node.goal)
        else walk(node.children)
      }
    }
    walk(blocks)
    return out
  }

  const writesOf = (blocks: PipelineBlock[]): string[] => blocks.flatMap(block =>
    block.kind === 'task' ? (block.writes ?? []) : writesOf(block.children))

  it('热榜拆书模板：任务写死（热榜取书下载到资料库拆解）', async () => {
    const template = (await readFactory()).find(item => item.id === 'template-genre-hotlist-teardown')
    expect(template, '应出厂题材热榜调研与拆书模板').toBeTruthy()
    const goals = goalsOf(template!.blocks)
    expect(goals.some(goal => goal.includes('热榜'))).toBe(true)
    expect(goals.some(goal => goal.includes('三本'))).toBe(true)
    expect(goals.some(goal => goal.includes('拆'))).toBe(true)
    // 产物一律落资料库目录（调研与拆解资料是正文之外的参考资料）
    for (const path of writesOf(template!.blocks)) expect(path.startsWith('资料库/')).toBe(true)
  })

  it('按输入调研模板：提示词随运行时输入变化', async () => {
    const template = (await readFactory()).find(item => item.id === 'template-genre-research-input')
    expect(template, '应出厂按输入调研与借鉴模板').toBeTruthy()
    const goals = goalsOf(template!.blocks)
    expect(goals.some(goal => goal.includes('{{input}}'))).toBe(true)
    for (const path of writesOf(template!.blocks)) expect(path.startsWith('资料库/')).toBe(true)
  })

  it('题材对标模板：只读资料库产出对标分析', async () => {
    const template = (await readFactory()).find(item => item.id === 'template-genre-benchmark')
    expect(template, '应出厂题材对标与卖点分析模板').toBeTruthy()
    for (const path of writesOf(template!.blocks)) expect(path.startsWith('资料库/')).toBe(true)
  })
})

// 规划三层不预设章数：总纲/卷纲不列章节清单，章纲一章一个文件，正文循环按章纲逐章展开。
// 出厂模板不得回流「先生成 总纲/章节清单.md 再按 manifest 展开」的旧模型——它会迫使上层
// 预先规定章数，正是本次要消除的技术债。
describe('规划三层的出厂模板契约', () => {
  const readFactory = async (): Promise<PipelineTemplate[]> => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const raw = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8'),
    ) as { templates: unknown[] }
    return raw.templates.map(entry => validatePipelineTemplate(entry))
  }

  const allTasks = (blocks: PipelineBlock[]): Array<Extract<PipelineBlock, { kind: 'task' }>> => {
    const out: Array<Extract<PipelineBlock, { kind: 'task' }>> = []
    const walk = (nodes: PipelineBlock[]): void => {
      for (const node of nodes) {
        if (node.kind === 'task') out.push(node)
        else walk(node.children)
      }
    }
    walk(blocks)
    return out
  }

  it('出厂模板不再生成或依赖 总纲/章节清单.md（上层不预设章数）', async () => {
    const hits: string[] = []
    for (const template of await readFactory()) {
      for (const task of allTasks(template.blocks)) {
        if ((task.writes ?? []).some(path => path.includes('章节清单'))) hits.push(`${template.name}:${task.id} writes`)
        // goal 里出现「不写章节清单」是禁止语，不是依赖；只查写入声明与枚举源
      }
      const walk = (blocks: PipelineBlock[]): void => {
        for (const block of blocks) {
          if (block.kind === 'loop' && block.source.kind === 'manifest') hits.push(`${template.name}:${block.id} manifest`)
          if (block.kind !== 'task') walk(block.children)
        }
      }
      walk(template.blocks)
    }
    expect(hits, `以下模板仍依赖章节清单旧模型：${hits.join('；')}`).toEqual([])
  })

  it('逐章正文循环的枚举源是 章纲/（chapters from outline），一章一个章纲', async () => {
    const loops: Array<{ template: string; source: unknown }> = []
    for (const template of await readFactory()) {
      const walk = (blocks: PipelineBlock[]): void => {
        for (const block of blocks) {
          // 只认「写正文」循环（draft-chapter）：返工/去 AI 味按已有正文枚举，不在此契约内
          if (block.kind === 'loop' && block.children.some(child => child.kind === 'task' && child.id === 'draft-chapter')) {
            loops.push({ template: template.name, source: block.source })
          }
          if (block.kind !== 'task') walk(block.children)
        }
      }
      walk(template.blocks)
    }
    expect(loops.length).toBeGreaterThanOrEqual(4)
    for (const loop of loops) {
      expect(loop.source, `${loop.template} 的正文循环必须按章纲枚举`).toEqual({ kind: 'chapters', from: 'outline' })
    }
  })

  it('章纲批量任务以目录产物落盘（writes 以 / 结尾，供 dir-nonempty 判定）', async () => {
    const batch = (await readFactory()).flatMap(template =>
      allTasks(template.blocks)
        .filter(task => task.id === 'chapter-outline')
        .map(task => ({ template: template.name, writes: task.writes ?? [] })))
    expect(batch.length).toBeGreaterThanOrEqual(2)
    for (const item of batch) {
      expect(item.writes.some(path => path.endsWith('/')), `${item.template} 的章纲批量任务应声明目录产物`).toBe(true)
    }
  })

  it('「续写缺失章节」模板写明章纲前置条件（作者在选择器里就能看到前提）', async () => {
    const template = (await readFactory()).find(item => item.id === 'template-continue-missing')
    expect(template, '应出厂续写缺失章节模板').toBeTruthy()
    expect(template!.description).toContain('章纲/')
    expect(template!.description).toMatch(/需要先有/)
  })

  // 平台作家课堂把「文字质感差」与「格式混乱」当作独立拒签事由：流水线单元若不写明底线，
  // 模型只按「语言自然」这种模糊口径交付，改与不改全凭运气。三处同口径的 30 字阈值与
  // 章首/章尾禁令必须出现在每个语言类单元的 goal 里（工作空间指令 + 技能正文之外的第三处承载面）。
  it('语言类单元（写作/润色/去 AI 味/返工）逐条写明文字硬底线', async () => {
    const languageTaskIds = new Set(['draft-chapter', 'polish-language', 'deai-polish', 'rewrite-body'])
    const misses: string[] = []
    let checked = 0
    for (const template of await readFactory()) {
      for (const task of allTasks(template.blocks)) {
        if (!languageTaskIds.has(task.id)) continue
        checked += 1
        for (const phrase of ['30 字', '章首', '章尾', '错别字']) {
          if (!task.goal.includes(phrase)) misses.push(`${template.name}:${task.id} 缺「${phrase}」`)
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(10)
    expect(misses).toEqual([])
  })

  // 去 AI 味清洗单元必须写明「先清基础硬伤」：错别字与缺主语的长句不是模型腔，
  // 只做词面替换永远改不掉它们，而平台审核恰恰把这类问题单列为文字基本功。
  it('去 AI 味清洗单元要求先清基础硬伤再消模型腔', async () => {
    const misses: string[] = []
    for (const template of await readFactory()) {
      for (const task of allTasks(template.blocks)) {
        if (task.id !== 'deai-polish') continue
        if (!task.goal.includes('基础硬伤')) misses.push(`${template.name}:${task.id}`)
      }
    }
    expect(misses).toEqual([])
  })
})

describe('长篇模板的两阶段编译（先章纲、后正文）', () => {
  let cwd = ''
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'inkmind-template-long-')) })
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

  const longTemplate = async (): Promise<PipelineTemplate> => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const raw = JSON.parse(await readFile(join(repoRoot, 'defaults', 'pipeline-templates.json'), 'utf-8')) as { templates: unknown[] }
    const entry = raw.templates.find(item => (item as { id?: string }).id === 'template-long-form')
    expect(entry, '应出厂长篇模板').toBeTruthy()
    return validatePipelineTemplate(entry)
  }

  const compileLong = async () => {
    const template = await longTemplate()
    return compilePlan({
      id: 'template-long-form',
      novelId: 'n1',
      name: template.name,
      blocks: template.blocks,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }, cwd, undefined)
  }

  it('空工作空间：只产设计层与章纲批量单元，正文循环零单元', async () => {
    const compiled = await compileLong()
    const ids = compiled.plan.units.map(unit => unit.task.id)
    expect(ids).toEqual(['worldview', 'character', 'main-outline', 'volume-outline', 'chapter-outline', 'cover-prompt', 'publish-kit'])
    const outlineUnit = compiled.plan.units.find(unit => unit.task.id === 'chapter-outline')!
    expect(outlineUnit.writes).toEqual(['章纲/'])
    expect(outlineUnit.acceptance.hard).toContainEqual({ kind: 'dir-nonempty', path: '章纲/', minEntries: 1 })
    expect(compiled.plan.units.some(unit => unit.writes[0]?.startsWith('正文/'))).toBe(false)
  })

  it('章纲就位后：正文循环按章纲逐章展开（一章一个单元）', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '# 章纲\n', 'utf-8')
    await writeFile(join(cwd, '章纲', '0002-承接.md'), '# 章纲\n', 'utf-8')
    const compiled = await compileLong()
    const bodyUnits = compiled.plan.units.filter(unit => unit.task.id === 'draft-chapter')
    expect(bodyUnits.map(unit => unit.item?.label)).toEqual(['0001-开端', '0002-承接'])
    expect(bodyUnits.map(unit => unit.writes)).toEqual([['正文/0001-开端.txt'], ['正文/0002-承接.txt']])
  })
})
