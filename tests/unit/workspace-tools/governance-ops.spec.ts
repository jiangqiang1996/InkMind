// 全局治理类 MCP 执行体（workspace-tools/governance-ops）单测：
// update_app_settings / update_mcp_config / manage_skills 走真实临时工作空间与真实底层模块。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

const state = vi.hoisted(() => ({
  root: '',
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => (state.root ? state.root : null),
  getAppConfigPath: () => `${state.root}/.inkmind/app.json`,
}))

vi.mock('../../../src/main/app-config.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/main/app-config.js')>()
  return { ...mod, reloadAppConstants: vi.fn() }
})

vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/main/logger.js')>()
  return { ...mod, writeLog: vi.fn() }
})

const {
  updateAppSettingsOperation,
  updateMcpConfigOperation,
  manageSkillsOperation,
} = await import('../../../src/main/workspace-tools/governance-ops.js')
const { C } = await import('../../../src/shared/app-config.js')
const { onSkillsChanged, resolveBindableSkillIds } = await import('../../../src/main/skills/skills-manager.js')

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function writeSkillSource(dir: string, id: string): Promise<void> {
  const skillDir = join(dir, id)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id, name: id, description: `${id} 描述`, version: '1.0.0' }), 'utf-8')
  await writeFile(join(skillDir, 'SKILL.md'), `指令内容 ${id}`, 'utf-8')
}

/** 在真实临时工作空间安装一个单文件技能（projectKind 缺省 novel，与运行时缺省口径一致） */
async function installWorkspaceSkill(id: string, projectKind?: 'novel' | 'screenplay' | 'global'): Promise<void> {
  const skillsDir = join(state.root, '.inkmind', C().paths.skillsDir)
  await mkdir(skillsDir, { recursive: true })
  const kindLine = projectKind ? `projectKind: ${projectKind}\n` : ''
  await writeFile(join(skillsDir, `${id}.md`), `---\nname: ${id}\ndescription: ${id} 描述\n${kindLine}---\n正文`, 'utf-8')
}

beforeEach(async () => {
  state.root = await mkdtemp(join(tmpdir(), 'inkmind-governance-'))
  await mkdir(join(state.root, '.inkmind', 'agents'), { recursive: true })
  await writeFile(join(state.root, '.inkmind', 'agents', 'skill-bindings.json'), JSON.stringify({ bindings: {}, disabled: [] }), 'utf-8')
})

afterEach(async () => {
  await rmWithRetry(state.root)
})

