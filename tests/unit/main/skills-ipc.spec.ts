/**
 * 技能 IPC 处理器单元测试（src/main/ipc/skills.ts）
 * 真实临时目录端到端：list / install / uninstall / bindings / for-agent
 * INKMIND_DEFAULTS_DIR 注入空受控捆绑目录（出厂绑定为空，服务绑定回退语义）：
 * 本文件只测 IPC 管线；两来源合并与绑定全量文件语义由 skills-manager*.spec 钉住
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
const mockWorkspaceRoot = vi.hoisted(() => ({ current: '' as string | null }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: vi.fn(async () => mockWorkspaceRoot.current),
  getAppConfigDir: vi.fn(() => join(mockWorkspaceRoot.current!, '.user-data')),
}))

import { registerSkillsIpc } from '../../../src/main/ipc/skills.js'

// 出厂捆绑 fixture：INKMIND_DEFAULTS_DIR 指向空受控捆绑目录（仅含空出厂绑定文件）；
// 每文件隔离模块注册表 + afterAll 还原，保证不泄漏到其他文件
const bundleDir = await mkdtemp(join(tmpdir(), 'inkmind-bundle-ipc-'))
await mkdir(join(bundleDir, 'agents'), { recursive: true })
await writeFile(join(bundleDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: {} }), 'utf-8')
// 作用域矩阵捆绑副本：effectiveScopes 的出厂回退路径必读，缺失会让回退抛错污染裁决
await writeFile(join(bundleDir, 'agents', 'scope-matrix.json'), JSON.stringify({}), 'utf-8')
process.env.INKMIND_DEFAULTS_DIR = bundleDir

let workDir: string
let agentDir: string
/** sender 归属校验开关：false 模拟非本应用窗口（未授权），用于钉住 requireKnownRenderer 拒绝分支 */
let knownRenderer = true

function handler(channel: string) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`handler missing: ${channel}`)
  return fn
}

/** 小说窗域事件：sender 带 novel 标记，windowManager 桩据此反查小说 ID */
const NOVEL_EVENT = { sender: { novel: true } }
/** 列表页域事件：sender 无 novel 标记（归属校验桩 isKnownRenderer 恒放行） */
const LIST_EVENT = { sender: {} }

async function writeSkill(dir: string, id: string, name = id) {
  const skillDir = join(dir, id)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id, name, description: `${name} 的说明` }), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), `${name} 指令`, 'utf-8')
}

