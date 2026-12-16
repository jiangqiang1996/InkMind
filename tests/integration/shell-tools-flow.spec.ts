/**
 * 官方系统命令工具栈（dsh-shell 家族）真实装配集成测试：
 * 与 dsh-runtime 的引导挂载同一组官方插件、同一配置口径（dsh-shell-env +
 * 平台执行器 + 平台工具），验证七件事：
 *   S1 平台工具注册进 registry（Windows=pwsh / 其余=bash，模型可见面），对侧工具不注册；
 *   S2 工具执行面真实跑一条系统命令并回传 stdout（进程生命周期归官方执行器）；
 *   S3 「删除文件」这一产品诉求的真实链路：临时文件经工具删除后磁盘确实不存在
 *      （材料迁移场景的最小可用性证明，不做任何宿主围栏断言——shell 本身无围栏）；
 *   S4 缺 description 的调用按官方契约拒绝（参数闸门在位）；
 *   S5 会话 cwd 是相对路径命令的工作目录（dsh session header.cwd = 小说/工作空间目录，
 *      材料迁移的「相对路径删除」依赖它，且执行器配置刻意不提供 cwd 兜底）；
 *   S6 模型显式 workdir 参数覆盖工作目录；
 *   S7 非零退出是结果不是工具错误（官方契约：返回 [exit code: N] 供模型解读）。
 * 全程离线：只执行本机 shell 内建命令，不触网。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'

const { state } = vi.hoisted(() => ({ state: { userData: '' } }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: vi.fn(() => state.userData), getVersion: vi.fn(() => '0.1.0'), isPackaged: false },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

import { Context } from '@deepseek-ai/cordis'
import * as dshPrompt from '@deepseek-ai/dsh-system-prompt'
import * as dshTools from '@deepseek-ai/dsh-tools'
import * as dshSessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as dshSessionProjection from '@deepseek-ai/dsh-session-projection'
import * as dshToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as dshShellEnv from '@deepseek-ai/dsh-shell-env'
import * as dshPwshLocal from '@deepseek-ai/dsh-pwsh-local'
import * as dshToolPwsh from '@deepseek-ai/dsh-tool-pwsh'
import * as dshBashLocal from '@deepseek-ai/dsh-bash-local'
import * as dshToolBash from '@deepseek-ai/dsh-tool-bash'
import { C } from '../../src/shared/app-config.js'

const isWindows = process.platform === 'win32'
const SHELL_TOOL = isWindows ? 'pwsh' : 'bash'

interface ToolExecutionOutcome {
  isError: boolean
  content: Array<{ type: string; text?: string }>
}

interface ToolsRegistry {
  getAll(): Array<{ name: string }>
  execute(input: {
    calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
    signal: AbortSignal
    agent?: unknown
  }): Promise<{ results: Array<{ callId: string; result: ToolExecutionOutcome }> }>
}

let root: string
let ctx: Context

function registry(): ToolsRegistry {
  const svc = ctx.get('tools' as never) as ToolsRegistry | undefined
  if (!svc) throw new Error('tools 服务未就绪')
  return svc
}

/** 插件包入口解析：ESM namespace 的 default 即插件工厂（与 dsh-runtime 的 mount 同口径） */
function resolvePlugin(mod: unknown): unknown {
  return (mod as { default?: unknown } | null)?.default ?? mod
}

function mount(plugin: unknown, config?: unknown): void {
  ctx.plugin(resolvePlugin(plugin) as never, config as never)
}

/** 最小 agent 桩：官方工具只读 exec.agent.session.header.cwd 解析工作目录（与真实会话同形） */
function agentAt(cwd: string): unknown {
  return { id: 'shell-int-agent', session: { header: { cwd } } }
}

