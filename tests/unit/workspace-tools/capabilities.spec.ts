// 能力清单的变更类执行体（workspace-tools/capabilities）单测：
// 钉住「能力本体只定义一次」的落点——建书与配置工具权限两个执行体的行为：
// 参数校验 → 委派 → 落盘/创建 → 按变更域广播 → 回执形状。
// 工具绑定的归一/作用域/落点分权由 fs/tool-binding-edit 自己钉住，此处只验适配层。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  root: '/ws',
  novel: { id: 'nv-1', name: '书甲', path: '/ws/nv-1' } as { id: string; name: string; path: string } | null,
  reloadWebTools: vi.fn(async () => {}),
  savePublicSettings: vi.fn(async (_label: string, _section: Record<string, unknown>) => {}),
  createNovel: vi.fn(async (_root: string, args: { name?: string; author?: string }) => ({
    id: 'nv-new', name: args.name ?? '未命名小说', path: '/ws/nv-new',
  })),
  broadcastConfig: vi.fn(),
  broadcastNovels: vi.fn(),
  updateToolBindings: vi.fn(async (_dir: string, agentId: string, entries: readonly string[]) => ({
    agentId,
    label: agentId === 'novel-general' ? '通用代理' : '我的代理',
    toolNames: [...entries],
    target: 'builtin' as 'builtin' | 'custom',
  })),
  copyDrafts: vi.fn(async () => 0),
  globalWriting: vi.fn(async (): Promise<Record<string, unknown>> => ({ scope: 'global' })),
  projectWriting: vi.fn(async (): Promise<Record<string, unknown>> => ({ scope: 'project' })),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => h.root),
  getAppConfigPath: vi.fn(() => '/cfg/app.json'),
}))

vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  listNovels: vi.fn(async () => []),
  getNovelRecord: vi.fn(async () => h.novel),
  createNovel: h.createNovel,
}))

vi.mock('../../../src/main/workspace-tools/window-manager.js', () => ({ getWorkspaceWindowManager: vi.fn(() => ({})) }))

vi.mock('../../../src/main/fs/tool-binding-edit.js', () => ({
  updateAgentToolBindings: h.updateToolBindings,
}))

vi.mock('../../../src/main/agent/draft-copy.js', () => ({
  copyDraftsIntoNovel: h.copyDrafts,
}))

vi.mock('../../../src/main/mcp-server/broadcast.js', () => ({
  attachBroadcastWindowManager: vi.fn(),
  broadcastConfigChanged: h.broadcastConfig,
  broadcastNovelsChanged: h.broadcastNovels,
}))

vi.mock('../../../src/main/settings/runtime-settings.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/settings/runtime-settings.js')>()
  return { ...actual, savePublicSettingsSection: h.savePublicSettings }
})

