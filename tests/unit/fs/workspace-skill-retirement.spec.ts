/**
 * 出厂技能下线回收（workspace-seed.ts 的 retireFactorySkills / pruneBindingsForRetiredSkills）。
 *
 * 背景：出厂技能改名（humanize-flavor 等旧 ID）或退役（云端技能 jiang-de-kuai / zhuque-detect
 * 移入内置 MCP 服务）后，旧 ID 已不在捆绑目录里。
 * 增量交付此前只做「新增」与「内容更新」两个方向，旧目录因此永久残留在工作空间，
 * skill-bindings.json 的绑定与种子标记台账也一并留着——代理侧同时看到新旧两个技能。
 *
 * 本组用例用真实捆绑 defaults 起一轮首种子，再手工制造「标记登记了某个已不在捆绑清单里的 ID」
 * 的升级场景，断言三个方向的收敛与「用户自装技能不误删」这条边界。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()), getAppPath: () => { throw new Error('electron app 在单测中不可用') } },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

// json-ops 定向 mock：只让「写绑定文件」这一条路径失败，其余写盘走真实实现。
// 回收的写盘失败必须留痕并放行（技能目录已删，绑定条目下次启动再摘），不能中断启动。
import type * as JsonOps from '../../../src/main/fs/json-ops'
const jsonOpsReal = vi.hoisted(() => ({ ref: null as unknown as typeof import('../../../src/main/fs/json-ops') }))
const { mockWriteJson } = vi.hoisted(() => ({ mockWriteJson: vi.fn() }))
vi.mock('../../../src/main/fs/json-ops', async (importOriginal) => {
  const mod = await importOriginal<typeof JsonOps>()
  jsonOpsReal.ref = mod
  mockWriteJson.mockImplementation((filePath: string, data: unknown) => mod.writeJson(filePath, data))
  return { ...mod, writeJson: mockWriteJson }
})

import { seedWorkspaceDefaults, seedMarkerPath } from '../../../src/main/fs/workspace-seed'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

/** 模拟「出厂已下线的技能」：ID 合法但捆绑目录里不存在（改名/合并/退役的终态） */
const RETIRED_ID = 'retired-skill-xyz'
/** 用户自装技能：不在 bundled、也不在 seededSkills —— 回收不得波及 */
const USER_INSTALLED_ID = 'my-own-skill'

let workspaceRoot: string
let inkmindDir: string

const markerPath = () => seedMarkerPath(inkmindDir)
const skillsRoot = () => join(inkmindDir, C().paths.skillsDir)
const bindingsPath = () => join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)

interface Marker {
  seededSkills: string[]
  seededSkillDigests?: Record<string, string>
}

async function readMarker(): Promise<Marker> {
  return JSON.parse(await readFile(markerPath(), 'utf-8')) as Marker
}

async function readBindings(): Promise<{ bindings: Record<string, string[]>; disabled?: string[] }> {
  return JSON.parse(await readFile(bindingsPath(), 'utf-8')) as { bindings: Record<string, string[]>; disabled?: string[] }
}

