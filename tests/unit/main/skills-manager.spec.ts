/**
 * 技能管理器单元测试（src/main/skills/skills-manager.ts）
 * 使用真实临时目录验证：枚举 / 安装 / 卸载 / 绑定读写 / 按代理解析
 * 技能仅两来源（workspace/global，同 id 工作空间优先）：出厂技能经一次性种子进入
 * .inkmind/skills 后与用户自装技能完全同权（可覆盖安装、可卸载）
 * INKMIND_DEFAULTS_DIR 注入受控 fixture 捆绑目录，仅服务绑定回退语义
 * （loadSkillBindings 与 effectiveToolBindings 在工作空间 agents/ 下的文件缺失时回退出厂捆绑）
 * resolveSkillsForAgent 的联网检索技能门控（webToolsUnbound 一环）经
 * agent/tool-binding.ts 读「代理工具绑定表」——本文件逐用例写工作空间 tool-bindings.json 控制该面
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listSkillFiles,
  loadSkillBindings,
  saveSkillBindings,
  resolveSkillsForAgent,
  installSkillsFromDirectory,
  uninstallSkill,
} from '../../../src/main/skills/skills-manager'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

// 出厂捆绑 fixture：INKMIND_DEFAULTS_DIR 指向受控临时捆绑目录（仅含空的出厂技能绑定与工具绑定文件，
// 服务绑定回退语义；捆绑 defaults 目录为模块级缓存解析，须在首次出厂读取前设置；
// vitest 每文件隔离模块注册表 + afterAll 还原，保证不泄漏到其他文件）
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-bundle-'))
await mkdir(join(bundleDir, 'agents'), { recursive: true })
await writeFile(join(bundleDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: {} }), 'utf-8')
await writeFile(join(bundleDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: {} }), 'utf-8')
process.env.INKMIND_DEFAULTS_DIR = bundleDir

let workDir: string
let agentDir: string
let skillsDir: string

async function writeSkill(dir: string, id: string, name = id, instruction = `指令内容 ${id}`, tools?: string[]) {
  const skillDir = join(dir, id)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id, name, description: `${name} 描述`, version: '1.0.0', ...(tools ? { tools } : {}) }), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), instruction, 'utf-8')
}

/** 写工作空间工具绑定表（联网检索技能的门控面 = 该表里是否有联网工具） */
async function writeToolBindings(bindings: Record<string, string[]>): Promise<void> {
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings }), 'utf-8')
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-skills-'))
  agentDir = join(workDir, '.inkmind')
  skillsDir = join(agentDir, 'skills')
  await mkdir(skillsDir, { recursive: true })
})

afterEach(async () => {
  await rmWithRetry(workDir)
})

afterAll(async () => {
  // 还原进程环境并清理 fixture：同一 worker 中后续文件仍需按 env 解析真实捆绑目录
  delete process.env.INKMIND_DEFAULTS_DIR
  await rmWithRetry(bundleDir)
})

describe('工具依赖闸门（技能正文引用的工具必须已授权）', () => {
  async function writeSkillWithTools(id: string, tools: string[]) {
    const skillDir = join(skillsDir, id)
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id, name: id, description: `${id} 描述`, tools }), 'utf-8')
    await writeFile(join(skillDir, 'SKILL.md'), `指令内容 ${id}`, 'utf-8')
  }

  it('依赖工具未授权：整个技能对该代理不注入（不出现「看得到、用不了」）', async () => {
    await writeSkillWithTools('needs-read', ['read'])
    await saveSkillBindings(agentDir, { 'novel-writer': ['needs-read'] })
    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['write'] } }), 'utf-8')
    expect(await resolveSkillsForAgent(agentDir, 'novel-writer')).toEqual([])
  })

  it('依赖工具均已授权：技能照常注入', async () => {
    await writeSkillWithTools('needs-read', ['read', 'write'])
    await saveSkillBindings(agentDir, { 'novel-writer': ['needs-read'] })
    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['read', 'write'] } }), 'utf-8')
    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(skill => skill.id)).toEqual(['needs-read'])
  })

  it('会话级 deny 命中技能依赖的工具：技能不注入（只读单元不得看到写作指令）', async () => {
    await writeSkillWithTools('needs-write', ['write'])
    await saveSkillBindings(agentDir, { 'novel-writer': ['needs-write'] })
    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['read', 'write'] } }), 'utf-8')
    // 绑定表允许，但本会话 deny 了 write（只读工作流单元/核验会话）：技能必须整组消失
    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(skill => skill.id)).toEqual(['needs-write'])
    expect(await resolveSkillsForAgent(agentDir, 'novel-writer', { deniedTools: ['write'] })).toEqual([])
  })

  it('通用代理取已安装技能全集，但工具依赖闸门对它同样生效（工具面是普通一行）', async () => {
    await writeSkillWithTools('needs-read', ['read', 'write'])
    await writeSkillWithTools('needs-ghost', ['ghost_tool'])
    await mkdir(join(agentDir, 'agents'), { recursive: true })
    // general 的工具技能侧豁免仍在（无需 skill-bindings 行），工具面仍按 tool-bindings.json 逐项裁决
    await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: { 'novel-general': ['read', 'write'] } }), 'utf-8')
    expect((await resolveSkillsForAgent(agentDir, 'novel-general')).map(skill => skill.id)).toEqual(['needs-read'])
  })
})