vi.mock('../../../src/main/settings/writing-params.js', () => ({
  buildGlobalWritingParamsToolResult: h.globalWriting,
  buildProjectWritingParamsToolResult: h.projectWriting,
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/dsh-runtime.js')>()
  return { ...actual, reloadWebTools: h.reloadWebTools }
})

import { capabilityOf } from '../../../src/main/workspace-tools/capabilities.js'
import { C } from '../../../src/shared/app-config.js'

describe('能力清单 · 变更类执行体', () => {
  beforeEach(() => {
    h.root = '/ws'
    h.novel = { id: 'nv-1', name: '书甲', path: '/ws/nv-1' }
    h.broadcastConfig.mockClear()
    h.broadcastNovels.mockClear()
    h.createNovel.mockClear()
    h.reloadWebTools.mockReset().mockResolvedValue(undefined)
    h.savePublicSettings.mockClear()
    h.updateToolBindings.mockClear()
    h.copyDrafts.mockReset().mockResolvedValue(0)
    h.globalWriting.mockReset().mockResolvedValue({ scope: 'global' })
    h.projectWriting.mockReset().mockResolvedValue({ scope: 'project' })
    h.updateToolBindings.mockImplementation(async (_dir: string, agentId: string, entries: readonly string[]) => ({
      agentId,
      label: agentId === 'novel-general' ? '通用代理' : '我的代理',
      toolNames: [...entries],
      target: 'builtin' as 'builtin' | 'custom',
    }))
  })

  it('create_novel：建书后广播小说列表变更（不是配置面板）并回执 id/name/path', async () => {
    const capability = capabilityOf('create_novel')
    expect(capability).toBeTruthy()
    const result = await capability!.run({ name: '新书', author: '作者甲' }) as { id: string; name: string; path: string }
    expect(h.createNovel).toHaveBeenCalledWith('/ws', { name: '新书', author: '作者甲' }, '/cfg/app.json')
    expect(h.broadcastNovels).toHaveBeenCalledTimes(1)
    expect(h.broadcastConfig).not.toHaveBeenCalled()
    expect(result.id).toBe('nv-new')
    expect(result.name).toBe('新书')
  })

  it('create_novel 支持 kind/sourceNovelId 跨类型参考；create_screenplay 固定建剧本', async () => {
    const createNovelCap = capabilityOf('create_novel')
    const novelResult = await createNovelCap!.run({ name: '剧甲', kind: 'screenplay', sourceNovelId: 'nv-src' }) as { id: string; kind: string }
    expect(h.createNovel).toHaveBeenCalledWith('/ws', { name: '剧甲', kind: 'screenplay', sourceNovelId: 'nv-src' }, '/cfg/app.json')
    expect(novelResult).toMatchObject({ id: 'nv-new', kind: 'screenplay' })
    await expect(createNovelCap!.run({ kind: 'bad' })).rejects.toThrow('kind 只能是')
    await expect(createNovelCap!.run({ kind: 'invalid-type' })).rejects.toThrow('kind 只能是')

    const screenplayCap = capabilityOf('create_screenplay')
    expect(screenplayCap).toBeTruthy()
    const screenplayResult = await screenplayCap!.run({ name: '短剧甲', author: '作者甲', sourceNovelId: 'nv-src' }) as { id: string; kind: string }
    expect(h.createNovel).toHaveBeenCalledWith('/ws', { name: '短剧甲', author: '作者甲', kind: 'screenplay', sourceNovelId: 'nv-src' }, '/cfg/app.json')
    expect(screenplayResult).toMatchObject({ id: 'nv-new', kind: 'screenplay' })
  })

  it('create_novel / create_screenplay 支持 drafts 复制草稿进新项目，并校验参数形态', async () => {
    h.copyDrafts.mockResolvedValueOnce(2)
    const drafts = [
      { draftName: '构想', fileName: '世界观.md', targetPath: '设计/世界观/核心设定.md' },
      { draftName: '构想', fileName: '总纲.md', targetPath: '总纲/00-总纲.md' },
    ]
    const novel = await capabilityOf('create_novel')!.run({ name: '新书', drafts }) as { draftsCopied?: number }
    expect(h.copyDrafts).toHaveBeenCalledWith(join('/ws', '.inkmind'), '/ws/nv-new', drafts)
    expect(novel.draftsCopied).toBe(2)

    await capabilityOf('create_screenplay')!.run({ drafts: [drafts[0]] })
    expect(h.copyDrafts).toHaveBeenLastCalledWith(join('/ws', '.inkmind'), '/ws/nv-new', [drafts[0]])

    await expect(capabilityOf('create_novel')!.run({ drafts: 'bad' })).rejects.toThrow('drafts 必须是数组')
    await expect(capabilityOf('create_novel')!.run({ drafts: [null] })).rejects.toThrow('drafts[0] 必须是对象')
    await expect(capabilityOf('create_novel')!.run({ drafts: [{ draftName: '构想' }] })).rejects.toThrow('drafts[0] 缺 draftName/fileName/targetPath')

    h.copyDrafts.mockRejectedValueOnce(new Error('目标被占用'))
    await expect(capabilityOf('create_novel')!.run({ name: '新书', drafts: [drafts[0]] }))
      .rejects.toThrow('作品「新书」（nv-new）已创建，但草稿复制失败：目标被占用')
  })

  it('get_writing_params：缺省/空白 novelId 返回工作空间默认；指定作品按项目解析，缺失作品拒绝', async () => {
    const capability = capabilityOf('get_writing_params')
    expect(capability).toBeTruthy()
    await expect(capability!.run({})).resolves.toEqual({ scope: 'global' })
    await expect(capability!.run({ novelId: '   ' })).resolves.toEqual({ scope: 'global' })
    expect(h.globalWriting).toHaveBeenCalledTimes(2)

    h.projectWriting.mockResolvedValueOnce({ scope: 'project', projectId: 'nv-1' })
    await expect(capability!.run({ novelId: ' nv-1 ' })).resolves.toEqual({ scope: 'project', projectId: 'nv-1' })
    expect(h.projectWriting).toHaveBeenCalledWith('/ws/nv-1', 'novel', 'nv-1')

    h.novel = null
    await expect(capability!.run({ novelId: 'missing' })).rejects.toThrow('作品不存在：missing')
  })

  it('创作事务与治理能力执行体可直接调用（同名能力转发到既有事务实现）', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['script', { action: 'bad' }],
      ['chapter_write', {}],
      ['chapter_patch', {}],
      ['chapter_begin', {}],
      ['chapter_append', {}],
      ['chapter_commit', {}],
      ['chapter_abort', {}],
      ['generate_image', {}],
      ['count_words', {}],
      ['inspect_body', {}],
      ['check_chapter_titles', { scope: 'bad' }],
      ['save_draft', {}],
      ['run_skill_script', {}],
      ['rename_scan', {}],
      ['update_app_settings', {}],
      ['update_mcp_config', {}],
      ['manage_skills', {}],
    ]
    for (const [name, input] of cases) {
      const capability = capabilityOf(name)
      expect(capability, `缺少能力 ${name}`).toBeTruthy()
      await expect(capability!.run(input), name).rejects.toThrow()
    }
  })

  it('set_setting：websearch 保存后热重挂联网搜索工具栈，不误发 skillBindings 广播', async () => {
    const capability = capabilityOf('set_setting')
    expect(capability).toBeTruthy()
    const result = await capability!.run({ namespace: 'websearch', section: { provider: 'bing', searxngInstances: ['http://127.0.0.1:8888'] } })
    expect(h.savePublicSettings).toHaveBeenCalledWith('websearch', { provider: 'bing', searxngInstances: ['http://127.0.0.1:8888'] })
    expect(h.reloadWebTools).toHaveBeenCalledTimes(1)
    expect(h.broadcastConfig).not.toHaveBeenCalled()
    expect(result).toEqual({ success: true, namespace: 'websearch' })
  })

  it('set_setting：websearch 热重挂失败只留痕，不掀翻已落盘的保存回执', async () => {
    h.reloadWebTools.mockRejectedValueOnce(new Error('热重挂失败'))
    await expect(capabilityOf('set_setting')!.run({ namespace: 'websearch', section: { lang: 'en' } }))
      .resolves.toEqual({ success: true, namespace: 'websearch' })
    expect(h.broadcastConfig).not.toHaveBeenCalled()
  })

  it('set_setting：writing / builtin-tools 广播 writingParams，mcp 广播 skillBindings', async () => {
    await capabilityOf('set_setting')!.run({ namespace: 'writing', section: { chapterWords: { min: 2000, max: 3000 } } })
    expect(h.broadcastConfig).toHaveBeenLastCalledWith('writingParams')
    await capabilityOf('set_setting')!.run({ namespace: 'builtin-tools', section: { enabled: { zhuque: true } } })
    expect(h.broadcastConfig).toHaveBeenLastCalledWith('writingParams')
    await capabilityOf('set_setting')!.run({ namespace: 'mcp', section: { servers: {} } })
    expect(h.broadcastConfig).toHaveBeenLastCalledWith('skillBindings')
    expect(h.reloadWebTools).not.toHaveBeenCalled()
  })

  it('update_tool_bindings：委派统一编排器并广播工具绑定变更', async () => {
    const capability = capabilityOf('update_tool_bindings')
    expect(capability).toBeTruthy()
    const result = await capability!.run({ agentId: 'novel-general', toolNames: ['read', 'write'] }) as { agentId: string; toolNames: string[] }
    expect(h.updateToolBindings).toHaveBeenCalledWith(join('/ws', '.inkmind'), 'novel-general', ['read', 'write'])
    expect(h.broadcastConfig).toHaveBeenCalledWith('skillBindings')
    expect(result).toEqual({ agentId: 'novel-general', toolNames: ['read', 'write'] })
  })

  it('update_tool_bindings：自定义代理按 customAgents 广播（面板刷新域不同）', async () => {
    h.updateToolBindings.mockResolvedValueOnce({
      agentId: 'my-agent', label: '我的代理', toolNames: ['read'], target: 'custom',
    })
    const capability = capabilityOf('update_tool_bindings')
    const result = await capability!.run({ agentId: 'my-agent', toolNames: ['read'] })
    expect(result).toEqual({ agentId: 'my-agent', toolNames: ['read'] })
    expect(h.broadcastConfig).toHaveBeenCalledWith('customAgents')
  })

  it('update_tool_bindings：代理 ID 无效 → 中文原因（不广播）', async () => {
    h.updateToolBindings.mockRejectedValueOnce(new Error('代理 ID 无效: nope'))
    const capability = capabilityOf('update_tool_bindings')
    await expect(capability!.run({ agentId: 'nope', toolNames: [] })).rejects.toThrow(/代理 ID 无效/)
    expect(h.broadcastConfig).not.toHaveBeenCalled()
  })

  it('update_tool_bindings：缺 toolNames / 非字符串数组即拒绝（不得静默清空该代理绑定）', async () => {
    const capability = capabilityOf('update_tool_bindings')
    await expect(capability!.run({ agentId: 'novel-general' })).rejects.toThrow(/工具名清单无效/)
    await expect(capability!.run({ agentId: 'novel-general', toolNames: 'read' })).rejects.toThrow(/工具名清单无效/)
    await expect(capability!.run({ agentId: 'novel-general', toolNames: ['read', 1] })).rejects.toThrow(/工具名清单无效/)
    expect(h.updateToolBindings).not.toHaveBeenCalled()
  })

  it('list_files / list_novel_files 不暴露 .inkmind 配置树', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-cap-files-'))
    const novelPath = join(root, 'nv-1')
    await mkdir(join(root, '.inkmind'), { recursive: true })
    await mkdir(join(novelPath, '.inkmind'), { recursive: true })
    await mkdir(join(novelPath, C().dirNames.mainText), { recursive: true })
    await writeFile(join(root, '总纲.md'), '总纲', 'utf-8')
    await writeFile(join(root, '.inkmind', 'secret.md'), '配置', 'utf-8')
    await writeFile(join(novelPath, '.inkmind', 'secret.md'), '配置', 'utf-8')
    await writeFile(join(novelPath, C().dirNames.mainText, '0001-甲.txt'), '正文', 'utf-8')
    const savedRoot = h.root
    const savedNovel = h.novel
    h.root = root
    h.novel = { id: 'nv-1', name: '书甲', path: novelPath }
    try {
      const entries = await capabilityOf('list_files')!.run({}) as { entries: string[] }
      // 原始条目名保留扩展名，供调用方直接拼出 read_file/script 可用的相对路径
      expect(entries.entries).toContain('总纲.md')
      expect(entries.entries).not.toContain('.inkmind')
      const files = await capabilityOf('list_novel_files')!.run({ novelId: 'nv-1' }) as { files: string[] }
      expect(files.files).toContain(`${C().dirNames.mainText}/0001-甲.txt`)
      expect(files.files.every(path => !path.split('/').some(segment => segment.toLowerCase() === '.inkmind'))).toBe(true)
    } finally {
      h.root = savedRoot
      h.novel = savedNovel
      await rm(root, { recursive: true, force: true })
    }
  })

  it('list_skills withTree 隐藏停用的单文件技能（不泄漏停用包）并带出启用态', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-cap-skills-'))
    const agentDir = join(root, '.inkmind')
    const skillsDir = join(agentDir, C().paths.skillsDir)
    const agentsDir = join(agentDir, C().paths.agentDir)
    await mkdir(skillsDir, { recursive: true })
    await mkdir(agentsDir, { recursive: true })
    await writeFile(join(skillsDir, 'active-skill.md'), '---\nname: 启用技能\ndescription: 启用\n---\n正文', 'utf-8')
    await writeFile(join(skillsDir, 'offline-skill.md'), '---\nname: 停用技能\ndescription: 停用\n---\n正文', 'utf-8')
    await writeFile(join(agentsDir, C().paths.skillBindingsFile), JSON.stringify({
      bindings: {}, disabled: ['offline-skill'],
    }), 'utf-8')
    const savedRoot = h.root
    h.root = root
    try {
      const tree = await capabilityOf('list_skills')!.run({ withTree: true }) as {
        skills: Array<{ key: string; path: string; skill?: { disabledState?: string } }>
      }
      expect(tree.skills.map(node => node.key)).toEqual(['active-skill'])
      expect(tree.skills[0]).toMatchObject({ path: 'active-skill.md', skill: { disabledState: 'on' } })
    } finally {
      h.root = savedRoot
      await rm(root, { recursive: true, force: true })
    }
  })
})