describe('update_app_settings', () => {
  it('校验 patch 形态、键路径、受保护键、装载期锚点、未知键与类型不符', async () => {
    await expect(updateAppSettingsOperation({})).rejects.toThrow('patch 必须是 JSON 对象')
    await expect(updateAppSettingsOperation({ patch: [] })).rejects.toThrow('patch 必须是 JSON 对象')
    await expect(updateAppSettingsOperation({ patch: {} })).rejects.toThrow('patch 不能为空')
    await expect(updateAppSettingsOperation({ patch: { '   ': 1 } })).rejects.toThrow('键路径无效')
    await expect(updateAppSettingsOperation({ patch: { 'ui..commandPaletteMaxResults': 1 } })).rejects.toThrow('键路径无效')
    await expect(updateAppSettingsOperation({ patch: { 'ui.__proto__.x': 1 } })).rejects.toThrow('危险段')
    await expect(updateAppSettingsOperation({ patch: { 'ui.constructor.x': 1 } })).rejects.toThrow('危险段')
    await expect(updateAppSettingsOperation({ patch: { 'ui.prototype.x': 1 } })).rejects.toThrow('危险段')
    await expect(updateAppSettingsOperation({ patch: { 'app.untitledNovelName': '新名' } })).rejects.toThrow('受保护配置')
    await expect(updateAppSettingsOperation({ patch: { 'agents.readPolicy.rules': '改' } })).rejects.toThrow('受保护配置')
    for (const key of [
      'approval.autoReviewMaxTokens', 'security.maxPathLength', 'limits.readMaxBytes',
      'files.maxOpenTabs', 'mcpServer.external.maxResults',
      'dsh.compaction.modelPolicies', 'agents.delegationToolNames',
      'builtinTools.defaultEnabled', 'imageGeneration.timeoutMs', 'shell.timeoutMs',
    ]) {
      await expect(updateAppSettingsOperation({ patch: { [key]: 1 } }), key).rejects.toThrow('受保护配置')
    }
    await expect(updateAppSettingsOperation({ patch: { 'ui.notARealKey': 1 } })).rejects.toThrow('键不存在')
    await expect(updateAppSettingsOperation({ patch: { 'theme.palettes.0': 'x' } })).rejects.toThrow('键路径穿过数组元素')
    await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 'bad' } })).rejects.toThrow('新值形态与当前配置不符')
  })

  it('工作空间未就绪时拒绝写入', async () => {
    const savedRoot = state.root
    state.root = ''
    try {
      await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } })).rejects.toThrow(C().uiMessages.workspaceNotReady)
    } finally {
      state.root = savedRoot
    }
  })

  it('覆盖层读取遇到非 ENOENT 错误时原样抛出', async () => {
    await mkdir(join(state.root, '.inkmind', 'constants.json'), { recursive: true })
    await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } })).rejects.toThrow()
  })

  it('成功写入覆盖层：保留已有键、创建缺失中间对象并读取为空/缺失覆盖层', async () => {
    const overlayPath = join(state.root, '.inkmind', 'constants.json')
    // 文件缺失按空对象处理
    const first = await updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } }) as { success: boolean; keys: string[] }
    expect(first).toEqual({ success: true, keys: ['ui.commandPaletteMaxResults'] })
    expect(JSON.parse(await readFile(overlayPath, 'utf-8'))).toEqual({ ui: { commandPaletteMaxResults: 60 } })

    // 空白文件按空对象处理；已有同段其它键保留
    await writeFile(overlayPath, '  \n', 'utf-8')
    await updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 70 } })
    await updateAppSettingsOperation({ patch: { 'rename.snapshotTtlMs': 1000 } })
    const merged = JSON.parse(await readFile(overlayPath, 'utf-8')) as Record<string, unknown>
    expect(merged).toEqual({ ui: { commandPaletteMaxResults: 70 }, rename: { snapshotTtlMs: 1000 } })

    // 已有嵌套对象：不破坏兄弟键
    await writeFile(overlayPath, JSON.stringify({ ui: { commandPaletteTruncatedHint: '自定义' } }), 'utf-8')
    await updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 80 } })
    expect(JSON.parse(await readFile(overlayPath, 'utf-8'))).toEqual({
      ui: { commandPaletteTruncatedHint: '自定义', commandPaletteMaxResults: 80 },
    })
  })

  it('覆盖层损坏或形态无效时拒绝覆盖', async () => {
    const overlayPath = join(state.root, '.inkmind', 'constants.json')
    await writeFile(overlayPath, '{broken', 'utf-8')
    await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } })).rejects.toThrow('设置覆盖层 JSON 损坏')
    await writeFile(overlayPath, '[]', 'utf-8')
    await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } })).rejects.toThrow('设置覆盖层文件形态无效')
    await writeFile(overlayPath, 'null', 'utf-8')
    await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } })).rejects.toThrow('设置覆盖层文件形态无效')
  })

  it('覆盖层中间节点不是对象时拒绝冲突路径', async () => {
    const overlayPath = join(state.root, '.inkmind', 'constants.json')
    await writeFile(overlayPath, JSON.stringify({ ui: 'not-object' }), 'utf-8')
    await expect(updateAppSettingsOperation({ patch: { 'ui.commandPaletteMaxResults': 60 } })).rejects.toThrow('设置键路径冲突')
    await writeFile(overlayPath, JSON.stringify({ ui: { createEntry: 'not-object' } }), 'utf-8')
    await expect(updateAppSettingsOperation({ patch: { 'ui.createEntry.fileNameLabel': '文件名' } })).rejects.toThrow('设置键路径冲突')
  })
})