describe('listSkillFiles', () => {
  it('枚举文件夹形态技能（清单 + SKILL.md）', async () => {
    await writeSkill(skillsDir, 'alpha', '阿尔法')
    const skills = await listSkillFiles(agentDir)
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('alpha')
    expect(skills[0].source).toBe('workspace')
    expect(skills[0].name).toBe('阿尔法')
    expect(skills[0].instruction).toContain('指令内容 alpha')
  })

  it('兼容单文件 .md 形态', async () => {
    await writeFile(join(skillsDir, 'solo.md'), '单文件指令', 'utf-8')
    const skills = await listSkillFiles(agentDir)
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('solo')
    expect(skills[0].instruction).toBe('单文件指令')
  })

  it('skills 目录不存在时返回空数组', async () => {
    // 工作空间/全局目录缺失均按空处理（无内置源可枚举）
    expect(await listSkillFiles(join(workDir, 'nope'))).toEqual([])
  })

  it('跳过缺少 SKILL.md 的目录', async () => {
    await mkdir(join(skillsDir, 'broken'), { recursive: true })
    await writeFile(join(skillsDir, 'broken', 'skill.json'), '{}', 'utf-8')
    expect(await listSkillFiles(agentDir)).toEqual([])
  })

  it('跳过无效 ID 的单文件 .md', async () => {
    await writeFile(join(skillsDir, 'invalid@name.md'), '内容', 'utf-8')
    expect(await listSkillFiles(agentDir)).toEqual([])
  })

  it('跳过无效 ID 的目录', async () => {
    await mkdir(join(skillsDir, 'invalid@dir'), { recursive: true })
    await writeFile(join(skillsDir, 'invalid@dir', 'SKILL.md'), '内容', 'utf-8')
    expect(await listSkillFiles(agentDir)).toEqual([])
  })

  it('跳过非目录非 .md 条目', async () => {
    await writeFile(join(skillsDir, 'readme.txt'), 'not a skill', 'utf-8')
    expect(await listSkillFiles(agentDir)).toEqual([])
  })
})