beforeEach(async () => {
  handlers.clear()
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-skills-ipc-'))
  agentDir = join(workDir, '.inkmind')
  await mkdir(join(agentDir, 'skills'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  mockWorkspaceRoot.current = workDir
  knownRenderer = true
  // 桩参数：registerSkillsIpc 的 windowManager 用于 SKILL_BINDINGS_SAVE 成功后的跨窗口广播
  // （broadcastRendererConfigChanged）与 SKILL_FOR_AGENT 的作用域裁决（sender→域推断）；
  // sender 带 novel 标记 = 小说窗域，其余（undefined/无标记）= 列表页域
  registerSkillsIpc({
    broadcastRendererConfigChanged: () => {},
    // sender 归属校验桩（skills.ts requireKnownRenderer 与 usage.ts isKnownRenderer 同口径）：默认视为已知窗口
    isKnownRenderer: () => knownRenderer,
    getNovelIdByWebContents: (wc: unknown) => ((wc as { novel?: boolean } | null)?.novel ? 'novel-1' : null),
  } as never)
})

afterEach(async () => {
  await rmWithRetry(workDir)
})

afterAll(async () => {
  // 还原进程环境并清理 fixture：同一 worker 中后续文件仍需按 env 解析真实捆绑目录
  delete process.env.INKMIND_DEFAULTS_DIR
  await rmWithRetry(bundleDir)
})

describe('skill:list', () => {
  it('返回已安装技能与绑定，并剥离 instruction 正文', async () => {
    await writeSkill(join(agentDir, 'skills'), 'demo')
    const result = await handler('skill:list')(LIST_EVENT, undefined) as { skills: Array<{ id: string }>; bindings: Record<string, string[]> }
    expect(result.skills.map(s => s.id)).toEqual(['demo'])
    // SKILL.md 正文不得进入渲染进程（载荷契约为 SkillManifest 形态）
    expect(result.skills[0]).not.toHaveProperty('instruction')
    expect((result.skills[0] as { projectKind?: string }).projectKind).toBe('novel')
    expect(result.bindings).toEqual({})
  })

  it('工作空间未初始化时抛错', async () => {
    mockWorkspaceRoot.current = null
    await expect(handler('skill:list')(LIST_EVENT, undefined)).rejects.toThrow('工作空间未初始化')
  })
})

describe('skill:for-agent', () => {
  it('general 走全集豁免：已安装技能全部返回', async () => {
    await writeSkill(join(agentDir, 'skills'), 's1')
    await writeSkill(join(agentDir, 'skills'), 's2')
    await writeSkill(join(agentDir, 'skills'), 'third-party')
    await writeFile(join(agentDir, 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: { 'novel-writer': ['s1'] } }), 'utf-8')
    const result = await handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'novel-general' }) as { skills: Array<{ id: string }> }
    expect(result.skills.map(s => s.id).sort()).toEqual(['s1', 's2', 'third-party'])
  })

  it('按绑定过滤', async () => {
    await writeSkill(join(agentDir, 'skills'), 's1')
    await writeSkill(join(agentDir, 'skills'), 's2')
    await handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['s1'] } })
    const result = await handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'novel-writer' }) as { skills: Array<{ id: string }> }
    expect(result.skills.map(s => s.id)).toEqual(['s1'])
  })

  it('agentId 缺失时抛错', async () => {
    await expect(handler('skill:for-agent')(LIST_EVENT, {})).rejects.toThrow('参数无效')
  })

  it('未知 agentId 被拒绝', async () => {
    await expect(handler('skill:for-agent')(LIST_EVENT, { agentId: 'unknown-agent' })).rejects.toThrow('技能查询参数无效')
  })
  it('作用域裁决：列表页仅放行 list/both，小说窗仅放行 novel/both（矩阵覆盖生效）', async () => {
    await writeSkill(join(agentDir, 'skills'), 's1')
    // 无工作空间矩阵：出厂默认域裁决（global=list，general/writer=novel）
    await expect(handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'global' }))
      .rejects.toThrow('不可在小说工作台使用')
    await expect(handler('skill:for-agent')(LIST_EVENT, { agentId: 'novel-writer' }))
      .rejects.toThrow('不可在列表页使用')
    // 矩阵覆盖 writer=both 后列表页放行（绑定 s1 以验证技能确实经裁决返回）
    await writeFile(join(agentDir, 'agents', C().paths.scopeMatrixFile), JSON.stringify({ 'novel-writer': 'both' }), 'utf-8')
    await handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['s1'] } })
    const both = await handler('skill:for-agent')(LIST_EVENT, { agentId: 'novel-writer' }) as { skills: Array<{ id: string }> }
    expect(both.skills.map(s => s.id)).toEqual(['s1'])
  })
})

describe('skill:install / skill:uninstall', () => {
  it('安装后可列出并可卸载', async () => {
    const source = join(workDir, 'pack')
    await writeSkill(source, 'packed')
    const install = await handler('skill:install')(LIST_EVENT, { sourceDir: source }) as { installed: Array<{ id: string }> }
    expect(install.installed.map(s => s.id)).toEqual(['packed'])
    const list = await handler('skill:list')(LIST_EVENT, undefined) as { skills: Array<{ id: string }> }
    expect(list.skills.map(s => s.id)).toEqual(['packed'])
    await handler('skill:uninstall')(LIST_EVENT, { skillId: 'packed' })
    const after = await handler('skill:list')(LIST_EVENT, undefined) as { skills: unknown[] }
    expect(after.skills).toEqual([])
  })

  it('sourceDir 缺失时抛错', async () => {
    await expect(handler('skill:install')(LIST_EVENT, {})).rejects.toThrow('参数无效')
  })
})

