/**
 * 全局恢复出厂设置（fs 层清盘与重种子）单元测试
 *
 * 契约（AGENTS.md §3.10 工作空间语义 + 产品需求）：
 * - 清除 .inkmind 下的全部条目，
 *   清盘后复用出厂种子链路重种子（与「删除整个 .inkmind = 恢复出厂」同源结果）；
 * - 工作空间根 AGENTS.md 删除并由出厂种子重新落盘；对话附件目录（attachments / cache/attachments）清除；
 * - 应用配置仅复位界面偏好字段，workspaceRoot 与 novels 记录保留；
 * - 小说产物（含书内 .inkmind 版本历史）全程不触碰；
 * - 前置校验（配置可读 / .inkmind 位置合法）先于任何删除；单项清除失败只留痕继续。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

// Mock electron's app.getPath（userData = 临时目录，config.json 落在其中）
const { mockGetPath } = vi.hoisted(() => ({ mockGetPath: vi.fn() }))
vi.mock('electron', () => ({
  app: { getPath: (...args: unknown[]) => mockGetPath(...args) },
}))

// rm 失败注入缝（确定性覆盖单项清除失败分支；其余 fs 走真实实现）。
// 按精确路径触发 EBUSY：Windows 句柄占用在真实环境里正是这个形状。
const rmGate = vi.hoisted(() => ({ failPaths: new Set<string>() }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (rmGate.failPaths.has(String(target))) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return actual.rm(target, options)
    },
  }
})

// 配置目录监听：恢复出厂清盘前必须停（Windows 子目录句柄会让删除 EPERM），完成后重挂。
// 单测只关心编排（真实监听由 workspace-config-watch 自己的用例覆盖）。
const mockRestartConfigWatch = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../../src/main/settings/workspace-config-watch.js', () => ({
  stopWorkspaceConfigWatch: vi.fn(),
  restartWorkspaceConfigWatch: mockRestartConfigWatch,
}))

import { resetWorkspaceToFactory } from '../../../src/main/fs/factory-reset'
import { C } from '../../../src/shared/app-config'

const INKMIND = '.inkmind'

/** 一份结构合法的自定义代理配置（含特征串，供清除/保留断言；配置修复判完好不覆盖） */
const CUSTOM_AGENT_PRESETS = [
  '# 自定义基础提示词',
  '- id: inkmind-system-prompt',
  "  name: '@deepseek-ai/dsh-system-prompt'",
  '  config:',
  "    personaSuffix: '自定义基础提示词'",
  '',
].join('\n')

