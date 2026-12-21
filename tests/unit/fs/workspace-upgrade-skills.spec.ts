/**
 * 软件升级后旧工作空间的新版交付验证（用户需求：旧工作空间里保留的老技能/老绑定
 * 不得阻止新版本技能与工具生效）：
 * - 旧版本种子标记（appVersion 落后 / 缺 skillBundleDigest）触发过期出厂技能按摘要整包覆盖；
 * - 改名/退役的旧技能目录与绑定被回收，用户自装技能不受影响；
 * - 旧工具矩阵里已退役的工具名从工作空间副本摘除，新工具名（script / 统一图像工具）补齐授权；
 * - 种子标记推进到当前版本与当前技能包集合摘要。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

import { seedWorkspaceDefaults, seedMarkerPath } from '../../../src/main/fs/workspace-seed.js'
import {
  listBundledSkills,
  resolveBundledDefaultsDir,
  readBundledToolBindings,
  readBundledSkillBindings,
} from '../../../src/main/fs/builtin-defaults.js'
import { resolveAppVersion } from '../../../src/main/app-version.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup.js'

interface Marker {
  seededAt: string
  seededSkills: string[]
  seededSkillDigests?: Record<string, string>
  skillBundleDigest?: string
  appVersion?: string
  seededTools?: Record<string, string[]>
}

let workspaceRoot = ''
let inkmindDir = ''
const markerPath = () => seedMarkerPath(inkmindDir)
const readMarker = async (): Promise<Marker> => JSON.parse(await readFile(markerPath(), 'utf-8')) as Marker
const writeMarker = async (marker: Marker): Promise<void> => {
  await writeFile(markerPath(), JSON.stringify(marker, null, 2), 'utf-8')
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-upgrade-skills-'))
  inkmindDir = join(workspaceRoot, '.inkmind')
  await mkdir(inkmindDir, { recursive: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(workspaceRoot)
})

describe('软件升级后的旧工作空间交付', () => {
  it('旧版本技能被新版整包覆盖，新技能与绑定补齐，用户自装技能保留', async () => {
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const skillId = 'write-script'
    const target = join(inkmindDir, C().paths.skillsDir, skillId, 'SKILL.md')
    const bundled = await listBundledSkills()
    const bundledSkill = bundled.find(skill => skill.id === skillId)!
    const newBundleContent = await readFile(join(bundledSkill.dir, 'SKILL.md'), 'utf-8')

    // 模拟旧版本工作空间：技能内容过时、标记为旧版本且无集合摘要
    await writeFile(target, '# 旧版老技能内容（仍能被加载）', 'utf-8')
    const marker = await readMarker()
    marker.appVersion = '1.2.0'
    delete marker.skillBundleDigest
    marker.seededSkillDigests = { ...(marker.seededSkillDigests ?? {}), [skillId]: '0'.repeat(64) }
    await writeMarker(marker)

    // 用户自装技能：不在出厂清单里，升级不得误删或覆盖
    const userSkillDir = join(inkmindDir, C().paths.skillsDir, 'my-own-skill')
    await mkdir(userSkillDir, { recursive: true })
    await writeFile(join(userSkillDir, 'SKILL.md'), '用户自己的技能', 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(await readFile(target, 'utf-8')).toBe(newBundleContent)
    expect(existsSync(join(userSkillDir, 'SKILL.md'))).toBe(true)
    const after = await readMarker()
    expect(after.appVersion).toBe(resolveAppVersion())
    expect(typeof after.skillBundleDigest).toBe('string')
  })

  it('旧版本工作空间缺少集合摘要时，同版本号也会重新比对并更新过时技能', async () => {
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const skillId = 'write-body'
    const target = join(inkmindDir, C().paths.skillsDir, skillId, 'SKILL.md')
    const bundledSkill = (await listBundledSkills()).find(skill => skill.id === skillId)!
    const newBundleContent = await readFile(join(bundledSkill.dir, 'SKILL.md'), 'utf-8')
    await writeFile(target, '# 过期正文技能', 'utf-8')
    const marker = await readMarker()
    delete marker.skillBundleDigest
    marker.seededSkillDigests = { ...(marker.seededSkillDigests ?? {}), [skillId]: 'stale-digest' }
    await writeMarker(marker)

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(await readFile(target, 'utf-8')).toBe(newBundleContent)
    expect((await readMarker()).skillBundleDigest).toBeTypeOf('string')
  })

  it('退役的旧出厂技能目录与绑定回收；旧工具绑定摘除并补齐新工具授权', async () => {
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const bundledBindings = await readBundledToolBindings()
    const marker = await readMarker()
    const retiredSkill = 'legacy-retired-skill'
    const retiredDir = join(inkmindDir, C().paths.skillsDir, retiredSkill)
    await mkdir(retiredDir, { recursive: true })
    await writeFile(join(retiredDir, 'SKILL.md'), '# 旧技能', 'utf-8')
    marker.seededSkills = [...marker.seededSkills, retiredSkill]
    marker.seededSkillDigests = { ...(marker.seededSkillDigests ?? {}), [retiredSkill]: 'deadbeef' }
    // 旧版种子标记记录的工具矩阵：含已退役的 script_write / edit_image，且不含新工具 script / generate_image
    const oldLedger: Record<string, string[]> = {}
    for (const [agentId, tools] of Object.entries(bundledBindings)) {
      oldLedger[agentId] = tools.map(tool => tool === 'script' ? 'chapter_write' : tool)
    }
    oldLedger['novel-general'] = [...(oldLedger['novel-general'] ?? []).filter(tool => tool !== 'script'), 'script_write', 'edit_image']
    marker.seededTools = oldLedger
    await writeMarker(marker)
    // 工作空间旧工具副本：general 带退役旧名、缺新名 script
    const toolBindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile)
    const workspaceMatrix = JSON.parse(await readFile(toolBindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    workspaceMatrix.bindings['novel-general'] = [
      ...workspaceMatrix.bindings['novel-general'].filter(tool => tool !== 'script'),
      'script_write',
      'edit_image',
      'mcp__custom__keep_me',
    ]
    await writeFile(toolBindingsPath, JSON.stringify(workspaceMatrix, null, 2), 'utf-8')
    // 技能绑定里残留退役技能条目
    const skillBindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    const skillBindings = JSON.parse(await readFile(skillBindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    skillBindings.bindings['novel-writer'] = [...(skillBindings.bindings['novel-writer'] ?? []), retiredSkill]
    await writeFile(skillBindingsPath, JSON.stringify(skillBindings, null, 2), 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 退役技能：目录删除、绑定摘除
    expect(existsSync(retiredDir)).toBe(false)
    const afterSkillBindings = JSON.parse(await readFile(skillBindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(Object.values(afterSkillBindings.bindings).flat()).not.toContain(retiredSkill)
    // 旧工具名从工作空间绑定摘除，新工具名按新出厂矩阵补齐；用户追加的 MCP 条目原样保留
    const afterMatrix = JSON.parse(await readFile(toolBindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    const general = afterMatrix.bindings['novel-general']!
    expect(general).not.toContain('script_write')
    expect(general).not.toContain('edit_image')
    expect(general).toEqual(expect.arrayContaining(bundledBindings['novel-general']!))
    expect(general).toContain('mcp__custom__keep_me')
    expect(afterMatrix.bindings['screenplay-writer']).toEqual(expect.arrayContaining(['script']))
    // 台账推进到新出厂快照
    const afterMarker = await readMarker()
    expect(afterMarker.seededTools).toEqual(bundledBindings)
    // 验证默认技能绑定特性仍可用：新交付/已有技能绑定文件未损坏
    const factorySkillBindings = await readBundledSkillBindings()
    expect(factorySkillBindings['screenplay-writer']).toContain('write-script')
    expect(factorySkillBindings['novel-writer']).toContain('write-body')
  })

  it('退役技能回收时自定义代理引用清理失败：留痕保留种子清单待下次启动重试，不阻断启动', async () => {
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const retiredSkill = 'legacy-custom-cleanup-fail'
    const retiredDir = join(inkmindDir, C().paths.skillsDir, retiredSkill)
    await mkdir(retiredDir, { recursive: true })
    await writeFile(join(retiredDir, 'SKILL.md'), '# 旧技能', 'utf-8')
    const marker = await readMarker()
    marker.seededSkills = [...marker.seededSkills, retiredSkill]
    marker.seededSkillDigests = { ...(marker.seededSkillDigests ?? {}), [retiredSkill]: 'deadbeef' }
    await writeMarker(marker)
    // 自定义代理注册表损坏 → 摘除技能引用时读取失败进入降级告警
    const customAgentsPath = join(inkmindDir, C().paths.agentDir, C().paths.customAgentsFile)
    await writeFile(customAgentsPath, '{bad', 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(existsSync(retiredDir)).toBe(false)
    expect(vi.mocked(console.warn).mock.calls.some(call => String(call[0]).includes('已下线技能引用清理失败'))).toBe(true)
    // 引用清理失败：种子清单与摘要台账保留该 ID，下次启动（损坏文件修复后）重试
    expect((await readMarker()).seededSkills).toContain(retiredSkill)

    await writeFile(customAgentsPath, JSON.stringify({ agents: [] }, null, 2), 'utf-8')
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect((await readMarker()).seededSkills).not.toContain(retiredSkill)
  })

  it('默认捆绑目录中已不再出现已退役的旧工具/技能名，避免新包再次带出老契约', async () => {
    const defaultsDir = resolveBundledDefaultsDir()
    const skillMd = readFileSync(join(defaultsDir, 'skills', 'write-script', 'SKILL.md'), 'utf-8')
    expect(skillMd).not.toContain('script_write')
    expect(skillMd).not.toContain('script_patch')
    expect(skillMd).not.toContain('script_inspect')
    expect(skillMd).toContain('`script`（action=write）')
  })
})