describe('skill:bindings:save', () => {
  it('全量落盘工作空间 skill-bindings.json 且 general 键被忽略', async () => {
    await handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['a'], 'novel-general': ['b'] } })
    // get 通道已删除：直接读盘验证持久化结果（新契约：全量写入工作空间 agents/skill-bindings.json，非差量）
    const raw = JSON.parse(await readFile(join(agentDir, 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(raw.bindings).toEqual({ 'novel-writer': ['a'] })
    // general 不可配置：保存时被忽略
    expect(raw.bindings['novel-general']).toBeUndefined()
  })

  it('拒绝未知代理和空技能 ID', async () => {
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'unknown-agent': ['x'] } })).rejects.toThrow('技能绑定格式无效')
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': [''] } })).rejects.toThrow('技能绑定格式无效')
  })

  it('保存时剔除已停用技能（绑定只是「已启用技能里挑哪些给这个代理」）', async () => {
    await writeSkill(join(agentDir, 'skills'), 's1')
    await writeSkill(join(agentDir, 'skills'), 's2')
    // s2 走显式停用（停用技能的绑定保存时被剔除）
    await handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 's2', disabled: true })

    await handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['s1', 's2'] } })
    const raw = JSON.parse(await readFile(join(agentDir, 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(raw.bindings['novel-writer']).toEqual(['s1'])
  })

  it('技能 ID 形状不符（空白/分隔符）与条目超限均被拒绝', async () => {
    // requireString 放行但 kebab 形状拒绝：形状真源必须挡住可落盘却永不可解析的 ID
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['bad id'] } })).rejects.toThrow('技能绑定格式无效')
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['a/b'] } })).rejects.toThrow('技能绑定格式无效')
    // 单代理条数上限（validation.maxSkillIds）：绑定原样落盘且全量解析，无界条目会持续膨胀
    const overflow = Array.from({ length: C().validation.maxSkillIds + 1 }, (_, index) => `s${index}`)
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': overflow } })).rejects.toThrow('技能绑定格式无效')
    // 非数组形态同拒（含字符串）
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': 's1' } })).rejects.toThrow('技能绑定格式无效')
  })
})

describe('skill:disabled:set', () => {
  it('停用后技能从 skill:list 与该代理可见集消失，再启用即恢复', async () => {
    await writeSkill(join(agentDir, 'skills'), 's1')
    await writeSkill(join(agentDir, 'skills'), 's2')
    await handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['s1', 's2'] } })

    const result = await handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 's1', disabled: true })
    expect(result).toEqual({ success: true })

    // 停用态落盘并由 skill:list 三态面呈现（停用对全部代理生效，与绑定相互独立）
    const list = await handler('skill:list')(LIST_EVENT, undefined) as {
      skills: Array<{ id: string; disabledState: string }>
      disabled: string[]
    }
    expect(list.disabled).toEqual(['s1'])
    expect(list.skills.find(s => s.id === 's1')).toMatchObject({ disabledState: 'off' })
    expect(list.skills.find(s => s.id === 's2')).toMatchObject({ disabledState: 'on' })
    // 停用技能的正文与包内资源对该代理彻底不可见（目录不发布，斜杠/脚本同口径）
    const scoped = await handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'novel-writer' }) as { skills: Array<{ id: string }> }
    expect(scoped.skills.map(s => s.id)).toEqual(['s2'])

    await handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 's1', disabled: false })
    const restored = await handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'novel-writer' }) as { skills: Array<{ id: string }> }
    expect(restored.skills.map(s => s.id)).toEqual(['s1', 's2'])
  })

  it('参数形态不符（非对象 / 缺 skillId / 非法 ID）时拒绝且不落盘', async () => {
    await expect(handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, 'nope')).rejects.toThrow('技能停用参数无效')
    await expect(handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, {})).rejects.toThrow('技能绑定格式无效')
    await expect(handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 'a/b' })).rejects.toThrow('技能绑定格式无效')
    // disabled 必须是显式布尔：字符串/数字/缺省不得被当成「启用」静默落盘
    await expect(handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 's1', disabled: 'true' })).rejects.toThrow('disabled 必须是布尔值')
    await expect(handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 's1' })).rejects.toThrow('disabled 必须是布尔值')
    const list = await handler('skill:list')(LIST_EVENT, undefined) as { disabled: string[] }
    expect(list.disabled).toEqual([])
  })

  it('非本应用窗口访问停用频道被拒', async () => {
    knownRenderer = false
    await expect(handler(C().ipcChannels.SKILL_DISABLED_SET)(LIST_EVENT, { skillId: 's1', disabled: true }))
      .rejects.toThrow('窗口未授权访问技能管理')
  })
})

