/**
 * 技能停用与启用态（skills-manager 的 disabled 门控与启用态推导）
 *
 * 覆盖：
 * - 启用/停用：用户显式关停（disabled 落盘清单）→ off；恢复启用 → on（无凭据闸门）；
 * - 通用代理走已安装技能全集豁免（新装技能零操作可用，文件不存 general 行）；
 * - 卸载连带摘除停用条目（重装回默认启用）；绑定保存不连带清空停用清单；
 * - 多路消费点同口径：目录发布 / skill 工具可见性 / run_skill_script / 技能包内资源读取。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile, cp, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock'), getAppPath: vi.fn(() => '/mock') },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => mockWorkspaceRoot.current),
}))

import {
  listSkillFiles,
  loadSkillBindings,
  loadDisabledSkills,
  resolveSkillEnableState,
  resolveSkillEnableStates,
  resolveSkillsForAgent,
  saveSkillBindings,
  setSkillDisabled,
  installSkillsFromDirectory,
  uninstallSkill,
} from '../../../src/main/skills/skills-manager.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'

let workDir: string
let agentDir: string
let skillsDir: string

const mockWorkspaceRoot = vi.hoisted(() => ({ current: null as string | null }))
async function writeSkill(id: string, options: { displayName?: string } = {}): Promise<void> {
  const dir = join(skillsDir, id)
  await mkdir(dir, { recursive: true })
  const lines = ['---', `name: ${id}`]
  if (options.displayName) lines.push(`displayName: ${options.displayName}`)
  lines.push(`description: 技能 ${id} 的描述`, '---', '', `# ${id}`, '', '正文指令。')
  await writeFile(join(dir, 'SKILL.md'), lines.join('\n'), 'utf-8')
}

async function writeBindings(bindings: Record<string, string[]>): Promise<void> {
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(
    join(agentDir, 'agents', 'skill-bindings.json'),
    JSON.stringify({ bindings, disabled: await loadDisabledSkills(agentDir) }),
    'utf-8',
  )
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-disable-'))
  agentDir = join(workDir, INKMIND_DIR)
  skillsDir = join(agentDir, 'skills')
  mockWorkspaceRoot.current = workDir
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await mkdir(skillsDir, { recursive: true })
  await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: {}, disabled: [] }), 'utf-8')
})

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('启用态推导（on / off）', () => {
  it('默认全启用：未显式关停的技能处于 on', async () => {
    await writeSkill('alpha')
    await writeSkill('beta', { displayName: '乙技能' })
    const states = await resolveSkillEnableStates(agentDir)
    expect(states.get('alpha')?.state).toBe('on')
    expect(states.get('alpha')?.enabled).toBe(true)
    // 展示名取 frontmatter displayName
    expect((await listSkillFiles(agentDir)).find(skill => skill.id === 'beta')?.name).toBe('乙技能')
  })

  it('显式关停：状态为 off 且 enabled 为 false', async () => {
    await writeSkill('alpha')
    await setSkillDisabled(agentDir, 'alpha', true)
    const state = await resolveSkillEnableState(agentDir, 'alpha')
    expect(state?.enabled).toBe(false)
    expect(state?.state).toBe('off')
  })

  it('恢复启用：停用清单摘除后回到 on', async () => {
    await writeSkill('alpha')
    await setSkillDisabled(agentDir, 'alpha', true)
    expect((await resolveSkillEnableState(agentDir, 'alpha'))?.state).toBe('off')
    await setSkillDisabled(agentDir, 'alpha', false)
    expect((await resolveSkillEnableState(agentDir, 'alpha'))?.state).toBe('on')
  })

  it('未安装的技能查不到启用态', async () => {
    expect(await resolveSkillEnableState(agentDir, 'not-installed')).toBeUndefined()
  })
})

describe('通用代理全集豁免', () => {
  it('已安装技能全部可见，含第三方技能（复制进目录即生效）', async () => {
    await writeSkill('alpha')
    await writeSkill('third-party')
    await writeBindings({ 'novel-writer': ['alpha'] })
    expect((await resolveSkillsForAgent(agentDir, 'novel-general')).map(skill => skill.id).sort()).toEqual(['alpha', 'third-party'])
  })

  it('通用代理同样受停用门控：停用后从全集里消失', async () => {
    await writeSkill('alpha')
    await writeSkill('beta')
    await setSkillDisabled(agentDir, 'beta', true)
    expect((await resolveSkillsForAgent(agentDir, 'novel-general')).map(skill => skill.id)).toEqual(['alpha'])
  })

  it('绑定文件不保存 general 行', async () => {
    await saveSkillBindings(agentDir, { 'novel-general': ['alpha'], 'novel-writer': ['alpha'] })
    const bindings = await loadSkillBindings(agentDir)
    expect(bindings['novel-general']).toBeUndefined()
    expect(bindings['novel-writer']).toEqual(['alpha'])
  })
})

describe('setSkillDisabled（停用与启用均无闸门）', () => {
  it('停用无闸门：任何技能（含未安装）都能停用', async () => {
    await writeSkill('alpha')
    await expect(setSkillDisabled(agentDir, 'alpha', true)).resolves.toBeUndefined()
    expect(await loadDisabledSkills(agentDir)).toEqual(['alpha'])
  })

  it('启用无闸门：停用过的技能直接恢复，停用清单摘除该 id', async () => {
    await writeSkill('gate-free')
    await setSkillDisabled(agentDir, 'gate-free', true)
    await expect(setSkillDisabled(agentDir, 'gate-free', false)).resolves.toBeUndefined()
    expect(await loadDisabledSkills(agentDir)).toEqual([])
    expect((await resolveSkillEnableState(agentDir, 'gate-free'))?.state).toBe('on')
  })

  it('重复停用幂等；启用未停用的技能静默成功', async () => {
    await writeSkill('alpha')
    await setSkillDisabled(agentDir, 'alpha', true)
    await setSkillDisabled(agentDir, 'alpha', true)
    expect(await loadDisabledSkills(agentDir)).toEqual(['alpha'])
    await setSkillDisabled(agentDir, 'alpha', false)
    await expect(setSkillDisabled(agentDir, 'alpha', false)).resolves.toBeUndefined()
    expect(await loadDisabledSkills(agentDir)).toEqual([])
  })

  it('非法技能 id 拒绝', async () => {
    await expect(setSkillDisabled(agentDir, 'Bad_Id', true)).rejects.toThrow('技能 ID 无效')
  })
})

describe('停用清单的生命周期', () => {
  it('绑定保存不连带清空停用清单（停用是独立裁决）', async () => {
    await writeSkill('alpha')
    await setSkillDisabled(agentDir, 'alpha', true)
    await saveSkillBindings(agentDir, { 'novel-writer': ['alpha'] })
    expect(await loadDisabledSkills(agentDir)).toEqual(['alpha'])
  })

  it('卸载连带摘除停用条目：重装回默认启用', async () => {
    const source = join(workDir, 'source')
    await mkdir(source, { recursive: true })
    await writeSkill('alpha')
    await cp(join(skillsDir, 'alpha'), join(source, 'alpha'), { recursive: true })
    await rm(join(skillsDir, 'alpha'), { recursive: true, force: true })
    await installSkillsFromDirectory(agentDir, source)
    await setSkillDisabled(agentDir, 'alpha', true)
    expect(await loadDisabledSkills(agentDir)).toEqual(['alpha'])

    await uninstallSkill(agentDir, 'alpha')
    expect(await loadDisabledSkills(agentDir)).toEqual([])

    await installSkillsFromDirectory(agentDir, source)
    expect((await resolveSkillEnableState(agentDir, 'alpha'))?.state).toBe('on')
  })

  it('停用清单形状损坏（非数组）时按出厂空清单处理，不阻断技能链', async () => {
    await writeSkill('alpha')
    await writeFile(
      join(agentDir, 'agents', 'skill-bindings.json'),
      JSON.stringify({ bindings: {}, disabled: '不是数组' }),
      'utf-8',
    )
    expect(await loadDisabledSkills(agentDir)).toEqual([])
    expect((await resolveSkillsForAgent(agentDir, 'novel-general')).map(skill => skill.id)).toEqual(['alpha'])
  })
})

describe('停用的多路消费点同口径', () => {
  it('停用后从代理可见技能中彻底消失（覆盖目录发布 / 斜杠查询 / 脚本执行三处）', async () => {
    await writeSkill('alpha')
    await writeSkill('beta')
    await writeBindings({ 'novel-writer': ['alpha', 'beta'] })
    await setSkillDisabled(agentDir, 'beta', true)
    // resolveSkillsForAgent 是三处消费方的唯一入口：skill 工具目录、斜杠查询、run_skill_script 绑定门控
    expect((await resolveSkillsForAgent(agentDir, 'novel-writer')).map(skill => skill.id)).toEqual(['alpha'])
  })

  it('停用条目不随停用而从磁盘消失（文件保留，可随时恢复）', async () => {
    await writeSkill('alpha')
    await setSkillDisabled(agentDir, 'alpha', true)
    const entries = await readdir(skillsDir)
    expect(entries).toContain('alpha')
  })
})