describe('resetWorkspaceToFactory（恢复出厂设置）', () => {
  let tmpDir: string
  let wsRoot: string

  beforeEach(async () => {
    rmGate.failPaths.clear()
    tmpDir = await mkdtemp(join(tmpdir(), 'factory-reset-'))
    mockGetPath.mockReturnValue(tmpDir)
    wsRoot = join(tmpDir, 'workspace')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(
      join(tmpDir, 'config.json'),
      JSON.stringify({
        workspaceRoot: wsRoot,
        novels: [{ id: 'n1', name: '示例书', path: join(wsRoot, 'n1'), createdAt: 'x', lastOpenedAt: null, chapterCount: 1 }],
        uiPreferences: { themeVariant: 'dark', themePalette: 'amber' },
        defaultAuthorName: '旧作者名',
      }),
      'utf-8',
    )
  })

  afterEach(async () => {
    rmGate.failPaths.clear()
    await rmWithRetry(tmpDir)
  })

  /** 造一个含全部自定义形态的工作空间：自定义配置 / 自装技能 / 凭据 / 会话 / 残留文件 + 小说产物 */
  async function seedCustomWorkspace(): Promise<void> {
    const inkmindDir = join(wsRoot, INKMIND)
    await mkdir(join(inkmindDir, C().paths.agentDir), { recursive: true })
    await mkdir(join(inkmindDir, C().paths.skillsDir, 'user-skill'), { recursive: true })
    await mkdir(join(inkmindDir, C().paths.localDir), { recursive: true })
    await mkdir(join(inkmindDir, C().paths.sessionsDir), { recursive: true })
    await writeFile(join(inkmindDir, C().paths.agentPresetsFile), CUSTOM_AGENT_PRESETS, 'utf-8')
    await writeFile(join(inkmindDir, C().paths.settingsFile), 'inkmind-mcp:\n  servers: {}\n', 'utf-8')
    await writeFile(join(inkmindDir, C().paths.localDir, C().paths.authFile), '{"openai":"密文"}', 'utf-8')
    await writeFile(join(inkmindDir, C().paths.sessionsDir, 'x.jsonl'), 'session-data', 'utf-8')
    await writeFile(join(inkmindDir, C().paths.skillsDir, 'user-skill', 'SKILL.md'), '# 自装技能', 'utf-8')
    await writeFile(join(inkmindDir, C().paths.workspaceSeedMarkerFile), JSON.stringify({ seededAt: 'x', seededSkills: [] }), 'utf-8')
    await writeFile(join(inkmindDir, '用户残留文件.txt'), 'stray', 'utf-8')
    // 工作空间根：AGENTS.md 自定义 + 对话附件 + 缓存（含非附件内容）+ 日志
    await writeFile(join(wsRoot, C().paths.workspaceInstructionsFile), '# 自定义指令\n文风基线：冷硬。', 'utf-8')
    await mkdir(join(wsRoot, 'attachments', 'v1'), { recursive: true })
    await writeFile(join(wsRoot, 'attachments', 'v1', 'img.png'), 'image', 'utf-8')
    await mkdir(join(wsRoot, 'cache', 'attachments'), { recursive: true })
    await writeFile(join(wsRoot, 'cache', 'attachments', 'cache.bin'), 'cache', 'utf-8')
    await writeFile(join(wsRoot, 'cache', 'keep.txt'), 'keep', 'utf-8')
    await mkdir(join(wsRoot, 'logs'), { recursive: true })
    await writeFile(join(wsRoot, 'logs', 'main.log'), 'log', 'utf-8')
    // 小说产物（含书内 .inkmind 版本历史）：全程不得触碰
    const novelDir = join(wsRoot, 'n1')
    await mkdir(join(novelDir, '正文'), { recursive: true })
    await mkdir(join(novelDir, INKMIND, 'history'), { recursive: true })
    await writeFile(join(novelDir, '正文', '0001-开端.txt'), '第一章正文', 'utf-8')
    await writeFile(join(novelDir, INKMIND, 'history', 'index.json'), 'history', 'utf-8')
  }

  it('清盘全部自定义设置并重种子；小说产物原样保留', async () => {
    await seedCustomWorkspace()
    const report = await resetWorkspaceToFactory(wsRoot)
    const inkmindDir = join(wsRoot, INKMIND)

    // .inkmind：自定义条目与用户残留清除、出厂文件重新就位
    expect(report.failures).toEqual([])
    expect(report.removedEntries).toEqual(
      expect.arrayContaining([
        C().paths.agentPresetsFile,
        C().paths.settingsFile,
        C().paths.localDir,
        C().paths.sessionsDir,
        C().paths.skillsDir,
        C().paths.agentDir,
        C().paths.workspaceSeedMarkerFile,
        '用户残留文件.txt',
      ]),
    )
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, 'user-skill'))).toBe(false)
    expect(existsSync(join(inkmindDir, '用户残留文件.txt'))).toBe(false)
    expect(existsSync(join(inkmindDir, C().paths.settingsFile))).toBe(false)
    // 重种子：自定义代理配置被出厂内容替换、种子标记重建、目录骨架补齐
    const presets = await readFile(join(inkmindDir, C().paths.agentPresetsFile), 'utf-8')
    expect(presets).not.toContain('自定义基础提示词')
    expect(existsSync(join(inkmindDir, C().paths.workspaceSeedMarkerFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.localDir))).toBe(true)
    // AGENTS.md 重置为出厂（作者内容不保留，报告如实记录）
    expect(report.agentsMdRemoved).toBe(true)
    expect(await readFile(join(wsRoot, C().paths.workspaceInstructionsFile), 'utf-8')).not.toContain('文风基线：冷硬')

    // 对话附件与其缓存清除；cache 内的其它内容保留
    expect(existsSync(join(wsRoot, 'attachments'))).toBe(false)
    expect(existsSync(join(wsRoot, 'cache', 'attachments'))).toBe(false)
    expect(existsSync(join(wsRoot, 'cache', 'keep.txt'))).toBe(true)

    // 小说产物与日志不动
    expect(await readFile(join(wsRoot, 'n1', '正文', '0001-开端.txt'), 'utf-8')).toBe('第一章正文')
    expect(await readFile(join(wsRoot, 'n1', INKMIND, 'history', 'index.json'), 'utf-8')).toBe('history')
    expect(existsSync(join(wsRoot, 'logs', 'main.log'))).toBe(true)

    // 应用配置：界面偏好复位；workspaceRoot 与 novels 记录保留
    const config = JSON.parse(await readFile(join(tmpDir, 'config.json'), 'utf-8')) as {
      workspaceRoot: string
      novels: Array<{ name: string }>
      uiPreferences: Record<string, unknown>
      defaultAuthorName: string
    }
    expect(config.workspaceRoot).toBe(wsRoot)
    expect(config.novels.map(novel => novel.name)).toEqual(['示例书'])
    expect(config.uiPreferences).toEqual({})
    expect(config.defaultAuthorName).toBe('')
  }, 60_000)

  it('幂等：连续执行两次结果稳定（第二次无失败、出厂面不变）', async () => {
    await seedCustomWorkspace()
    await resetWorkspaceToFactory(wsRoot)
    const second = await resetWorkspaceToFactory(wsRoot)
    expect(second.failures).toEqual([])
    expect(existsSync(join(wsRoot, INKMIND, C().paths.workspaceSeedMarkerFile))).toBe(true)
  }, 60_000)

  it('.inkmind 缺失（异常态）：按已清盘处理，直接重种子出全集', async () => {
    const report = await resetWorkspaceToFactory(wsRoot)
    expect(report.removedEntries).toEqual([])
    expect(report.agentsMdRemoved).toBe(false)
    expect(existsSync(join(wsRoot, INKMIND, C().paths.workspaceSeedMarkerFile))).toBe(true)
  }, 60_000)

  it('应用配置损坏：前置校验中止且不动任何文件', async () => {
    await seedCustomWorkspace()
    await writeFile(join(tmpDir, 'config.json'), '{ 损坏', 'utf-8')
    await expect(resetWorkspaceToFactory(wsRoot)).rejects.toThrow('损坏')
    // .inkmind 自定义内容与对话附件原封不动（校验先于任何删除）
    expect(await readFile(join(wsRoot, INKMIND, C().paths.agentPresetsFile), 'utf-8')).toContain('自定义基础提示词')
    expect(existsSync(join(wsRoot, 'attachments'))).toBe(true)
    expect(existsSync(join(wsRoot, C().paths.workspaceInstructionsFile))).toBe(true)
  }, 60_000)

  it('.inkmind 被目录联接占据：fail-closed 拒绝，绝不穿透链接删除', async () => {
    const outside = join(tmpDir, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'victim.txt'), 'outside', 'utf-8')
    await symlink(outside, join(wsRoot, INKMIND), 'junction')
    await expect(resetWorkspaceToFactory(wsRoot)).rejects.toThrow('链接')
    expect(await readFile(join(outside, 'victim.txt'), 'utf-8')).toBe('outside')
  }, 60_000)

  it('单项清除失败（句柄占用 rm 注入）：保留现场并计入 failures，其余条目与重种子照常完成', async () => {
    await seedCustomWorkspace()
    const inkmindDir = join(wsRoot, INKMIND)
    const presetsPath = join(inkmindDir, C().paths.agentPresetsFile)
    const agentsMdPath = join(wsRoot, C().paths.workspaceInstructionsFile)
    const attachmentsPath = join(wsRoot, 'attachments')
    rmGate.failPaths.add(presetsPath)
    rmGate.failPaths.add(agentsMdPath)
    rmGate.failPaths.add(attachmentsPath)

    const report = await resetWorkspaceToFactory(wsRoot)

    expect(report.failures.map(failure => failure.target).sort()).toEqual(
      [`${INKMIND}/${C().paths.agentPresetsFile}`, C().paths.workspaceInstructionsFile, 'attachments'].sort(),
    )
    // 失败条目保留现场（无论内容还是形态都不动；结构合法的自定义配置不会被配置修复覆盖）
    expect(await readFile(presetsPath, 'utf-8')).toContain('自定义基础提示词')
    expect(await readFile(agentsMdPath, 'utf-8')).toContain('文风基线：冷硬')
    expect(existsSync(join(attachmentsPath, 'v1', 'img.png'))).toBe(true)
    expect(report.agentsMdRemoved).toBe(false)
    // 其余条目照常清除，重种子完成（出厂种子标记重建）
    expect(existsSync(join(inkmindDir, '用户残留文件.txt'))).toBe(false)
    expect(existsSync(join(inkmindDir, C().paths.workspaceSeedMarkerFile))).toBe(true)
  }, 60_000)

  it('.inkmind 内的目录联接条目 fail-closed：不删链接指向的目标，其余条目照常清除', async () => {
    await seedCustomWorkspace()
    const inkmindDir = join(wsRoot, INKMIND)
    const outside = join(tmpDir, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'precious.txt'), 'precious', 'utf-8')
    await symlink(outside, join(inkmindDir, 'linked-dir'), 'junction')

    const report = await resetWorkspaceToFactory(wsRoot)

    expect(report.failures.map(failure => failure.target)).toEqual([`${INKMIND}/linked-dir`])
    expect(existsSync(join(inkmindDir, 'linked-dir'))).toBe(true)
    expect(await readFile(join(outside, 'precious.txt'), 'utf-8')).toBe('precious')
    // 其余条目照常清除
    expect(existsSync(join(inkmindDir, '用户残留文件.txt'))).toBe(false)
  }, 60_000)

  it('点文件名同样按普通条目清除（无保留清单例外）', async () => {
    const inkmindDir = join(wsRoot, INKMIND)
    await mkdir(inkmindDir, { recursive: true })
    await writeFile(join(inkmindDir, '.legacy-state'), 'stale', 'utf-8')

    const report = await resetWorkspaceToFactory(wsRoot)

    expect(report.removedEntries).toContain('.legacy-state')
    expect(existsSync(join(inkmindDir, '.legacy-state'))).toBe(false)
  }, 60_000)

  it('配置目录监听重挂失败只留痕：清盘结果不受影响', async () => {
    await seedCustomWorkspace()
    mockRestartConfigWatch.mockRejectedValueOnce(new Error('watch 不可用'))
    const report = await resetWorkspaceToFactory(wsRoot)
    expect(report.removedEntries.length).toBeGreaterThan(0)
    expect(existsSync(join(wsRoot, INKMIND, '用户残留文件.txt'))).toBe(false)
    expect(mockRestartConfigWatch).toHaveBeenCalled()
  }, 60_000)
})