describe('update_mcp_config', () => {
  it('空内容/非法 JSON/结构错误均拒绝', async () => {
    await expect(updateMcpConfigOperation({})).rejects.toThrow('content 不能为空')
    await expect(updateMcpConfigOperation({ content: '   ' })).rejects.toThrow('content 不能为空')
    await expect(updateMcpConfigOperation({ content: '{broken' })).rejects.toThrow('MCP 配置不是合法 JSON')
    await expect(updateMcpConfigOperation({ content: '{"servers":[]}' })).rejects.toThrow('servers 必须是对象')
  })

  it('成功写入 settings.yaml 并返回归一后的服务器清单', async () => {
    const content = JSON.stringify({
      servers: {
        demo: { command: 'node', args: ['server.js'] },
        remote: { transport: 'streamable-http', url: 'https://example.com/mcp' },
      },
    })
    const result = await updateMcpConfigOperation({ content }) as { success: boolean; servers: string[] }
    expect(result.success).toBe(true)
    expect(result.servers.sort()).toEqual(['demo', 'remote'])
    expect(await exists(join(state.root, '.inkmind', C().paths.settingsFile))).toBe(true)
  })
})

describe('manage_skills', () => {
  it('operation 非法与各操作缺参/错误类型均拒绝', async () => {
    await expect(manageSkillsOperation({})).rejects.toThrow('operation 必须是')
    await expect(manageSkillsOperation({ operation: 'bogus' })).rejects.toThrow('operation 必须是')

    await expect(manageSkillsOperation({ operation: 'create', description: 'd', content: 'c' })).rejects.toThrow('缺少 id')
    await expect(manageSkillsOperation({ operation: 'create', id: 'a', content: 'c' })).rejects.toThrow('缺少 description')
    await expect(manageSkillsOperation({ operation: 'create', id: 'a', description: 'd' })).rejects.toThrow('缺少 content')
    await expect(manageSkillsOperation({ operation: 'create', id: 'a', projectKind: 'novel', description: 'd', content: 'c', bindAgentIds: 'x' })).rejects.toThrow('bindAgentIds 必须是字符串数组')
    await expect(manageSkillsOperation({ operation: 'create', id: 'a', projectKind: 'novel', description: 'd', content: 'c', bindAgentIds: [''] })).rejects.toThrow('bindAgentIds 必须是字符串数组')

    await expect(manageSkillsOperation({ operation: 'install' })).rejects.toThrow('缺少 sourceDir')
    await expect(manageSkillsOperation({ operation: 'install', sourceDir: 'relative/dir' })).rejects.toThrow('绝对路径')

    await expect(manageSkillsOperation({ operation: 'uninstall' })).rejects.toThrow('缺少 skillId')

    await expect(manageSkillsOperation({ operation: 'bind' })).rejects.toThrow('缺少 agentId')
    await expect(manageSkillsOperation({ operation: 'bind', agentId: C().agents.novelGeneralId, skillIds: [] })).rejects.toThrow('通用代理的技能绑定不可配置')
    await expect(manageSkillsOperation({ operation: 'bind', agentId: 'novel-writer', skillIds: 'x' })).rejects.toThrow('skillIds 必须是字符串数组')
    await expect(manageSkillsOperation({ operation: 'bind', agentId: 'ghost', skillIds: [] })).rejects.toThrow('代理 ID 无效')
  })

  it('create：写入技能包与附加文件，绑定内置代理并广播；工作空间未就绪拒绝', async () => {
    const created = await manageSkillsOperation({
      operation: 'create',
      id: 'custom-skill',
      projectKind: 'novel' as const,
      name: '自定义技能',
      description: '测试自定义技能',
      content: '按步骤执行。',
      files: [{ path: 'references/note.md', content: '参考内容' }],
      bindAgentIds: ['novel-writer', 'novel-writer'],
    }) as { id: string; path: string; boundAgents: string[] }
    expect(created).toMatchObject({ id: 'custom-skill', path: join(C().paths.skillsDir, 'custom-skill'), boundAgents: ['novel-writer'] })
    const skillDir = join(state.root, '.inkmind', C().paths.skillsDir, 'custom-skill')
    expect(await readFile(join(skillDir, 'SKILL.md'), 'utf-8')).toContain('displayName: "自定义技能"')
    expect(await readFile(join(skillDir, 'references', 'note.md'), 'utf-8')).toBe('参考内容')
    const bindings = JSON.parse(await readFile(join(state.root, '.inkmind', 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(bindings.bindings['novel-writer']).toContain('custom-skill')

    // 不传 name/files/bindAgentIds 的默认分支
    const minimal = await manageSkillsOperation({
      operation: 'create', id: 'plain-skill', projectKind: 'novel' as const, description: '简短描述', content: '正文',
    }) as { id: string; boundAgents: string[] }
    expect(minimal.boundAgents).toEqual([])

    // 工作空间未就绪
    const savedRoot = state.root
    state.root = ''
    try {
      await expect(manageSkillsOperation({ operation: 'create', id: 'no-root', projectKind: 'novel' as const, description: 'd', content: 'c' })).rejects.toThrow(C().uiMessages.workspaceNotReady)
    } finally {
      state.root = savedRoot
    }
  })

  it('install / uninstall：真实安装源目录技能并卸载', async () => {
    const source = join(state.root, 'skill-pack')
    await mkdir(source, { recursive: true })
    await writeSkillSource(source, 'pack-a')

    const installed = await manageSkillsOperation({ operation: 'install', sourceDir: source }) as { installed: Array<{ id: string }>; skipped: unknown[] }
    expect(installed.installed.map(item => item.id)).toEqual(['pack-a'])
    expect(await exists(join(state.root, '.inkmind', C().paths.skillsDir, 'pack-a', 'SKILL.md'))).toBe(true)

    const removed = await manageSkillsOperation({ operation: 'uninstall', skillId: 'pack-a' })
    expect(removed).toEqual({ success: true, skillId: 'pack-a' })
    expect(await exists(join(state.root, '.inkmind', C().paths.skillsDir, 'pack-a'))).toBe(false)
  })

  it('bind：内置代理全量写入并去重，自定义代理走专属提示', async () => {
    await mkdir(join(state.root, '.inkmind', 'agents'), { recursive: true })
    await writeFile(join(state.root, '.inkmind', 'agents', 'custom-agents.json'), JSON.stringify({
      agents: [{ id: 'c1', name: '自定义甲', instructions: '做点事' }],
    }), 'utf-8')
    await expect(manageSkillsOperation({ operation: 'bind', agentId: 'c1', skillIds: [] })).rejects.toThrow('自定义代理「自定义甲」的技能集')
    await installWorkspaceSkill('skill-a')
    await installWorkspaceSkill('skill-b')

    const bound = await manageSkillsOperation({
      operation: 'bind', agentId: 'novel-writer', skillIds: ['  skill-a ', 'skill-b', 'skill-a'],
    }) as { success: boolean; agentId: string; skillIds: string[] }
    expect(bound).toEqual({ success: true, agentId: 'novel-writer', skillIds: ['skill-a', 'skill-b'] })
    const raw = JSON.parse(await readFile(join(state.root, '.inkmind', 'agents', 'skill-bindings.json'), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(raw.bindings['novel-writer']).toEqual(['skill-a', 'skill-b'])
  })

  it('bind：已停用技能不进入绑定，其余可用技能正常保存', async () => {
    const skillsDir = join(state.root, '.inkmind', C().paths.skillsDir)
    await mkdir(skillsDir, { recursive: true })
    for (const id of ['skill-a', 'skill-b']) {
      await writeFile(join(skillsDir, `${id}.md`), `---\nname: ${id}\ndescription: ${id} 描述\n---\n正文`, 'utf-8')
    }
    await writeFile(join(state.root, '.inkmind', 'agents', 'skill-bindings.json'), JSON.stringify({
      bindings: {}, disabled: ['skill-b'],
    }), 'utf-8')
    const bound = await manageSkillsOperation({
      operation: 'bind', agentId: 'novel-writer', skillIds: ['skill-a', 'skill-b'],
    }) as { success: boolean; skillIds: string[] }
    expect(bound).toEqual({ success: true, agentId: 'novel-writer', skillIds: ['skill-a'] })
    const raw = JSON.parse(await readFile(join(state.root, '.inkmind', 'agents', 'skill-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }
    expect(raw.bindings['novel-writer']).toEqual(['skill-a'])
  })

  it('bind：走 saveSkillBindings 在读改写锁内保留其它代理并通知技能目录失效，非法 ID/超量拒绝', async () => {
    const bindingsPath = join(state.root, '.inkmind', 'agents', 'skill-bindings.json')
    await writeFile(bindingsPath, JSON.stringify({ bindings: { 'novel-character': ['keep'] }, disabled: [] }), 'utf-8')
    const notifications: string[] = []
    const off = onSkillsChanged(agentDir => { notifications.push(agentDir) })
    try {
      await expect(manageSkillsOperation({ operation: 'bind', agentId: 'novel-writer', skillIds: ['bad/id'] }))
        .rejects.toThrow('技能绑定格式无效')
      const tooMany = Array.from({ length: C().validation.maxSkillIds + 1 }, (_, index) => `s${index}`)
      await expect(manageSkillsOperation({ operation: 'bind', agentId: 'novel-writer', skillIds: tooMany }))
        .rejects.toThrow('技能绑定格式无效')
      expect(JSON.parse(await readFile(bindingsPath, 'utf-8')).bindings).toEqual({ 'novel-character': ['keep'] })
      await installWorkspaceSkill('skill-a')

      const bound = await manageSkillsOperation({
        operation: 'bind', agentId: 'novel-writer', skillIds: ['skill-a'],
      }) as { success: boolean; agentId: string; skillIds: string[] }
      expect(bound.success).toBe(true)
      expect(JSON.parse(await readFile(bindingsPath, 'utf-8')).bindings).toEqual({
        'novel-character': ['keep'], 'novel-writer': ['skill-a'],
      })
      expect(notifications).toContain(join(state.root, '.inkmind'))
    } finally {
      off()
    }
  })

  it('resolveBindableSkillIds：非内置领域代理（自定义/未知 ID）直接拒绝', async () => {
    await expect(resolveBindableSkillIds(join(state.root, '.inkmind'), 'custom-agent', ['any-skill']))
      .rejects.toThrow('代理 ID 无效: custom-agent')
  })

  it('bind：技能必须已安装且与代理同领域，否则拒绝且不写盘', async () => {
    await installWorkspaceSkill('novel-only', 'novel')
    await installWorkspaceSkill('screenplay-only', 'screenplay')
    const bindingsPath = join(state.root, '.inkmind', 'agents', 'skill-bindings.json')
    await expect(manageSkillsOperation({ operation: 'bind', agentId: 'novel-writer', skillIds: ['ghost-skill'] }))
      .rejects.toThrow('技能不存在: ghost-skill')
    await expect(manageSkillsOperation({ operation: 'bind', agentId: 'novel-writer', skillIds: ['screenplay-only'] }))
      .rejects.toThrow('技能「screenplay-only」与代理 novel-writer 不属于同一领域')
    // 反向：剧本代理不能绑定小说技能
    await expect(manageSkillsOperation({ operation: 'bind', agentId: 'screenplay-writer', skillIds: ['novel-only'] }))
      .rejects.toThrow('技能「novel-only」与代理 screenplay-writer 不属于同一领域')
    expect(JSON.parse(await readFile(bindingsPath, 'utf-8')).bindings).toEqual({})

    // 同领域通过并过滤已停用；混合列表里跨领域/不存在仍整体拒绝
    const bound = await manageSkillsOperation({ operation: 'bind', agentId: 'screenplay-writer', skillIds: ['screenplay-only'] }) as {
      success: boolean; skillIds: string[]
    }
    expect(bound).toEqual({ success: true, agentId: 'screenplay-writer', skillIds: ['screenplay-only'] })
  })
})
