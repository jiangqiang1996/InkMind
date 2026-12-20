/**
 * dsh 工具层文件操作契约：
 * 文件操作只影响当前会话的文件域（cwd）内的文件，外部文件最多只读、没有写权限。
 * 路径围栏本体（validatePath / WorkspaceBoundaryError）用例见 tests/unit/fs/path-fence.spec.ts。
 *
 * 权限模型下没有按代理区分的读/写路径范围：read/write 的围栏一律以 identity.cwd 为根，
 * 工具可用性只由绑定清单 identity.allowedTools 决定（guard 层，不在本份的执行器直调路径上）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createChapterWriteTool, createRunSkillScriptTool, setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import { existsSync } from 'node:fs'
import { loadAgentToolBindings, resolveAllowedTools } from '../../../src/main/agent/tool-binding'
import { seedWorkspaceDefaults } from '../../../src/main/fs/workspace-seed'
import { C } from '../../../src/shared/app-config'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { RunSkillScriptOptions } from '../../../src/main/agent/skill-script-runner'
import { rmWithRetry } from '../../helpers/cleanup'

// run_skill_script 用例只关心工具层的脚本定位与参数装配：运行器以桩替换，
// 记录入参（scriptPath/args/cwd）并返回固定成功结果（fork 子进程语义由 skill-script-runner.spec 覆盖）
const { mockRunSkillScript, mockWorkspaceRoot, mockAppConfig } = vi.hoisted(() => ({
  mockRunSkillScript: vi.fn(),
  mockWorkspaceRoot: { current: '' as string | null },
  // 小说记录真源（userData/config.json）：章节归属重键用例按临时目录切换
  mockAppConfig: { current: '' as string },
}))
vi.mock('../../../src/main/agent/skill-script-runner', () => ({ runSkillScript: mockRunSkillScript }))

// 技能绑定门控（run_skill_script 第二道执法）经 resolveSkillsForAgent 读工作空间配置：
// 工作空间根随用例临时目录切换
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return {
    ...actual,
    getWorkspaceRoot: async () => mockWorkspaceRoot.current,
    getAppConfigPath: () => mockAppConfig.current,
  }
})

describe('章节事务的小说归属重键（全局会话写 <小说目录>/正文/…）', () => {
  let root: string
  let novelDir: string
  const tool = createChapterWriteTool()

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'inkmind-chapter-key-'))
    novelDir = join(root, 'novel-a')
    await mkdir(join(novelDir, '正文'), { recursive: true })
    // 小说记录真源 = userData 根 config.json（getAppConfigDir 不加 .inkmind 段）
    mockAppConfig.current = join(root, 'config.json')
    await writeFile(mockAppConfig.current, JSON.stringify({
      novels: [{ id: 'novel-a', name: '甲书', path: novelDir }],
    }), 'utf-8')
    mockWorkspaceRoot.current = root
  })

  afterEach(async () => {
    await rmWithRetry(root)
  })

  it('全局会话按首段命中小说记录：落点、写执法与草稿归属都落在书里', async () => {
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'global',
      cwd: root,
      agentDir: novelDir,
      scope: {
        novelId: C().globalAssistant.sessionId,
        sessionId: 'gs',
        taskId: 'gt',
        hostSurface: 'list',
      },
      allowedTools: ['chapter_write'],
    })
    const out = await tool.execute(
      { file_path: 'novel-a/正文/0001-开端.txt', content: '开端\n第一段。' },
      { agent } as unknown as ToolRunContext,
    ) as string
    expect(out).not.toContain('EAGENT_')
    // 实际落盘在小说的 正文/ 下（不是工作空间根）
    expect(existsSync(join(novelDir, '正文', '0001-开端.txt'))).toBe(true)
    expect(existsSync(join(root, 'novel-a', '正文', '0001-开端.txt'))).toBe(true)
  })

  it('未命中小说记录时保持会话自身归属（非正文路径照常被拒）', async () => {
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'global',
      cwd: root,
      agentDir: novelDir,
      scope: {
        novelId: C().globalAssistant.sessionId,
        sessionId: 'gs',
        taskId: 'gt',
        hostSurface: 'list',
      },
      allowedTools: ['chapter_write'],
    })
    const out = await tool.execute(
      { file_path: '临时/草稿.txt', content: '不是正文' },
      { agent } as unknown as ToolRunContext,
    ) as string
    expect(out).toContain('EAGENT_')
  })
})

describe('run_skill_script 工作空间技能脚本可执行（种子工作空间）', () => {
  let workspaceRoot: string
  let agentDir: string
  let captured: RunSkillScriptOptions | null
  const tool = createRunSkillScriptTool()

  beforeEach(async () => {
    // 工作空间根 + .inkmind：技能真源在工作空间 .inkmind/skills/（出厂技能经种子复制而来）
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-skill-script-'))
    agentDir = join(workspaceRoot, '.inkmind')
    await mkdir(agentDir, { recursive: true })
    mockWorkspaceRoot.current = workspaceRoot
    captured = null
    mockRunSkillScript.mockReset()
    mockRunSkillScript.mockImplementation(async (options: RunSkillScriptOptions) => {
      captured = options
      return { exitCode: 0, stdout: 'P0:0\n', stderr: '' }
    })
  })

  afterEach(async () => {
    await rmWithRetry(workspaceRoot)
  })

  /** 以 writer 身份执行工具：绑定清单经 loadAgentToolBindings 真实加载（出厂绑定表来自工作空间文件/出厂回退） */
  async function runAsWriter(params: Record<string, unknown>): Promise<string> {
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'novel-writer',
      cwd: workspaceRoot,
      agentDir,
      scope: { novelId: 'n', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      // 技能依赖闸门按会话最终工具面裁决：plot-threads 声明 read/write/run_skill_script，三者都要在
      allowedTools: await resolveAllowedTools(await loadAgentToolBindings(agentDir, 'novel-writer'), ['read', 'write', 'run_skill_script']),
    })
    return tool.execute(params, { agent } as unknown as ToolRunContext) as Promise<string>
  }

  it('种子工作空间后 writer 可执行工作空间副本的技能脚本', async () => {
    // 出厂技能 = 种子进 .inkmind/skills 的普通工作空间技能（真实捆绑 defaults/ 经 seedWorkspaceDefaults 复制）
    await seedWorkspaceDefaults(workspaceRoot, agentDir)
    // 委派权限收敛：writer 属非委派代理，委派工具族一律不在绑定清单内（通用代理以外恒无）
    for (const name of C().agents.delegationToolNames) {
      expect([...(await loadAgentToolBindings(agentDir, 'novel-writer'))]).not.toContain(name)
    }
    const text = await runAsWriter({ skillId: 'plot-threads', script: 'scripts/ledger-check.mjs', args: [] })
    const outcome = JSON.parse(text) as { exitCode: number | null }
    expect(outcome.exitCode).toBe(0)
    // 脚本定位到工作空间技能副本（不再查捆绑内置目录）
    expect(captured?.scriptPath.replace(/\\/g, '/')).toContain('.inkmind/skills/plot-threads/scripts/ledger-check.mjs')
    expect(captured?.cwd).toBe(workspaceRoot)
  })

  it('未安装技能报中文错误且非崩溃', async () => {
    // 空工作空间无种子：技能真源仅工作空间 .inkmind/skills 与全局 ~/.inkmind/skills，两处皆无 → EAGENT_PATH
    const text = await runAsWriter({ skillId: 'not-installed', script: 'scripts/x.mjs' })
    expect(JSON.parse(text).code).toBe('EAGENT_PATH')
    expect(captured).toBeNull()
  })
})