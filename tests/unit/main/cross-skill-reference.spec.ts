/**
 * 跨技能命名禁令（AGENTS.md「技能可见性与跨技能命名」硬约束的门禁测试）
 *
 * 技能靠自身 description 触发；技能正文、代理提示词、工作空间指令与工作流阶段指令一律不得出现
 * 另一个技能的名字或展示名——指名既不会让那个技能执行，又会把指称片段带进当前上下文。
 *
 * 取词面覆盖出厂技能包的四个承载文件（SKILL.md 正文、skill.json、scripts/*.mjs、references/*.md）
 * 加上代理提示词与工作空间指令，取词库 kebab id、displayName 与脚本文件名三类。
 * - kebab id 是无歧义的技术标识，任何承载面出现即指名；
 * - displayName 是能力标签，出厂刻意挑了不会作为普通散文出现的词，重叠即靠改名消除而非豁免；
 * - 脚本文件名只查「别的包的脚本」，同包内互引是正当的。
 *
 * 豁免只有一处：宿主门控常量与 IPC 频道名锚定具体技能 id 属裁决点（AGENTS.md「技能可见性与跨技能命名」显式豁免）。
 */
import { describe, it, expect } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSkillFrontmatter } from '../../../src/shared/skill-frontmatter'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const skillsDir = join(repoRoot, 'defaults', 'skills')
const agentsDir = join(repoRoot, 'defaults', 'agents')

interface FactorySkill {
  id: string
  dir: string
  displayName: string
  body: string
  /** 包内脚本文件名（不含其它包） */
  scriptNames: string[]
}