describe('resolveSkillsForAgent', () => {
  it('general 走全集豁免：已安装技能全部可见（含第三方）', async () => {
    await writeSkill(skillsDir, 'a')
    await writeSkill(skillsDir, 'b')
    await writeSkill(skillsDir, 'third-party')
    await saveSkillBindings(agentDir, { 'novel-writer': ['a'] })
    const skills = await resolveSkillsForAgent(agentDir, 'novel-general')
    expect(skills.map(s => s.id).sort()).toEqual(['a', 'b', 'third-party'])
  })

  it('无任何技能时 general 也返回空数组', async () => {
    expect(await resolveSkillsForAgent(agentDir, 'novel-general')).toEqual([])
  })

  it('普通代理只返回绑定的技能', async () => {
    await writeSkill(skillsDir, 'a')
    await writeSkill(skillsDir, 'b')
    await saveSkillBindings(agentDir, { 'novel-writer': ['a'] })
    const skills = await resolveSkillsForAgent(agentDir, 'novel-writer')
    expect(skills.map(s => s.id)).toEqual(['a'])
  })

  it('无绑定的代理返回空列表', async () => {
    await writeSkill(skillsDir, 'a')
    expect(await resolveSkillsForAgent(agentDir, 'novel-character')).toEqual([])
  })

  it('该代理未绑定任一联网工具时不发布声明了联网工具的技能（技能正文不得引导不可见工具）', async () => {
    await writeSkill(skillsDir, 'web-research', '联网研究', undefined, ['read', 'web_search', 'web_fetch'])
    await writeSkill(skillsDir, 'plain')
    await saveSkillBindings(agentDir, { 'novel-writer': ['web-research', 'plain'] })
    // 绑定表只有读写工具：webToolsUnbound 命中，联网检索技能整条不注入系统
    await writeToolBindings({ 'novel-writer': ['read', 'write'] })

    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(s => s.id)).toEqual(['plain'])
  })

  it('代理绑定任一联网工具后发布联网技能（门控面 = 工具绑定表，无全局总开关）', async () => {
    await writeSkill(skillsDir, 'web-research', '联网研究', undefined, ['read', 'web_search'])
    await saveSkillBindings(agentDir, { 'novel-writer': ['web-research'] })
    await writeToolBindings({ 'novel-writer': ['read', 'web_search'] })

    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(s => s.id)).toEqual(['web-research'])
  })

  it('联网族名以 constants.agents.webToolNames 为准：勾任一族名都算已绑定联网工具', async () => {
    // 只勾免密后端注入的族名（不在内置词表里的第三方位）同样解封技能：
    // 技能声明该族名，绑定表也勾它，两道闸门都应放行
    const injected = C().agents.webToolNames.at(-1)!
    await writeSkill(skillsDir, 'web-research', '联网研究', undefined, ['read', injected])
    await saveSkillBindings(agentDir, { 'novel-writer': ['web-research'] })
    await writeToolBindings({ 'novel-writer': ['read', injected] })

    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(s => s.id)).toEqual(['web-research'])
  })

  it('通用代理未绑定联网工具时同样不发布联网技能（工具门控对 general 一致生效）', async () => {
    await writeSkill(skillsDir, 'web-research', '联网研究', undefined, ['read', 'web_search'])
    await saveSkillBindings(agentDir, { 'novel-writer': ['web-research'] })
    // 技能侧豁免只免绑定，不免工具面：general 的工具勾选表就是普通一行
    await writeToolBindings({ 'novel-general': ['read'] })

    expect(await resolveSkillsForAgent(agentDir, 'novel-general')).toEqual([])
  })

  it('通用代理勾上任一联网工具后发布联网技能（与领域代理同口径）', async () => {
    const injected = C().agents.webToolNames.at(-1)!
    await writeSkill(skillsDir, 'web-research', '联网研究', undefined, ['read', injected])
    await saveSkillBindings(agentDir, { 'novel-writer': ['web-research'] })
    await writeToolBindings({ 'novel-general': ['read', 'write', 'run_skill_script', injected] })

    expect((await resolveSkillsForAgent(agentDir, 'novel-general')).map(s => s.id)).toEqual(['web-research'])
  })
})

