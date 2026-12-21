/**
 * 技能管理器补充测试 — 覆盖现有测试未涉及的边界场景
 *
 * 新增覆盖：
 * - installSkillsFromDirectory 覆盖升级 / 损坏条目 / 空目录 / 残留自愈
 * - uninstallSkill 清理 + 绑定引用移除
 * - listSkillFiles 错误路径 / 损坏条目跳过（workspace + global 两来源合并）
 * - SKILL.md frontmatter 元数据（通用 Agent Skills 约定）：无 skill.json 清单的技能可枚举/安装/注入
 * - resolveSkillsForAgent 空绑定 / 不存在的技能 ID
 * - loadSkillBindings 工作空间全量文件真源 / 缺失回退出厂 / 损坏回退出厂
 * - saveSkillBindings 全量落盘 skill-bindings.json / 空载荷全量清空 / 特殊字符
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, stat, cp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { rmWithRetry } from '../../helpers/cleanup'
import {
  listSkillFiles,
  listSkillTree,
  readSkillFileText,
  createSkill,
  loadSkillBindings,
  saveSkillBindings,
  resolveSkillsForAgent,
  installSkillsFromDirectory,
  uninstallSkill,
} from '../../../src/main/skills/skills-manager'

// 出厂捆绑 fixture：INKMIND_DEFAULTS_DIR 指向受控临时捆绑目录（出厂绑定 writer→factory-seed，
// 服务绑定回退语义：工作空间 agents/skill-bindings.json 缺失/损坏时回退出厂捆绑）；
// 每文件隔离模块注册表 + afterAll 还原，保证不泄漏到其他文件
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-bundle-extra-'))
await mkdir(join(bundleDir, 'agents'), { recursive: true })
await writeFile(join(bundleDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['factory-seed'] } }), 'utf-8')
process.env.INKMIND_DEFAULTS_DIR = bundleDir

// ============================================================
// 测试辅助
// ============================================================
let workDir: string
let agentDir: string
let skillsDir: string

async function writeSkill(dir: string, id: string, name = id, instruction = `指令内容 ${id}`, version = '1.0.0') {
  const skillDir = join(dir, id)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id, name, description: `${name} 描述`, version }), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), instruction, 'utf-8')
}

async function writeSingleFileSkill(dir: string, filename: string, instruction: string) {
  await writeFile(join(dir, filename), instruction, 'utf-8')
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-skills-extra-'))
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

// ============================================================
// installSkillsFromDirectory 补充测试
// ============================================================
describe('installSkillsFromDirectory', () => {
  it('安装目录下的技能到 skills 目录', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'my-skill', '我的技能', '自定义指令')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    expect(result.installed).toHaveLength(1)
    expect(result.installed[0].id).toBe('my-skill')
    expect(result.skipped).toHaveLength(0)

    // 验证文件已复制
    expect(existsSync(join(skillsDir, 'my-skill', 'skill.json'))).toBe(true)
    expect(existsSync(join(skillsDir, 'my-skill', 'SKILL.md'))).toBe(true)
  })

  it('安装多个技能', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'skill-a', '技能A', '指令A')
    await writeSkill(sourceDir, 'skill-b', '技能B', '指令B')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    expect(result.installed).toHaveLength(2)
    expect(result.skipped).toHaveLength(0)
  })

  it('覆盖已安装的同名技能（升级）', async () => {
    // 先安装 v1
    const sourceDir1 = join(workDir, 'source-v1')
    await writeSkill(sourceDir1, 'my-skill', '我的技能', '指令 v1', '1.0.0')
    await installSkillsFromDirectory(agentDir, sourceDir1)

    // 再安装 v2（覆盖）
    const sourceDir2 = join(workDir, 'source-v2')
    await writeSkill(sourceDir2, 'my-skill', '我的技能', '指令 v2', '2.0.0')
    const result = await installSkillsFromDirectory(agentDir, sourceDir2)

    expect(result.installed).toHaveLength(1)
    expect(result.installed[0].version).toBe('2.0.0')

    // 验证指令已更新
    const content = await readFile(join(skillsDir, 'my-skill', 'SKILL.md'), 'utf-8')
    expect(content).toBe('指令 v2')
  })

  it('没有 skill.json 但有 SKILL.md 的目录仍被安装（使用目录名作为 id）', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'valid-skill', '有效技能')
    // 创建一个没有 skill.json 但有 SKILL.md 的目录 → readSkillFile 使用目录名作为 id
    await mkdir(join(sourceDir, 'no-manifest'), { recursive: true })
    await writeFile(join(sourceDir, 'no-manifest', 'SKILL.md'), '无清单指令', 'utf-8')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    // readSkillFile 在没有 skill.json 时使用目录名作为 id，所以两个都会被安装
    expect(result.installed).toHaveLength(2)
    expect(result.skipped).toHaveLength(0)
  })


  it('损坏的 skill.json 不阻止安装（readJson 返回默认值，回退到目录名作为 id）', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'valid-skill', '有效技能')
    const badDir = join(sourceDir, 'bad-skill')
    await mkdir(badDir, { recursive: true })
    await writeFile(join(badDir, 'skill.json'), '这不是合法的 JSON {{{', 'utf-8')
    await writeFile(join(badDir, 'SKILL.md'), '指令', 'utf-8')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    // readJson 解析失败返回默认值 {}，readSkillFile 回退到使用目录名作为 id
    expect(result.installed).toHaveLength(2)
    expect(result.skipped).toHaveLength(0)
  })
  it('空目录抛错', async () => {
    const sourceDir = join(workDir, 'empty-source')
    await mkdir(sourceDir, { recursive: true })

    await expect(
      installSkillsFromDirectory(agentDir, sourceDir)
    ).rejects.toThrow('所选目录中没有可安装的技能')
  })

  it('不存在的源目录抛错', async () => {
    await expect(
      installSkillsFromDirectory(agentDir, join(workDir, 'nonexistent'))
    ).rejects.toThrow()
  })

  it('单文件技能（.md）也被安装', async () => {
    const sourceDir = join(workDir, 'source')
    await mkdir(sourceDir, { recursive: true })
    await writeSingleFileSkill(sourceDir, 'standalone.md', '# 独立技能\n\n独立指令内容')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    // 单文件技能以文件名（不含扩展名）作为 ID
    expect(result.installed).toHaveLength(1)
    expect(result.installed[0].id).toBe('standalone')
    expect(result.skipped).toHaveLength(0)
  })

  it('同批安装中重复 id 的后续条目记入 skipped', async () => {
    const sourceDir = join(workDir, 'dup-source')
    // 两个源目录的清单声明同一 id：按清单 id 解析后冲突，后到条目不得覆盖先到条目
    for (const [folder, instruction] of [['aaa', '第一份指令'], ['bbb', '第二份指令']] as const) {
      await mkdir(join(sourceDir, folder), { recursive: true })
      await writeFile(join(sourceDir, folder, 'skill.json'), JSON.stringify({ id: 'same-id', name: folder, description: '描述' }), 'utf-8')
      await writeFile(join(sourceDir, folder, 'SKILL.md'), instruction, 'utf-8')
    }

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    expect(result.installed).toHaveLength(1)
    expect(result.installed[0].id).toBe('same-id')
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toBe('同批安装中技能 ID 冲突')
    // 磁盘保留先到条目的内容（readdir 顺序决定先到者，按 installed 报告的 name 对应断言）
    const kept = await readFile(join(skillsDir, 'same-id', 'SKILL.md'), 'utf-8')
    expect(kept).toBe(result.installed[0].name === 'aaa' ? '第一份指令' : '第二份指令')
  })

  it('陈旧安装残留移入 .trash- 回收目录而非直接删除', async () => {
    // 崩溃窗口残留：.tmp-x 与符合生成格式的备份 x.bak-<数字时间戳>
    await mkdir(join(skillsDir, '.tmp-x'), { recursive: true })
    await mkdir(join(skillsDir, 'x.bak-1700000000000'), { recursive: true })
    await writeFile(join(skillsDir, 'x.bak-1700000000000', 'SKILL.md'), '旧版指令', 'utf-8')
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'pack-a', '技能A')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    expect(result.installed.map(s => s.id)).toEqual(['pack-a'])

    const entries = await readdir(skillsDir)
    // 残留不再位于 skills 根，但数据保留在 .trash- 回收目录中可找回
    expect(entries).not.toContain('.tmp-x')
    expect(entries).not.toContain('x.bak-1700000000000')
    const trash = entries.filter(name => name.startsWith('.trash-'))
    expect(trash).toHaveLength(1)
    expect((await readdir(join(skillsDir, trash[0]))).sort()).toEqual(['.tmp-x', 'x.bak-1700000000000'])
  })
})

// ============================================================
// uninstallSkill 补充测试
// ============================================================
describe('uninstallSkill', () => {
  it('卸载已安装的技能', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'to-remove', '待删除')
    await installSkillsFromDirectory(agentDir, sourceDir)

    expect(existsSync(join(skillsDir, 'to-remove'))).toBe(true)

    await uninstallSkill(agentDir, 'to-remove')
    expect(existsSync(join(skillsDir, 'to-remove'))).toBe(false)
  })
  it('卸载不存在的技能抛错', async () => {
    await expect(
      uninstallSkill(agentDir, 'nonexistent-skill')
    ).rejects.toThrow('技能不存在')
  })

  it('卸载后从绑定中移除引用', async () => {
    // 安装技能
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'skill-x', '技能X')
    await installSkillsFromDirectory(agentDir, sourceDir)

    // 设置绑定
    await saveSkillBindings(agentDir, { 'novel-writer': ['skill-x'] })

    // 卸载技能
    await uninstallSkill(agentDir, 'skill-x')

    // 绑定应被清理（变为空数组）
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-writer']).toEqual([])
  })

  it('出厂种子同 id 技能可覆盖安装并卸载（无出厂保护语义）', async () => {
    // 模拟出厂种子：factory-seed 已随种子进入工作空间 skills（与自装技能同权）
    await writeSkill(skillsDir, 'factory-seed', '出厂技能', '出厂指令')
    const sourceDir = join(workDir, 'upgrade-source')
    await writeSkill(sourceDir, 'factory-seed', '升级技能', '升级指令')

    const result = await installSkillsFromDirectory(agentDir, sourceDir)
    expect(result.installed).toHaveLength(1)
    expect(result.skipped).toHaveLength(0)
    expect(await readFile(join(skillsDir, 'factory-seed', 'SKILL.md'), 'utf-8')).toBe('升级指令')

    // 出厂绑定 writer→factory-seed 经工作空间落盘引用后被卸载清理
    await saveSkillBindings(agentDir, { 'novel-writer': ['factory-seed'] })
    await uninstallSkill(agentDir, 'factory-seed')
    expect(existsSync(join(skillsDir, 'factory-seed'))).toBe(false)
    expect((await loadSkillBindings(agentDir))['novel-writer']).toEqual([])
  })
})

// ============================================================
// listSkillFiles 补充测试
// ============================================================
describe('listSkillFiles', () => {
  it('损坏的 skill.json 不阻止列出技能（readJson 返回默认值，回退到目录名作为 id）', async () => {
    const badDir = join(skillsDir, 'bad-skill')
    await mkdir(badDir, { recursive: true })
    await writeFile(join(badDir, 'skill.json'), 'corrupted {{{', 'utf-8')
    await writeFile(join(badDir, 'SKILL.md'), '指令', 'utf-8')

    // 同时安装一个有效技能
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'valid-skill', '有效')
    await installSkillsFromDirectory(agentDir, sourceDir)

    // readJson 解析失败返回默认值，readSkillFile 回退到目录名作为 id：两条均工作空间来源
    const skills = await listSkillFiles(agentDir)
    expect(skills).toHaveLength(2)
    expect(skills.every(s => s.source === 'workspace')).toBe(true)
  })

  it('缺少 SKILL.md 的条目被跳过', async () => {
    const badDir = join(skillsDir, 'no-instruction')
    await mkdir(badDir, { recursive: true })
    await writeFile(join(badDir, 'skill.json'), JSON.stringify({ id: 'no-instruction', name: '无指令', description: '缺少指令文件' }), 'utf-8')

    const skills = await listSkillFiles(agentDir)
    expect(skills.find(s => s.id === 'no-instruction')).toBeUndefined()
  })

  it('skills 目录不存在时返回空数组', async () => {
    await rm(skillsDir, { recursive: true, force: true })
    // 工作空间技能目录缺失按空处理（无其他来源可枚举）
    expect(await listSkillFiles(agentDir)).toEqual([])
  })

  it('跳过非目录的条目', async () => {
    await writeFile(join(skillsDir, 'readme.txt'), 'not a skill', 'utf-8')

    // beforeEach 每用例新建 skillsDir，此布置下仅 readme.txt 一个杂项条目：
    // 断言工作空间/全局来源整体为空，覆盖「以任意 id 形态安装非目录条目」的回归（id 去扩展名后为 'readme' 也能捕获）
    expect(await listSkillFiles(agentDir)).toHaveLength(0)
  })
})

// ============================================================
// resolveSkillsForAgent 补充测试
// ============================================================
describe('resolveSkillsForAgent', () => {
  it('绑定的技能 ID 不存在时跳过', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'real-skill', '真实技能')
    await installSkillsFromDirectory(agentDir, sourceDir)

    await saveSkillBindings(agentDir, { 'novel-writer': ['real-skill', 'nonexistent-skill'] })

    const skills = await resolveSkillsForAgent(agentDir, 'novel-writer')
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('real-skill')
  })

  it('传入 projectKind 时按技能领域过滤（跨领域技能不可见）', async () => {
    const sourceDir = join(workDir, 'source-kind')
    const writeKindSkill = async (id: string, projectKind: string, instruction: string) => {
      const dir = join(sourceDir, id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'skill.json'), JSON.stringify({ id, name: id, description: `${id} 描述`, version: '1.0.0', projectKind }), 'utf-8')
      await writeFile(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} 描述\nprojectKind: ${projectKind}\n---\n\n${instruction}`, 'utf-8')
    }
    await writeKindSkill('novel-skill', 'novel', '小说技能')
    await writeKindSkill('screenplay-skill', 'screenplay', '剧本技能')
    await installSkillsFromDirectory(agentDir, sourceDir)
    await saveSkillBindings(agentDir, { 'screenplay-writer': ['novel-skill', 'screenplay-skill'] })

    const skills = await resolveSkillsForAgent(agentDir, 'screenplay-writer', { projectKind: 'screenplay' })
    expect(skills.map(skill => skill.id)).toEqual(['screenplay-skill'])
  })

  it('通用技能（common）在小说与剧本领域都可见，跨领域技能仍不可见', async () => {
    const sourceDir = join(workDir, 'source-common')
    for (const [id, projectKind] of [['common-skill', 'common'], ['novel-only', 'novel'], ['screenplay-only', 'screenplay'], ['global-only', 'global']] as const) {
      const dir = join(sourceDir, id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'skill.json'), JSON.stringify({ id, name: id, description: `${id} 描述`, version: '1.0.0', projectKind }), 'utf-8')
      await writeFile(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} 描述\nprojectKind: ${projectKind}\n---\n\n${id} 指令`, 'utf-8')
    }
    await installSkillsFromDirectory(agentDir, sourceDir)
    await saveSkillBindings(agentDir, {
      'novel-writer': ['common-skill', 'novel-only', 'screenplay-only', 'global-only'],
      'screenplay-writer': ['common-skill', 'novel-only', 'screenplay-only', 'global-only'],
    })
    const novelSkills = await resolveSkillsForAgent(agentDir, 'novel-writer', { projectKind: 'novel' })
    expect(novelSkills.map(skill => skill.id).sort()).toEqual(['common-skill', 'novel-only'])
    const screenplaySkills = await resolveSkillsForAgent(agentDir, 'screenplay-writer', { projectKind: 'screenplay' })
    expect(screenplaySkills.map(skill => skill.id).sort()).toEqual(['common-skill', 'screenplay-only'])
    // 技能树/清单同样携带分类，供设置页四类展示
    const listed = await listSkillFiles(agentDir)
    expect(listed.find(skill => skill.id === 'common-skill')?.projectKind).toBe('common')
  })

  it('空绑定返回空数组', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'skill-1', '技能1')
    await installSkillsFromDirectory(agentDir, sourceDir)

    await saveSkillBindings(agentDir, { 'novel-writer': [] })

    const skills = await resolveSkillsForAgent(agentDir, 'novel-writer')
    expect(skills).toEqual([])
  })

  it('代理未配置绑定时返回空数组', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'skill-1', '技能1')
    await installSkillsFromDirectory(agentDir, sourceDir)

    const skills = await resolveSkillsForAgent(agentDir, 'novel-character')
    expect(skills).toEqual([])
  })

  it('general 走全集豁免：安装即自动可见（含第三方技能）', async () => {
    const sourceDir = join(workDir, 'source')
    await writeSkill(sourceDir, 'skill-a', '技能A')
    await writeSkill(sourceDir, 'skill-b', '技能B')
    await writeSkill(sourceDir, 'third-party', '第三方技能')
    await installSkillsFromDirectory(agentDir, sourceDir)
    await saveSkillBindings(agentDir, { 'novel-writer': ['skill-a'] })

    const skills = await resolveSkillsForAgent(agentDir, 'novel-general')
    expect(skills.map(s => s.id).sort()).toEqual(['skill-a', 'skill-b', 'third-party'])
  })
})

// ============================================================
// loadSkillBindings 补充测试
// ============================================================
describe('loadSkillBindings', () => {
  it('工作空间绑定文件缺失时自动恢复出厂默认', async () => {
    // 带默认值的设置项：agents/skill-bindings.json 未落盘 = 自动恢复出厂绑定（只读回退）
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings).toEqual({ 'novel-writer': ['factory-seed'] })
  })

  it('工作空间绑定文件优先于出厂默认', async () => {
    const agentsDir = join(agentDir, 'agents')
    await mkdir(agentsDir, { recursive: true })
    await writeFile(join(agentsDir, 'skill-bindings.json'), JSON.stringify({ bindings: { 'novel-character': ['custom'] } }), 'utf-8')

    // 全量文件不再与出厂合并：工作空间文件即真源
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings).toEqual({ 'novel-character': ['custom'] })
  })

  it('工作空间绑定文件损坏时自动恢复出厂默认', async () => {
    const agentsDir = join(agentDir, 'agents')
    await mkdir(agentsDir, { recursive: true })
    await writeFile(join(agentsDir, 'skill-bindings.json'), 'corrupted', 'utf-8')

    // 损坏全量文件自动恢复出厂默认，绑定不失控
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings).toEqual({ 'novel-writer': ['factory-seed'] })
  })

  it('绑定文件缺 bindings 键时自动恢复出厂默认', async () => {
    const agentsDir = join(agentDir, 'agents')
    await mkdir(agentsDir, { recursive: true })
    await writeFile(join(agentsDir, 'skill-bindings.json'), JSON.stringify({ notBindings: {} }), 'utf-8')

    const bindings = await loadSkillBindings(agentDir)
    expect(bindings).toEqual({ 'novel-writer': ['factory-seed'] })
  })
})

// ============================================================
// saveSkillBindings 补充测试
// ============================================================
describe('saveSkillBindings', () => {
  it('保存含中文的绑定', async () => {
    await saveSkillBindings(agentDir, { 'novel-writer': ['skill-中文'] })

    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-writer']).toEqual(['skill-中文'])
  })

  it('全量写入工作空间 skill-bindings.json（{bindings} 形状）', async () => {
    await saveSkillBindings(agentDir, { 'novel-writer': ['a'], 'novel-character': ['b'] })

    // 落盘位置 = 工作空间 agents/skill-bindings.json（全量文件，非差量）
    const raw = JSON.parse(await readFile(join(agentDir, 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(raw.bindings).toEqual({ 'novel-writer': ['a'], 'novel-character': ['b'] })
  })

  it('与出厂相等的绑定也全量落盘（无差量语义）', async () => {
    // factory-seed 与出厂条目一致：新契约下相等也写入工作空间全量文件，落盘后即为真源
    await saveSkillBindings(agentDir, { 'novel-writer': ['factory-seed'] })

    const bindingsPath = join(agentDir, 'agents', 'skill-bindings.json')
    expect(existsSync(bindingsPath)).toBe(true)
    const raw = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(raw.bindings).toEqual({ 'novel-writer': ['factory-seed'] })
  })

  it('保存空绑定对象全量清空工作空间文件（出厂绑定可整体解除）', async () => {
    await saveSkillBindings(agentDir, { 'novel-writer': ['custom'] })
    await saveSkillBindings(agentDir, {})

    // 空载荷 = 全部解绑：全量文件落盘为 {bindings:{}}，不再回退出厂
    const raw = JSON.parse(await readFile(join(agentDir, 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(raw.bindings).toEqual({})
    expect(await loadSkillBindings(agentDir)).toEqual({})
  })

  it('保存时 general 键被剥除（通用代理走全集豁免，文件不存其行）', async () => {
    await saveSkillBindings(agentDir, { 'novel-general': ['skill-a'] })
    await saveSkillBindings(agentDir, { 'novel-writer': ['skill-b'] })

    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-general']).toBeUndefined()
    expect(bindings['novel-writer']).toEqual(['skill-b'])
  })

  it('保存多个代理的绑定', async () => {
    await saveSkillBindings(agentDir, {
      'novel-writer': ['s1', 's2'],
      'novel-character': ['s3'],
      worldview: [],
    })

    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-writer']).toEqual(['s1', 's2'])
    expect(bindings['novel-character']).toEqual(['s3'])
    expect(bindings.worldview).toEqual([])
  })
})

// ============================================================
// SKILL.md frontmatter（通用技能格式，skill.json 清单可选）
// ============================================================
describe('frontmatter 元数据', () => {
  it('无 skill.json 的目录技能凭 frontmatter 提供 name/description，正文剥离围栏', async () => {
    const skillDir = join(skillsDir, 'portable-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 便携技能\ndescription: 跨软件通用格式\n---\n\n# 指令正文\n', 'utf-8')

    const skills = await listSkillFiles(agentDir)
    expect(skills).toHaveLength(1)
    expect(skills[0]).toMatchObject({ id: 'portable-skill', name: '便携技能', description: '跨软件通用格式', source: 'workspace' })
    // 注入系统提示词的 instruction 为剥离 frontmatter 后的正文（围栏元数据不重复入提示词）
    expect(skills[0].instruction).toBe('# 指令正文\n')
  })

  it('skill.json 字段优先于 frontmatter（清单为覆盖层）', async () => {
    const skillDir = join(skillsDir, 'both-meta')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: 'both-meta', name: '清单名', description: '清单描述', version: '2.0.0' }), 'utf-8')
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 前置名\ndescription: 前置描述\n---\n正文', 'utf-8')

    const [skill] = await listSkillFiles(agentDir)
    expect(skill.name).toBe('清单名')
    expect(skill.description).toBe('清单描述')
    expect(skill.version).toBe('2.0.0')
    expect(skill.instruction).toBe('正文')
  })

  it('skill.json 缺字段时回退 frontmatter 同名字段', async () => {
    const skillDir = join(skillsDir, 'partial-manifest')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: 'partial-manifest', name: '清单名' }), 'utf-8')
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 前置名\ndescription: 前置描述\nversion: 3.1.0\n---\n正文', 'utf-8')

    const [skill] = await listSkillFiles(agentDir)
    expect(skill.name).toBe('清单名')
    expect(skill.description).toBe('前置描述')
    expect(skill.version).toBe('3.1.0')
  })

  it('单文件 .md 形态同样解析 frontmatter', async () => {
    await writeFile(join(skillsDir, 'solo-fm.md'), '---\nname: 单文件技能\ndescription: 描述\n---\n指令', 'utf-8')

    const [skill] = await listSkillFiles(agentDir)
    expect(skill.id).toBe('solo-fm')
    expect(skill.name).toBe('单文件技能')
    expect(skill.description).toBe('描述')
    expect(skill.instruction).toBe('指令')
  })

  it('无 frontmatter 且无清单的目录技能仍可用（目录名兜底）', async () => {
    const skillDir = join(skillsDir, 'bare-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '# 裸技能\n正文', 'utf-8')

    const [skill] = await listSkillFiles(agentDir)
    expect(skill).toMatchObject({ id: 'bare-skill', name: 'bare-skill', description: '' })
    expect(skill.instruction).toBe('# 裸技能\n正文')
  })

  it('安装外部通用技能包（仅 SKILL.md + frontmatter）后元数据完整、绑定解析生效', async () => {
    const source = join(workDir, 'external-pack')
    const skillDir = join(source, 'imported-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 外部技能\ndescription: 来自其他软件\nauthor: someone\n---\n\n外部指令正文\n', 'utf-8')

    const result = await installSkillsFromDirectory(agentDir, source)
    expect(result.installed).toHaveLength(1)
    expect(result.installed[0]).toMatchObject({ id: 'imported-skill', name: '外部技能', description: '来自其他软件', author: 'someone' })

    // 安装后可正常绑定并被代理解析（frontmatter 技能与清单技能同权）
    await saveSkillBindings(agentDir, { 'novel-writer': ['imported-skill'] })
    const resolved = await resolveSkillsForAgent(agentDir, 'novel-writer')
    expect(resolved).toHaveLength(1)
    expect(resolved[0].instruction).toBe('外部指令正文\n')
  })

  it('出厂 defaults/skills 全部技能带 name/description frontmatter（跨软件可携带性门禁）', async () => {
    // 真源 defaults/skills：出厂技能包复制到其他软件（通用 Agent Skills 消费方）须自带元数据。
    // 技能最必须的元数据只有技能名与 description——两项都写在 frontmatter，清单可选。
    // name 恒为 kebab id（通用约定的技术标识），中文展示名另置 displayName
    const factoryDir = join(__dirname, '../../../defaults/skills')
    const ids = (await readdir(factoryDir)).filter(name => !name.startsWith('.'))
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) {
      const skillDir = join(factoryDir, id)
      if (!(await stat(skillDir)).isDirectory()) continue
      const raw = (await readFile(join(skillDir, 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n')
      expect(raw.startsWith('---\n'), `${id} SKILL.md 应以 frontmatter 围栏开头`).toBe(true)
      const close = raw.indexOf('\n---', 4)
      expect(close, `${id} frontmatter 应闭合`).toBeGreaterThan(0)
      const fm = raw.slice(4, close)
      expect(fm, `${id} frontmatter 应声明 kebab id 形态的 name`).toContain(`name: ${id}`)
      const descLine = fm.split('\n').find(line => line.startsWith('description:'))
      expect(descLine, `${id} frontmatter 应声明非空 description`).toBeTruthy()
      const descValue = descLine!.slice('description:'.length).trim()
      const unquoted = descValue.startsWith('"') ? JSON.parse(descValue) : descValue
      expect(unquoted.length, `${id} description 应非空`).toBeGreaterThan(0)
      // 中文展示名：非 ASCII 即可辨识，且不得与 kebab id 同形（否则 displayName 形同虚设）
      const displayLine = fm.split('\n').find(line => line.startsWith('displayName:'))
      expect(displayLine, `${id} frontmatter 应声明 displayName`).toBeTruthy()
      const display = displayLine!.slice('displayName:'.length).trim()
      expect(display, `${id} displayName 应非空`).not.toBe('')
      expect(display, `${id} displayName 应为中文展示名`).not.toBe(id)
    }
  })

  it('出厂技能的 displayName 生效：清单里的展示名由 frontmatter 提供', async () => {
    // readSkillFile 的展示名优先级 frontmatter displayName > name > 目录名
    const factoryDir = join(__dirname, '../../../defaults/skills')
    for (const id of await readdir(factoryDir)) {
      const skillDir = join(factoryDir, id)
      if (!(await stat(skillDir)).isDirectory()) continue
      const raw = (await readFile(join(skillDir, 'SKILL.md'), 'utf-8')).replaceAll('\r\n', '\n')
      const display = raw.split('\n').find(line => line.startsWith('displayName:'))!.slice('displayName:'.length).trim()
      await cp(skillDir, join(skillsDir, id), { recursive: true })
      const files = await listSkillFiles(agentDir)
      expect(files.find(skill => skill.id === id)?.name, `${id} 展示名应取 frontmatter displayName`).toBe(display)
      await rm(join(skillsDir, id), { recursive: true, force: true })
    }
  })

  it('出厂 skill.json 只承载 frontmatter 表达不了的字段（scripts / tools）', async () => {
    // 清单最小化门禁：id/name/description/version/author 一律在 frontmatter，清单里出现即为冗余双写
    const factoryDir = join(__dirname, '../../../defaults/skills')
    const ids = (await readdir(factoryDir)).filter(name => !name.startsWith('.'))
    for (const id of ids) {
      const manifestPath = join(factoryDir, id, 'skill.json')
      if (!existsSync(manifestPath)) continue
      const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>
      const redundant = ['id', 'name', 'description', 'version', 'author'].filter(key => key in manifest)
      expect(redundant, `${id} skill.json 不应重复 frontmatter 字段`).toEqual([])
    }
  })
})

// ============================================================
// 技能目录树 / 只读文件读取 / 对话创建（设置页与对话入口的数据面）
// ============================================================
describe('listSkillTree / readSkillFileText / createSkill', () => {
  it('目录树：目录节点递归展开、文件带体量与文本标记；空目录返回空树', async () => {
    await writeSkill(skillsDir, 'tree-root')
    await mkdir(join(skillsDir, 'tree-root', 'references'), { recursive: true })
    await writeFile(join(skillsDir, 'tree-root', 'references', 'a.md'), '参考 A', 'utf-8')
    await writeFile(join(skillsDir, 'tree-root', 'logo.png'), Buffer.from([0x89, 0x50]))
    await writeSingleFileSkill(skillsDir, 'tree-legacy.md', '---\nname: tree-legacy\n---\n正文')

    const snapshot = await listSkillTree(agentDir)
    const root = snapshot.skills.find(node => node.key === 'tree-root')
    expect(root?.kind).toBe('skill')
    const dirNode = root?.children?.find(child => child.kind === 'dir')
    expect(dirNode?.path).toBe('tree-root/references')
    expect(dirNode?.children?.[0]?.path).toBe('tree-root/references/a.md')
    const png = root?.children?.find(child => child.path === 'tree-root/logo.png')
    expect(png).toMatchObject({ text: false })
    expect(png?.size).toBeGreaterThan(0)
    // 单文件技能（<id>.md）根节点自身即文件
    expect(snapshot.skills.find(node => node.key === 'tree-legacy')).toMatchObject({ kind: 'file', text: true })
    expect(snapshot.truncated).toBe(false)
  })

  it('清单 id 与目录名不同：目录树按实际目录展开，只读读取兼容实际目录与清单 id 前缀', async () => {
    const actualDir = join(skillsDir, 'actual-dir')
    await mkdir(join(actualDir, 'references'), { recursive: true })
    await writeFile(join(actualDir, 'skill.json'), JSON.stringify({ id: 'manifest-id', name: '清单技能', description: '描述' }), 'utf-8')
    await writeFile(join(actualDir, 'SKILL.md'), '正文', 'utf-8')
    await writeFile(join(actualDir, 'references', 'note.md'), '备注', 'utf-8')

    const snapshot = await listSkillTree(agentDir)
    const root = snapshot.skills.find(node => node.key === 'manifest-id')
    expect(root).toMatchObject({ kind: 'skill', path: 'actual-dir' })
    expect(root?.children?.find(child => child.kind === 'dir')?.children?.[0]?.path).toBe('actual-dir/references/note.md')

    await expect(readSkillFileText(agentDir, 'manifest-id', 'actual-dir/references/note.md')).resolves.toBe('备注')
    await expect(readSkillFileText(agentDir, 'manifest-id', 'manifest-id/references/note.md')).resolves.toBe('备注')
    await expect(readSkillFileText(agentDir, 'manifest-id', 'references/note.md')).resolves.toBe('备注')
    await expect(readSkillFileText(agentDir, 'manifest-id', 'actual-dir')).rejects.toThrow()
  })

  it('技能目录不存在时树回空（枚举失败不等于整页失败）', async () => {
    await rm(skillsDir, { recursive: true, force: true })
    await expect(listSkillTree(agentDir)).resolves.toEqual({ skills: [], truncated: false })
  })

  it('只读读取：超限文件按上限拒绝（不把大文件整读进渲染进程）', async () => {
    await writeSkill(skillsDir, 'big-skill')
    const { C } = await import('../../../src/shared/app-config')
    const maxBytes = C().skills.browser.maxFileBytes
    await writeFile(join(skillsDir, 'big-skill', 'huge.md'), 'x'.repeat(maxBytes + 1), 'utf-8')
    await expect(readSkillFileText(agentDir, 'big-skill', 'big-skill/huge.md')).rejects.toThrow('文件超过预览上限')
  })

  it('createSkill：落标准包（frontmatter + 清单）并可绑定；超限正文与重复 id 拒绝', async () => {
    const { C } = await import('../../../src/shared/app-config')
    const created = await createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'new-skill',
      name: '新技能',
      description: '描述',
      content: '正文内容',
      bindAgentIds: ['novel-writer'],
    })
    expect(created).toMatchObject({ id: 'new-skill', boundAgents: ['novel-writer'] })
    const skillMd = await readFile(join(skillsDir, 'new-skill', 'SKILL.md'), 'utf-8')
    expect(skillMd).toContain('name: "new-skill"')
    expect(skillMd).toContain('displayName: "新技能"')
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-writer']).toContain('new-skill')

    await expect(createSkill(agentDir, { projectKind: 'novel', id: 'new-skill', description: '重复', content: '再来一份' })).rejects.toThrow('已存在')
    await expect(createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'too-long',
      description: '超限',
      content: 'x'.repeat(C().skills.create.maxContentChars + 1),
    })).rejects.toThrow('字符上限')
    await expect(createSkill(agentDir, { projectKind: 'novel', id: 'Not-Kebab', description: '非法 id', content: '正文' })).rejects.toThrow('技能 ID 无效')
    await expect(createSkill(agentDir, { projectKind: 'novel', id: 'empty-body', description: '空正文', content: '   ' })).rejects.toThrow('技能正文不能为空')
    await expect(createSkill(agentDir, { projectKind: 'novel', id: 'no-description', content: '正文' })).rejects.toThrow('技能描述不能为空')
    await expect(createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'custom-bind',
      description: '自定义代理绑定',
      content: '正文',
      bindAgentIds: ['custom-agent'],
    })).rejects.toThrow('自定义代理')
    // 跨领域绑定在落盘前拒绝：不建目录、不写幽灵绑定
    await expect(createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'cross-bind',
      description: '跨领域绑定',
      content: '正文',
      bindAgentIds: ['screenplay-writer'],
    })).rejects.toThrow('不属于同一领域')
    expect(existsSync(join(skillsDir, 'cross-bind'))).toBe(false)
    expect((await loadSkillBindings(agentDir))['screenplay-writer'] ?? []).not.toContain('cross-bind')
  })

  it('projectKind 声明非法：frontmatter 非法整条跳过并留痕；skill.json 非法忽略并回落有效 frontmatter', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await mkdir(join(skillsDir, 'bad-kind'), { recursive: true })
      await writeFile(join(skillsDir, 'bad-kind', 'SKILL.md'), '---\nname: bad-kind\nprojectKind: scrnplay\ndescription: 拼错\n---\n正文', 'utf-8')
      await mkdir(join(skillsDir, 'manifest-bad'), { recursive: true })
      await writeFile(join(skillsDir, 'manifest-bad', 'SKILL.md'), '---\nname: manifest-bad\nprojectKind: screenplay\ndescription: 有效\n---\n正文', 'utf-8')
      await writeFile(join(skillsDir, 'manifest-bad', 'skill.json'), JSON.stringify({ id: 'manifest-bad', name: '清单', description: 'd', projectKind: '剧本' }), 'utf-8')

      const skills = await listSkillFiles(agentDir)
      expect(skills.map(skill => skill.id)).toEqual(['manifest-bad'])
      expect(skills[0].projectKind).toBe('screenplay')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('bad-kind'))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('manifest-bad'))
    } finally {
      warn.mockRestore()
    }
  })

  it('createSkill 多文件结构：references 与 scripts 一并落盘，脚本自动写进 skill.json 声明', async () => {
    const created = await createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'multi-skill',
      name: '多文件技能',
      description: '带参考与脚本',
      content: '先读 references/清单.md，再运行 scripts/token.mjs。',
      files: [
        { path: 'references/清单.md', content: '# 清单\n\n- 第一项\n' },
        { path: 'scripts/token.mjs', content: "console.log('TOKEN')\n" },
      ],
      bindAgentIds: ['novel-writer'],
    })
    expect(created).toMatchObject({ id: 'multi-skill', boundAgents: ['novel-writer'] })
    expect(await readFile(join(skillsDir, 'multi-skill', 'references', '清单.md'), 'utf-8')).toContain('第一项')
    expect(await readFile(join(skillsDir, 'multi-skill', 'scripts', 'token.mjs'), 'utf-8')).toContain('TOKEN')
    const manifest = JSON.parse(await readFile(join(skillsDir, 'multi-skill', 'skill.json'), 'utf-8')) as {
      scripts?: Array<{ path: string }>
    }
    expect(manifest.scripts).toEqual([{ path: 'scripts/token.mjs' }])
    // 技能枚举能读回脚本声明（run_skill_script 的 fail-closed 前置）
    const listed = (await listSkillFiles(agentDir)).find(skill => skill.id === 'multi-skill')
    expect(listed?.scripts).toEqual([{ path: 'scripts/token.mjs' }])
    expect(listed?.name).toBe('多文件技能')
  })

  it('createSkill 多文件结构：文件条目形态/Windows 保留字符/尾点/单文件与合计体量逐项拒绝', async () => {
    const { C: readConstants } = await import('../../../src/shared/app-config')
    const limit = readConstants().skills.create
    const base = { projectKind: 'novel' as const, id: 'multi-invalid', description: '多文件校验', content: '正文' }
    await expect(createSkill(agentDir, { ...base, files: [null as never] }))
      .rejects.toThrow('技能附加文件必须是 { path, content } 形态')
    await expect(createSkill(agentDir, { ...base, files: [{ path: 'references/a<b.md', content: 'x' }] }))
      .rejects.toThrow('技能文件路径包含非法字符')
    await expect(createSkill(agentDir, { ...base, files: [{ path: 'references/a.', content: 'x' }] }))
      .rejects.toThrow('技能文件路径不能以点或空格结尾')
    await expect(createSkill(agentDir, {
      ...base,
      files: [{ path: 'references/big.md', content: 'x'.repeat(limit.maxFileChars + 1) }],
    })).rejects.toThrow('字符上限')
    await expect(createSkill(agentDir, {
      ...base,
      files: [
        { path: 'references/a.md', content: 'x'.repeat(limit.maxFileChars) },
        { path: 'references/b.md', content: 'x'.repeat(limit.maxFileChars) },
        { path: 'references/c.md', content: 'x'.repeat(limit.maxFileChars) },
        { path: 'references/d.md', content: 'x' },
      ],
    })).rejects.toThrow('合计超过')
    expect(existsSync(join(skillsDir, 'multi-invalid'))).toBe(false)
  })

  it('createSkill 脚本声明按自然序排列；落盘中途失败整体回滚（不留半个技能包）', async () => {
    const created = await createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'multi-scripts',
      description: '脚本声明排序',
      content: '按脚本清单执行。',
      files: [
        { path: 'scripts/10-second.mjs', content: 'console.log(2)\n' },
        { path: 'scripts/2-first.mjs', content: 'console.log(1)\n' },
      ],
    })
    expect(created.id).toBe('multi-scripts')
    const manifest = JSON.parse(await readFile(join(skillsDir, 'multi-scripts', 'skill.json'), 'utf-8')) as {
      scripts?: Array<{ path: string }>
    }
    expect(manifest.scripts?.map(item => item.path)).toEqual(['scripts/2-first.mjs', 'scripts/10-second.mjs'])

    // 冲突路径：先把 `conflict` 写成文件，再要求把它当目录写入 → mkdir 失败触发整体回滚
    await expect(createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'multi-rollback',
      description: '回滚验证',
      content: '回滚验证。',
      files: [
        { path: 'conflict', content: 'file' },
        { path: 'conflict/child.md', content: 'child' },
      ],
    })).rejects.toBeTruthy()
    expect(existsSync(join(skillsDir, 'multi-rollback'))).toBe(false)

    // 绑定落盘失败（skill-bindings.json 被目录占位写入失败）：目录整体回滚，不留无绑定半成品
    const bindingsPath = join(agentDir, 'agents', 'skill-bindings.json')
    await mkdir(bindingsPath, { recursive: true })
    await expect(createSkill(agentDir, {
      projectKind: 'novel' as const,
      id: 'multi-bind-fail',
      description: '绑定失败回滚',
      content: '正文',
      bindAgentIds: ['novel-writer'],
    })).rejects.toBeTruthy()
    expect(existsSync(join(skillsDir, 'multi-bind-fail'))).toBe(false)
    await rm(bindingsPath, { recursive: true, force: true })
  })

  it('createSkill 多文件结构：越界/保留名/重复/超限整包拒绝且不留半成品目录', async () => {
    const base = { projectKind: 'novel' as const, id: 'multi-bad', description: '多文件拒绝', content: '正文' }
    await expect(createSkill(agentDir, { ...base, files: [{ path: '../escape.md', content: 'x' }] }))
      .rejects.toThrow('技能文件路径无效')
    await expect(createSkill(agentDir, { ...base, files: [{ path: 'SKILL.md', content: 'x' }] }))
      .rejects.toThrow('由宿主生成')
    await expect(createSkill(agentDir, {
      ...base,
      files: [{ path: 'references/a.md', content: 'x' }, { path: 'references\\A.md', content: 'y' }],
    })).rejects.toThrow('技能文件重复')
    const { C: readConstants } = await import('../../../src/shared/app-config')
    await expect(createSkill(agentDir, {
      ...base,
      files: Array.from({ length: readConstants().skills.create.maxFiles + 1 }, (_, index) => ({
        path: `references/${index}.md`, content: 'x',
      })),
    })).rejects.toThrow('数量超过上限')
    expect(existsSync(join(skillsDir, 'multi-bad'))).toBe(false)
  })
})