/** 在工作空间里造一个技能包（目录 + SKILL.md），模拟「上一版本出厂交付、这一版本已下线」 */
async function stageSkill(id: string, body: string): Promise<string> {
  const dir = join(skillsRoot(), id)
  await mkdir(join(dir, 'scripts'), { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${body}\n---\n\n# ${id}\n`, 'utf-8')
  await writeFile(join(dir, 'skill.json'), JSON.stringify({ scripts: [{ path: 'scripts/run.mjs', pathArgs: { positionals: true } }] }), 'utf-8')
  await writeFile(join(dir, 'scripts', 'run.mjs'), 'export default 1\n', 'utf-8')
  return dir
}

/** 把某技能登记进种子标记的清单与摘要台账（等价于「上一版本出厂交付过」） */
async function registerInMarker(id: string): Promise<void> {
  const marker = await readMarker()
  marker.seededSkills = [...new Set([...marker.seededSkills, id])]
  marker.seededSkillDigests = { ...(marker.seededSkillDigests ?? {}), [id]: 'deadbeef' }
  await writeFile(markerPath(), JSON.stringify(marker, null, 2), 'utf-8')
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-retire-'))
  inkmindDir = join(workspaceRoot, '.inkmind')
  await mkdir(inkmindDir, { recursive: true })
  await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
})

afterEach(async () => {
  mockWriteJson.mockReset()
  mockWriteJson.mockImplementation((filePath: string, data: unknown) => jsonOpsReal.ref.writeJson(filePath, data))
  vi.restoreAllMocks()
  await rmWithRetry(workspaceRoot)
}, 60_000)

describe('出厂技能下线回收', () => {
  it('已交付但出厂已下线的技能：目录、清单、摘要台账一并摘除', async () => {
    const dir = await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    expect(existsSync(dir)).toBe(true)
    await registerInMarker(RETIRED_ID)

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 目录回收
    expect(existsSync(dir)).toBe(false)
    // 种子标记清单与摘要台账同步摘除：残留会让下次启动重复判定下线
    const after = await readMarker()
    expect(after.seededSkills).not.toContain(RETIRED_ID)
    expect(Object.keys(after.seededSkillDigests ?? {})).not.toContain(RETIRED_ID)
  }, 60_000)

  it('回收同时摘除 bindings 与 disabled 里的死引用（不留幽灵行）', async () => {
    await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    await registerInMarker(RETIRED_ID)
    // 造一份带该技能绑定的 skill-bindings.json（含停用清单条目）
    const bundled = await readBundledBindings()
    const bindings: Record<string, string[]> = {}
    for (const [agentId, ids] of Object.entries(bundled)) {
      bindings[agentId] = [...ids, RETIRED_ID]
    }
    await writeFile(bindingsPath(), JSON.stringify({ bindings, disabled: [RETIRED_ID] }, null, 2), 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    const after = await readBindings()
    const allBound = Object.values(after.bindings).flat()
    expect(allBound).not.toContain(RETIRED_ID)
    expect(after.disabled ?? []).not.toContain(RETIRED_ID)
    // 回收只摘退役项：出厂绑定其余条目逐代理原样保留（两侧都按去重集合比对，
    // 出厂同一技能会绑给多个代理，扁平化后天然有重复）
    const expected = new Set(Object.values(bundled).flat())
    expect(new Set(allBound)).toEqual(expected)
  }, 60_000)

  it('用户自装技能（不在出厂清单、也不在种子标记）不被回收', async () => {
    // 自装技能走「拷进 .inkmind/skills 即装即用」，出厂清单管不到
    const dir = await stageSkill(USER_INSTALLED_ID, '我自己写的技能')
    expect((await readMarker()).seededSkills).not.toContain(USER_INSTALLED_ID)

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(existsSync(dir)).toBe(true)
  }, 60_000)

  it('用户删除出厂技能（目录缺失但仍在捆绑清单）不复活：与下线回收方向相反', async () => {
    // 这条保护与「下线回收」是两件事：判定前提是「出厂仍有它」，而回收的前提是「出厂已没有它」
    const target = join(skillsRoot(), 'de-ai-flavor')
    expect(existsSync(target)).toBe(true)
    await rm(target, { recursive: true, force: true })

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(existsSync(target)).toBe(false)
  }, 60_000)

  it('下线回收与增量交付同轮共存：新交付技能不被误判为下线', async () => {
    // 下线回收在交付/更新之后执行：本轮新送达的 ID 已在 known 内且属于捆绑清单
    await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    await registerInMarker(RETIRED_ID)
    // 手工删掉一个在盘出厂技能：既在捆绑清单、又在种子标记内 → 走「用户删除不复活」而非回收
    const kept = join(skillsRoot(), 'de-ai-flavor')
    await rm(kept, { recursive: true, force: true })

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(existsSync(join(skillsRoot(), RETIRED_ID))).toBe(false)
    expect(existsSync(kept)).toBe(false)
    // 其余出厂技能不受影响
    expect(existsSync(join(skillsRoot(), 'write-body'))).toBe(true)
  }, 60_000)

  it('bindings 文件损坏时不因回收而覆写（读取侧回退出厂默认值已等价于摘除）', async () => {
    await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    await registerInMarker(RETIRED_ID)
    const original = '{ 损坏的 JSON'
    await writeFile(bindingsPath(), original, 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 损坏文件被原样保留（不猜测性重建），技能目录照常回收
    expect(await readFile(bindingsPath(), 'utf-8')).toBe(original)
    expect(existsSync(join(skillsRoot(), RETIRED_ID))).toBe(false)
  }, 60_000)

  it('bindings 里没有退役引用时不动文件（无变化不写盘）', async () => {
    await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    await registerInMarker(RETIRED_ID)
    const bundled = await readBundledBindings()
    const original = JSON.stringify({ bindings: bundled, disabled: [] }, null, 2)
    await writeFile(bindingsPath(), original, 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 逐字保留：没有可摘的条目就不该产生写盘
    expect(await readFile(bindingsPath(), 'utf-8')).toBe(original)
    // 技能目录仍照常回收（回收与绑定摘除是两个独立步骤）
    expect(existsSync(join(skillsRoot(), RETIRED_ID))).toBe(false)
  }, 60_000)

  it('bindings 缺 disabled 键（非数组）时按无停用条目处理', async () => {
    await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    await registerInMarker(RETIRED_ID)
    const bundled = await readBundledBindings()
    const bindings: Record<string, string[]> = {}
    for (const [agentId, ids] of Object.entries(bundled)) bindings[agentId] = [...ids, RETIRED_ID]
    // disabled 既非数组也非 undefined 之外的值：读取侧按形状不合法处理，回收不得因它崩掉
    await writeFile(bindingsPath(), JSON.stringify({ bindings, disabled: 'oops' }, null, 2), 'utf-8')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    const after = await readBindings()
    expect(Object.values(after.bindings).flat()).not.toContain(RETIRED_ID)
  }, 60_000)

  it('绑定写盘失败：技能目录已回收但保留种子清单待下次启动重试，不阻断启动', async () => {
    await stageSkill(RETIRED_ID, '上一版本的去 AI 味技能')
    await registerInMarker(RETIRED_ID)
    const bundled = await readBundledBindings()
    const bindings: Record<string, string[]> = {}
    for (const [agentId, ids] of Object.entries(bundled)) bindings[agentId] = [...ids, RETIRED_ID]
    await writeFile(bindingsPath(), JSON.stringify({ bindings, disabled: [] }, null, 2), 'utf-8')
    // 只让绑定文件写失败，种子标记照常写（证明失败被隔离而非整轮中止）
    mockWriteJson.mockImplementation((filePath: string, data: unknown) =>
      filePath === bindingsPath()
        ? Promise.reject(new Error('EPERM: 拒绝访问'))
        : jsonOpsReal.ref.writeJson(filePath, data))

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 目录已回收；引用清理失败故种子清单保留 RETIRED_ID，绑定文件仍是回收前的内容
    expect(existsSync(join(skillsRoot(), RETIRED_ID))).toBe(false)
    const after = await readBindings()
    expect(Object.values(after.bindings).flat()).toContain(RETIRED_ID)
    expect((await readMarker()).seededSkills).toContain(RETIRED_ID)

    // 下次启动恢复写盘：重试摘除绑定并清掉种子标记条目（目录缺失时回收幂等跳过）
    mockWriteJson.mockImplementation((filePath: string, data: unknown) => jsonOpsReal.ref.writeJson(filePath, data))
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect(Object.values((await readBindings()).bindings).flat()).not.toContain(RETIRED_ID)
    expect((await readMarker()).seededSkills).not.toContain(RETIRED_ID)
  }, 60_000)

  it('技能目录删除失败（目标不是目录）：留痕保留现状，其余交付不受阻', async () => {
    // 目标位被一个同名文件占住：canonical 守卫按 kind=directory 拒绝，回收不删任何东西
    const target = join(skillsRoot(), RETIRED_ID)
    await writeFile(target, '占位文件', 'utf-8')
    await registerInMarker(RETIRED_ID)
    const warn = vi.spyOn(console, 'warn')

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect(warn).toHaveBeenCalled()
    // 现状保留（不硬删身份异常的路径），且仍未登记为已回收——下次启动继续重试
    expect(existsSync(target)).toBe(true)
    expect((await readMarker()).seededSkills).toContain(RETIRED_ID)
    // 其余出厂技能照常在盘
    expect(existsSync(join(skillsRoot(), 'write-body'))).toBe(true)
  }, 60_000)
})

/** 读出厂绑定（用于构造期望值，避免把「出厂清单内容」硬编码进断言） */
async function readBundledBindings(): Promise<Record<string, string[]>> {
  const { readBundledSkillBindings } = await import('../../../src/main/fs/builtin-defaults')
  return readBundledSkillBindings()
}