describe('installSkillsFromDirectory', () => {
  it('从源目录批量安装并复制文件', async () => {
    const source = join(workDir, 'pack')
    await writeSkill(source, 'pack-a', '技能A')
    await writeSkill(source, 'pack-b', '技能B')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id).sort()).toEqual(['pack-a', 'pack-b'])
    const raw = await readFile(join(skillsDir, 'pack-a', 'SKILL.md'), 'utf-8')
    expect(raw).toContain('指令内容 pack-a')
  })

  it('同名技能覆盖安装（升级语义）', async () => {
    await writeSkill(skillsDir, 'dup', '旧名字', '旧指令')
    const source = join(workDir, 'src2')
    await writeSkill(source, 'dup', '新名字', '新指令')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toHaveLength(1)
    const skills = await listSkillFiles(agentDir)
    expect(skills).toHaveLength(1)
    expect(skills[0].name).toBe('新名字')
    // 契约3 原子安装：覆盖成功后临时目录与备份必须清理干净，skills 下只剩目标技能
    expect(await readdir(skillsDir)).toEqual(['dup'])
  })

  it('空目录且无可识别技能时抛错', async () => {
    const empty = join(workDir, 'empty')
    await mkdir(empty, { recursive: true })
    await expect(installSkillsFromDirectory(agentDir, empty)).rejects.toThrow('没有可安装的技能')
  })

  it('源目录不存在时抛错', async () => {
    const missing = join(workDir, 'missing-dir')
    await expect(installSkillsFromDirectory(agentDir, missing)).rejects.toThrow('无法读取所选目录')
  })

  it('跳过以点开头的条目', async () => {
    const source = join(workDir, 'dot-pack')
    await mkdir(source, { recursive: true })
    await mkdir(join(source, '.git'), { recursive: true })
    await writeFile(join(source, '.git', 'SKILL.md'), 'content', 'utf-8')
    await writeSkill(source, 'valid-skill', '有效技能')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toHaveLength(1)
    expect(result.installed[0].id).toBe('valid-skill')
  })

  it('安装目录名以清单 id 命名（而非源文件夹名）', async () => {
    const source = join(workDir, 'rename-pack')
    const skillDir = join(source, 'folder-name')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: 'manifest-id', name: '清单技能', description: '描述' }), 'utf-8')
    await writeFile(join(skillDir, 'SKILL.md'), '按 id 落盘指令', 'utf-8')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toHaveLength(1)
    expect(result.installed[0].id).toBe('manifest-id')
    // 目标目录 = skill.id，源文件夹名不再出现在 skills 下
    expect(await readFile(join(skillsDir, 'manifest-id', 'SKILL.md'), 'utf-8')).toBe('按 id 落盘指令')
    expect(await readdir(skillsDir)).toEqual(['manifest-id'])
  })

  it('跳过名称无效的目录并记录 skipped', async () => {
    const source = join(workDir, 'bad-pack')
    await mkdir(source, { recursive: true })
    await mkdir(join(source, 'invalid@id'), { recursive: true })
    // 清单与指令文件齐备：跳过只能来自名称安全校验失败，而非缺少文件
    await writeFile(join(source, 'invalid@id', 'skill.json'), JSON.stringify({ id: 'invalid@id', name: '无效技能', description: '描述' }), 'utf-8')
    await writeFile(join(source, 'invalid@id', 'SKILL.md'), 'content', 'utf-8')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].name).toBe('invalid@id')
    expect(result.skipped[0].reason).toContain('kebab-case')
  })

  it('技能包清单非普通文件时 readSkillFile 拒绝并记录缺少指令文件的 skipped 原因', async () => {
    const source = join(workDir, 'broken-pack')
    // SKILL.md 是普通文件（通过安装源条目过滤的 hasMd 判定），但同包 skill.json 是目录：
    // readSkillFile 抛「skill.json 不是普通文件」后由外层 catch 兜底返回 null，
    // 命中「缺少 SKILL.md 指令文件或文件不可读」跳过分支
    await mkdir(join(source, 'weird', 'skill.json'), { recursive: true })
    await writeFile(join(source, 'weird', 'SKILL.md'), '指令', 'utf-8')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].name).toBe('weird')
    expect(result.skipped[0].reason).toContain('缺少 SKILL.md')
  })

  it('SKILL.md 为目录的源条目按普通杂项静默跳过（不进 skipped、不安装）', async () => {
    const source = join(workDir, 'weird-md-dir')
    // hasMd 判定要求 SKILL.md 为普通文件：目录形态的 SKILL.md 视为杂项条目，静默跳过
    await mkdir(join(source, 'weird', 'SKILL.md'), { recursive: true })
    await writeSkill(source, 'valid-skill', '有效技能')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed.map(s => s.id)).toEqual(['valid-skill'])
    expect(result.skipped).toEqual([])
  })

  it('原出厂种子同 id 技能可覆盖安装并卸载（工作空间真源，无保护语义）', async () => {
    // 模拟出厂种子：技能已位于 .inkmind/skills（与用户自装技能完全同权）
    await writeSkill(skillsDir, 'seed-skill', '出厂名字', '出厂指令')
    const source = join(workDir, 'upgrade-pack')
    await writeSkill(source, 'seed-skill', '升级名字', '升级指令')
    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toHaveLength(1)
    expect(result.skipped).toHaveLength(0)
    expect(await readFile(join(skillsDir, 'seed-skill', 'SKILL.md'), 'utf-8')).toBe('升级指令')
    // 覆盖安装后可照常卸载并清理绑定引用
    await saveSkillBindings(agentDir, { 'novel-writer': ['seed-skill'] })
    await uninstallSkill(agentDir, 'seed-skill')
    expect(await listSkillFiles(agentDir)).toEqual([])
    expect((await loadSkillBindings(agentDir))['novel-writer']).toEqual([])
  })
})

describe('uninstallSkill', () => {
  it('卸载技能并清理绑定引用', async () => {
    await writeSkill(skillsDir, 'gone')
    await saveSkillBindings(agentDir, { 'novel-writer': ['gone', 'keep'], 'novel-research': ['gone'] })
    await uninstallSkill(agentDir, 'gone')
    expect(await listSkillFiles(agentDir)).toEqual([])
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-writer']).toEqual(['keep'])
    expect(bindings['novel-research']).toEqual([])
  })

  it('卸载不存在的技能抛错', async () => {
    await expect(uninstallSkill(agentDir, 'ghost')).rejects.toThrow('技能不存在')
  })
  it('无效技能 ID 时抛错', async () => {
    await expect(uninstallSkill(agentDir, 'invalid@id')).rejects.toThrow('技能 ID 无效')
  })

  it('卸载单文件 .md 形态技能', async () => {
    await writeFile(join(skillsDir, 'solo.md'), '单文件指令', 'utf-8')
    await saveSkillBindings(agentDir, { 'novel-writer': ['solo'] })
    await uninstallSkill(agentDir, 'solo')
    expect(await listSkillFiles(agentDir)).toEqual([])
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-writer']).toEqual([])
  })
})