async function executeShellTool(args: Record<string, unknown>, agent?: unknown): Promise<ToolExecutionOutcome> {
  const batch = await registry().execute({
    calls: [{
      type: 'tool-call',
      id: `shell-int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: SHELL_TOOL,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
    ...(agent === undefined ? {} : { agent }),
  })
  return batch.results[0]!.result
}

function textOf(outcome: ToolExecutionOutcome): string {
  return outcome.content.map(block => block.text ?? '').join('\n')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-shell-int-'))
  state.userData = join(root, 'userdata')
  await mkdir(state.userData, { recursive: true })
  ctx = new Context()
  mount(dshSessionDataPersisted)
  mount(dshSessionProjection)
  mount(dshPrompt, { includeHarnessIdentity: false })
  mount(dshTools)
  mount(dshToolRegistryNative)
  // dsh 0.3 的 shell 工具经 workingDirectory.ensure(agent) 解析会话 cwd；集成测试不建完整 Agent，
  // 只提供与会话 header 同源的最小解析契约（真实运行时挂载官方 dsh-working-directory）。
  ctx.provide('workingDirectory', { ensure: async (agent: { session: { header: { cwd?: string } } }) => agent.session.header.cwd ?? root })
  // ctx.subprocess 必须先注册：执行器注入它（与 dsh-runtime 引导同序）
  new LocalSubprocessRuntime(ctx)
  mount(dshShellEnv, { dshHome: root })
  const shell = C().shell
  // 刻意不提供执行器级 cwd：S5/S6 证明工作目录来自会话头/显式 workdir，而非进程默认目录
  mount(isWindows ? dshPwshLocal : dshBashLocal, {
    timeoutMs: shell.timeoutMs,
    maxTimeoutMs: shell.maxTimeoutMs,
    maxOutputBytes: shell.maxOutputBytes,
    maxSpillBytes: shell.maxSpillBytes,
    graceMs: shell.graceMs,
  })
  mount(isWindows ? dshToolPwsh : dshToolBash, { enableRunInBackground: shell.runInBackground })
  await vi.waitFor(() => expect(registry().getAll().map(schema => schema.name)).toContain(SHELL_TOOL), { timeout: 15_000 })
}, 60_000)

afterEach(async () => {
  if (ctx) await ctx.fiber.dispose().catch(() => undefined)
  await rmWithRetry(root)
}, 60_000)

describe('官方系统命令工具栈（平台执行器 + 平台工具真实装配）', () => {
  it('S1: 平台工具注册进 registry；平台对侧工具不注册', () => {
    const names = registry().getAll().map(schema => schema.name)
    expect(names).toContain(SHELL_TOOL)
    const foreign = isWindows ? 'bash' : 'pwsh'
    expect(names).not.toContain(foreign)
  })

  it('S2: 执行一条系统命令并回传 stdout', async () => {
    const command = isWindows ? 'Write-Output inkmind-shell-ok' : 'echo inkmind-shell-ok'
    const outcome = await executeShellTool({ command, description: '输出集成探针标记' })
    expect(outcome.isError).toBe(false)
    expect(textOf(outcome)).toContain('inkmind-shell-ok')
  }, 60_000)

  it('S3: 迁移场景的最小闭环——材料文件经工具删除后磁盘确实消失', async () => {
    const material = join(root, '不符合结构-材料.txt')
    await writeFile(material, '待迁移的材料残留\n', 'utf-8')
    expect((await stat(material)).isFile()).toBe(true)

    const command = isWindows
      ? `Remove-Item -LiteralPath '${material}' -Force`
      : `rm -f -- '${material}'`
    const outcome = await executeShellTool({ command, description: '删除待迁移的材料残留' })
    expect(outcome.isError).toBe(false)
    await expect(stat(material)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)

  it('S4: 缺 description 的调用按官方契约拒绝（参数闸门在位）', async () => {
    const outcome = await executeShellTool({ command: isWindows ? 'Write-Output x' : 'echo x' })
    expect(outcome.isError).toBe(true)
    expect(textOf(outcome)).toMatch(/description/)
  }, 60_000)

  it('S5: 会话 cwd 即相对路径命令的工作目录（材料迁移的相对路径删除）', async () => {
    const material = join(root, '迁移残留-相对路径.txt')
    await writeFile(material, '相对路径材料\n', 'utf-8')
    const command = isWindows
      ? "Remove-Item -LiteralPath '迁移残留-相对路径.txt' -Force"
      : "rm -f -- '迁移残留-相对路径.txt'"
    const outcome = await executeShellTool({ command, description: '按会话目录删除相对路径材料' }, agentAt(root))
    expect(outcome.isError).toBe(false)
    await expect(stat(material)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)

  it('S6: 显式 workdir 参数覆盖工作目录', async () => {
    const workdir = join(root, '子目录')
    await mkdir(workdir, { recursive: true })
    const material = join(workdir, '迁移残留-显式目录.txt')
    await writeFile(material, '显式目录材料\n', 'utf-8')
    const command = isWindows
      ? "Remove-Item -LiteralPath '迁移残留-显式目录.txt' -Force"
      : "rm -f -- '迁移残留-显式目录.txt'"
    const outcome = await executeShellTool({ command, description: '按显式 workdir 删除材料', workdir })
    expect(outcome.isError).toBe(false)
    await expect(stat(material)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 60_000)

  it('S7: 非零退出是结果不是工具错误（[exit code: N] 标记交给模型解读）', async () => {
    const command = isWindows ? "Write-Output 'before-exit'; exit 7" : "echo before-exit; exit 7"
    const outcome = await executeShellTool({ command, description: '验证非零退出标记' })
    expect(outcome.isError).toBe(false)
    const text = textOf(outcome)
    expect(text).toContain('before-exit')
    expect(text).toContain('[exit code: 7]')
  }, 60_000)
})