describe('skill:tree / skill:file:read（设置页目录树 + 只读编辑器）', () => {
  it('树列出技能包内部文件（含文本标记与体量），单文件技能以文件节点呈现', async () => {
    await writeSkill(join(agentDir, 'skills'), 'tree-demo')
    await writeFile(join(agentDir, 'skills', 'tree-demo', 'reference.md'), '参考资料', 'utf-8')
    await writeFile(join(agentDir, 'skills', 'tree-demo', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(join(agentDir, 'skills', 'legacy.md'), '---\nname: legacy\n---\n正文', 'utf-8')

    const snapshot = await handler(C().ipcChannels.SKILL_TREE)(LIST_EVENT, undefined) as {
      skills: Array<{ key: string; kind: string; children?: Array<{ path: string; text?: boolean; size?: number }> }>
      truncated: boolean
    }
    const demo = snapshot.skills.find(node => node.key === 'tree-demo')
    expect(demo?.kind).toBe('skill')
    const paths = (demo?.children ?? []).map(child => child.path)
    expect(paths).toContain('tree-demo/SKILL.md')
    expect(paths).toContain('tree-demo/reference.md')
    const png = demo?.children?.find(child => child.path === 'tree-demo/logo.png')
    expect(png).toMatchObject({ text: false })
    // 单文件技能（<id>.md）没有目录可展开：根节点自身即文件
    const legacy = snapshot.skills.find(node => node.key === 'legacy')
    expect(legacy).toMatchObject({ kind: 'file', path: 'legacy.md' })
    expect(snapshot.truncated).toBe(false)
  })

  it('只读读取返回正文；越界/未知技能/非文本一律中文拒绝', async () => {
    await writeSkill(join(agentDir, 'skills'), 'reader')
    await writeFile(join(agentDir, 'skills', 'reader', 'notes.md'), '# 笔记', 'utf-8')
    await writeFile(join(agentDir, 'skills', 'reader', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const read = await handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'reader', path: 'reader/notes.md' }) as { content: string }
    expect(read.content).toContain('笔记')
    // 相对技能根的短路径同样成立（面板按节点 path 传相对路径）
    const short = await handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'reader', path: 'SKILL.md' }) as { content: string }
    expect(short.content).toContain('reader 指令')

    await expect(handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'reader', path: '../reader/SKILL.md' }))
      .rejects.toThrow()
    await expect(handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'missing', path: 'missing/SKILL.md' }))
      .rejects.toThrow()
    await expect(handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'reader', path: 'reader/logo.png' }))
      .rejects.toThrow('非文本文件不支持预览')
    // 形状守卫：skillId 非法/路径缺省都在 IPC 层拒绝
    await expect(handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'a/b', path: 'x' })).rejects.toThrow()
    await expect(handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'reader' })).rejects.toThrow()
  })

  it('非本应用窗口访问目录树与文件读取频道被拒', async () => {
    knownRenderer = false
    await expect(handler(C().ipcChannels.SKILL_TREE)(LIST_EVENT, undefined)).rejects.toThrow('窗口未授权访问技能管理')
    await expect(handler(C().ipcChannels.SKILL_FILE_READ)(LIST_EVENT, { skillId: 'x', path: 'x/SKILL.md' }))
      .rejects.toThrow('窗口未授权访问技能管理')
  })
})

describe('sender 归属校验与自定义代理查询', () => {
  it('非本应用窗口访问任一技能频道均被拒绝', async () => {
    knownRenderer = false
    await expect(handler('skill:list')(LIST_EVENT, undefined)).rejects.toThrow('窗口未授权访问技能管理')
    await expect(handler('skill:install')(LIST_EVENT, { sourceDir: workDir })).rejects.toThrow('窗口未授权访问技能管理')
    await expect(handler('skill:uninstall')(LIST_EVENT, { skillId: 'x' })).rejects.toThrow('窗口未授权访问技能管理')
    await expect(handler('skill:bindings:save')(LIST_EVENT, { bindings: {} })).rejects.toThrow('窗口未授权访问技能管理')
  })

  it('自定义代理可查询技能：技能集取注册记录内 skills（不读内置绑定表）', async () => {
    await writeSkill(join(agentDir, 'skills'), 's1')
    await writeSkill(join(agentDir, 'skills'), 's2')
    await writeFile(join(agentDir, 'agents', C().paths.customAgentsFile), JSON.stringify({
      agents: [{ id: 'custom-cov', name: '自定义代理', instructions: '写章节', skills: ['s2'] }],
    }), 'utf-8')
    // 内置绑定表把 s1 绑给 writer：自定义代理不得继承内置键面的绑定
    await handler('skill:bindings:save')(LIST_EVENT, { bindings: { 'novel-writer': ['s1'] } })
    const result = await handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'custom-cov' }) as { skills: Array<{ id: string }> }
    expect(result.skills.map(s => s.id)).toEqual(['s2'])
  })

  it('自定义代理缺省作用域为 novel：列表页查询被拒、小说窗放行', async () => {
    await writeFile(join(agentDir, 'agents', C().paths.customAgentsFile), JSON.stringify({
      agents: [{ id: 'custom-scope', name: '自定义作用域', instructions: 'x' }],
    }), 'utf-8')
    await expect(handler('skill:for-agent')(LIST_EVENT, { agentId: 'custom-scope' })).rejects.toThrow('不可在列表页使用')
    await expect(handler('skill:for-agent')(NOVEL_EVENT, { agentId: 'custom-scope' })).resolves.toEqual({ skills: [] })
  })
})