async function loadFactorySkills(): Promise<FactorySkill[]> {
  const out: FactorySkill[] = []
  for (const id of await readdir(skillsDir)) {
    const dir = join(skillsDir, id)
    if (!(await stat(dir)).isDirectory()) continue
    const skillMd = (await readFile(join(dir, 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n')
    const { fields, body } = parseSkillFrontmatter(skillMd)
    const scriptsDir = join(dir, 'scripts')
    const scriptNames = (await stat(scriptsDir).catch(() => null))?.isDirectory()
      ? await readdir(scriptsDir)
      : []
    out.push({ id, dir, displayName: fields.displayName ?? id, body, scriptNames })
  }
  return out
}

/** 宿主门控常量锚定具体技能 id 属裁决点（AGENTS.md「技能可见性与跨技能命名」显式豁免） */
const HOST_GATE_ALLOWLIST = new Set(['import-novel', 'web-research'])

/** 出厂代理配置与工作空间指令的文本面（工作空间指令经官方 agent-instructions 插件注入，
 *  代理配置经官方 persona 行聚合进系统提示词，同一注入面） */
const INJECTED_PROMPT_FILES: Array<[string, string]> = [
  ['代理配置（含 general 人设）', 'agent-presets.yml'],
  ['工作空间指令', 'AGENTS.md'],
]

const STRUCTURED_PROMPT_FILES: Array<[string, string]> = []

/**
 * 文案字段白名单：禁令针对的是面向模型/作者的可读文案（任务指令、区块名、模板说明、豁免条目）。
 * 机器字段不是指名面——区块 id 是编排标识（与技能 id 同形也只是恰好同名，模型读不到），
 * 判定词库路径等取值真源是常量（`C().bodyInspect.aiFlavorLexiconPath`）。
 * 用白名单而非黑名单：日后新增的机器字段会被当文案扫到并逼出显式裁决，不会静默漏检。
 */
const PROSE_KEYS = new Set([
  'name', 'title', 'label', 'description', 'instruction',
  'note', 'notes', 'reason', 'detail', 'hint', 'message', 'keeps',
])

/** 取结构化编排表的文案面文本（带字段路径前缀便于定位） */
function proseSurfacesOf(node: unknown): string {
  const out: string[] = []
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`))
      return
    }
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key
      if (PROSE_KEYS.has(key)) {
        if (typeof child === 'string') out.push(`${childPath}: ${child}`)
        else if (Array.isArray(child)) out.push(`${childPath}: ${child.filter(item => typeof item === 'string').join(' / ')}`)
        continue
      }
      walk(child, childPath)
    }
  }
  walk(node, '')
  return out.join('\n')
}

describe('跨技能命名禁令', () => {
  it('出厂技能包全部承载文件无其它技能的 id 或展示名', async () => {
    const skills = await loadFactorySkills()
    expect(skills.length).toBeGreaterThan(0)
    const violations: string[] = []
    for (const skill of skills) {
      // 四个承载面：SKILL.md 正文（frontmatter 已剥离）、skill.json、scripts/*.mjs、references/*.md
      const surfaces: Array<[string, string]> = [['SKILL.md 正文', skill.body]]
      const manifest = await readFile(join(skill.dir, 'skill.json'), 'utf-8').catch(() => null)
      if (manifest !== null) surfaces.push(['skill.json', manifest])
      for (const name of skill.scriptNames) {
        surfaces.push([`scripts/${name}`, await readFile(join(skill.dir, 'scripts', name), 'utf-8')])
      }
      const refsDir = join(skill.dir, 'references')
      if ((await stat(refsDir).catch(() => null))?.isDirectory()) {
        for (const name of await readdir(refsDir)) {
          surfaces.push([`references/${name}`, await readFile(join(refsDir, name), 'utf-8')])
        }
      }
      for (const [label, text] of surfaces) {
        // 本技能自身的 id 与展示名可能以另一技能名为前缀/后缀（如 screenplay-web-research 含 web-research）
        const ownCleared = text.replaceAll(skill.id, '').replaceAll(skill.displayName, '')
        for (const other of skills) {
          if (other.id === skill.id) continue
          for (const name of [other.id, other.displayName]) {
            if (HOST_GATE_ALLOWLIST.has(name)) continue
            if (ownCleared.includes(name)) violations.push(`${skill.id} 的 ${label} 指名了 ${other.id}（${name}）`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('技能包内不引用别的包独有的脚本名（同包互引正当，跨包复制即正解）', async () => {
    // 同一脚本名出现在多个包属刻意复制（无包内共享数据源的纯计算脚本按调用方各带一份），
    // 那种同名不构成跨包引用；只有「某个包独占的脚本名」被别处提到才是指名
    const skills = await loadFactorySkills()
    const owners = new Map<string, string[]>()
    for (const skill of skills) {
      for (const script of skill.scriptNames) {
        owners.set(script, [...(owners.get(script) ?? []), skill.id])
      }
    }
    const violations: string[] = []
    for (const skill of skills) {
      for (const name of skill.scriptNames) {
        const text = (await readFile(join(skill.dir, 'scripts', name), 'utf-8')).replaceAll('\r\n', '\n')
        for (const [script, holders] of owners) {
          if (holders.length !== 1 || holders[0] === skill.id) continue
          if (text.includes(script)) violations.push(`${skill.id}/scripts/${name} 引用了 ${holders[0]} 独有的脚本 ${script}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('多个技能包携带同名脚本时必须逐字节一致（复制即正解，但漂移不可接受）', async () => {
    const skills = await loadFactorySkills()
    const copies = new Map<string, Array<{ skill: string; text: string }>>()
    for (const skill of skills) {
      for (const name of skill.scriptNames) {
        const text = (await readFile(join(skill.dir, 'scripts', name), 'utf-8')).replaceAll('\r\n', '\n')
        copies.set(name, [...(copies.get(name) ?? []), { skill: skill.id, text }])
      }
    }
    const drifted: string[] = []
    for (const [name, entries] of copies) {
      if (entries.length < 2) continue
      const first = entries[0]
      for (const entry of entries.slice(1)) {
        if (entry.text !== first.text) drifted.push(`${name}：${first.skill} 与 ${entry.skill} 内容已漂移`)
      }
    }
    expect(drifted, `同名脚本副本必须逐字节一致，否则对同一台账会给出两套结论：${drifted.join('；')}`).toEqual([])
  })

  it('代理提示词与工作空间指令不含任何技能的 kebab id 或展示名', async () => {
    const skills = await loadFactorySkills()
    const violations: string[] = []
    const surfaces: Array<[string, string]> = []
    for (const [label, file] of INJECTED_PROMPT_FILES) {
      surfaces.push([label, await readFile(join(repoRoot, 'defaults', file), 'utf-8')])
    }
    for (const [label, file] of STRUCTURED_PROMPT_FILES) {
      // 编排表按文案字段扫描：指令与区块名是指名面，区块 id 与判定词库路径不是
      const raw = JSON.parse(await readFile(join(repoRoot, 'defaults', file), 'utf-8')) as unknown
      surfaces.push([label, proseSurfacesOf(raw)])
    }
    for (const [label, text] of surfaces) {
      for (const skill of skills) {
        if (HOST_GATE_ALLOWLIST.has(skill.id)) continue
        for (const name of [skill.id, skill.displayName]) {
          if (HOST_GATE_ALLOWLIST.has(name)) continue
          if (text.includes(name)) violations.push(`${label} 指名了技能 ${skill.id}（${name}）`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('run_skill_script 示例的 skillId 恒等于所在包的 id', async () => {
    const skills = await loadFactorySkills()
    const violations: string[] = []
    for (const skill of skills) {
      // 只查 SKILL.md 正文：示例形态 `skillId: "<id>"`
      for (const match of skill.body.matchAll(/skillId:\s*"([^"]+)"/g)) {
        if (match[1] !== skill.id) violations.push(`${skill.id} 正文调用了 ${match[1]} 的脚本`)
      }
    }
    expect(violations).toEqual([])
  })

  it('write-body 全文不含「AI 味」「模型腔」（正文交付与语言质感重写各司其职）', async () => {
    const writeBody = (await readFile(join(skillsDir, 'write-body', 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n')
    expect(writeBody).not.toContain('AI 味')
    expect(writeBody).not.toContain('模型腔')
    expect(writeBody).not.toContain('去AI味')
  })

  it('语言质感重写技能的 description 承载条件式触发（用户要求或命中超阈值时）', async () => {
    for (const id of ['de-ai-flavor']) {
      const { fields } = parseSkillFrontmatter(
        (await readFile(join(skillsDir, id, 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n'),
      )
      expect(fields.description, `${id} description 应写明触发条件`).toContain('用户要求')
      expect(fields.description, `${id} description 应写明扫描阈值条件`).toContain('命中密度超过阈值')
      expect(fields.description, `${id} 不得再声明「每次正文变动都执行」`).not.toContain('每当正文内容发生变动')
    }
  })

  it('语言质感重写技能正文不指名其它技能', async () => {
    for (const id of ['de-ai-flavor']) {
      const { body } = parseSkillFrontmatter(
        (await readFile(join(skillsDir, id, 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n'),
      )
      expect(body, `${id} 正文不应出现「编写正文」`).not.toContain('编写正文')
      expect(body, `${id} 正文不应出现 kebab id 形态的其它技能名`).not.toMatch(/\b(write-body|plot-threads)\b/)
    }
  })

  it('出厂绑定与代理配置不指名不存在的技能', async () => {
    const bindings = await readFile(join(agentsDir, 'skill-bindings.json'), 'utf-8')
    const skills = await loadFactorySkills()
    const ids = new Set(skills.map(skill => skill.id))
    const parsed = JSON.parse(bindings) as { bindings: Record<string, string[]> }
    for (const [agentId, bound] of Object.entries(parsed.bindings)) {
      for (const id of bound) expect(ids.has(id), `${agentId} 绑定了不存在的技能 ${id}`).toBe(true)
    }
  })
})

/** 已退役的技能标识符（改名 / 合并 / 下线）。出厂任何文件都不得再出现它们——
 *  留着会指向不存在的技能，绑定与模板 id 一旦带上就再也对不上号 */
const RETIRED_SKILL_IDS = [
  'humanize-flavor',   // → jiang-de-kuai（降得快）
  'ai-detect-remote',  // 早期「云端检测」合体技能 → 拆成 zhuque-detect + jiang-de-kuai
  'book-analysis',     // → reference-analysis（参考作品分析）
  'style-imitation',   // → reference-analysis（参考作品分析）
  'character-rename',  // → build-character（建立与修改角色）
  'chapter-recap',     // → 下线（摘要卡移除：增量按职责路由到设计层/大纲层/图谱/台账）
] as const

describe('已退役技能名不再出现', () => {
  it('出厂 defaults 全目录无已退役技能 id（SKILL.md / skill.json / 工作流 / 绑定 / 矩阵 / 脚本）', async () => {
    const files: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (/\.(md|json|jsonc|mjs|yml)$/.test(entry.name)) files.push(full)
      }
    }
    await walk(join(repoRoot, 'defaults'))
    expect(files.length).toBeGreaterThan(0)
    const retired: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf-8')
      for (const id of RETIRED_SKILL_IDS) {
        if (text.includes(id)) retired.push(`${file.slice(repoRoot.length + 1)} 含已退役 id ${id}`)
      }
    }
    expect(retired).toEqual([])
  })

  it('已退役技能的旧展示名也不再出现', async () => {
    // 只收「曾是技能展示名」的字符串。像「角色改名」这类领域动作词不在此列——
    // rename_scan 工具的真名标签与角色设计技能里的改名判断都用它，属正当内容
    const retiredDisplayNames = ['云端去AI味', '云端检测', '拆书借鉴']
    const files: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (/\.(md|json|jsonc|yml)$/.test(entry.name)) files.push(full)
      }
    }
    await walk(join(repoRoot, 'defaults'))
    const stale: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf-8')
      for (const name of retiredDisplayNames) {
        if (text.includes(name)) stale.push(`${file.slice(repoRoot.length + 1)} 含已退役展示名 ${name}`)
      }
    }
    expect(stale).toEqual([])
  })
})
