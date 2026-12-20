/**
 * 任务级读取授权（read grant）真实文件系统集成：
 * 官方 read 工具已迁 @deepseek-ai/dsh-tool-fs，读范围执法落在宿主提供方
 * InkMindFileSystem（resolve/readText）；本套用真实临时文件系统 + 真实 Cordis Context
 * 驱动提供方，钉住「工作空间内文件、外部文件按票据进入同一任务读取面」与 revoke 即时失效。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { AgentIdentity } from '../../src/main/agent/dsh-tools.js'
import { InkMindFileSystem } from '../../src/main/agent/inkmind-fs.js'
import { rememberCallIdentity } from '../../src/main/agent/fs-context.js'
import {
  clearTaskReadGrantState,
  consumeSelectionTicket,
  createTaskReadGrant,
  issueContextSelectionTicket,
  issueNativeSelectionTicket,
  revokeTaskReadGrant,
} from '../../src/main/agent/task-read-grant.js'
import { rmWithRetry } from '../helpers/cleanup'

const SENDER_ID = 901
const NOVEL_ID = 'integration-grant-novel'

describe('task read grant 真实文件系统集成（InkMindFileSystem 读范围执法）', () => {
  let root: string
  let cwd: string
  let external: string

  beforeEach(async () => {
    clearTaskReadGrantState()
    root = await mkdtemp(join(tmpdir(), 'inkmind-int-task-grant-'))
    cwd = join(root, 'novel')
    external = join(root, 'reference')
    await mkdir(join(cwd, '资料'), { recursive: true })
    await mkdir(external, { recursive: true })
    await writeFile(join(cwd, '资料', '工作空间内参考.md'), '工作空间参考', 'utf8')
    await writeFile(join(external, '选定.md'), '外部参考', 'utf8')
    await writeFile(join(external, '未选.md'), '不应读取', 'utf8')
  })

  afterEach(async () => {
    clearTaskReadGrantState()
    await rmWithRetry(root)
  })

  /** 每个调用面一个提供方实例 + 已登记身份的 signal（模拟 guard/execute 钩子写入的映射） */
  function providerFor(readGrant: ReturnType<typeof createTaskReadGrant>): { fs: InkMindFileSystem; signal: AbortSignal } {
    const identity: AgentIdentity = {
      agentId: 'novel-writer',
      cwd,
      agentDir: join(cwd, '.inkmind'),
      scope: { novelId: NOVEL_ID, sessionId: 'integration-session', taskId: 'integration-task', hostSurface: 'novel' },
      // 身份契约（无按代理的路径权限字段）：文件可达范围 = 会话 cwd 围栏 + 本任务 readGrant，
      // 工具面 = 绑定表 × 本次运行注册表求交的结果
      allowedTools: ['read'],
      readGrant,
    }
    const fs = new InkMindFileSystem(new Context(), { diffBasisMaxBytes: 10 * 1024 * 1024 })
    const signal = new AbortController().signal
    rememberCallIdentity(signal, identity)
    return { fs, signal }
  }

  it('工作空间内文件、外部文件按票据进入同一任务读取面', async () => {
    const workspaceTicket = await issueContextSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd,
      files: ['资料/工作空间内参考.md'],
    })
    const workspaceGrant = createTaskReadGrant('integration-workspace', consumeSelectionTicket(workspaceTicket, SENDER_ID, NOVEL_ID))
    const workspace = providerFor(workspaceGrant)
    const inner = await workspace.fs.resolve('资料/工作空间内参考.md', { cwd, signal: workspace.signal })
    await expect(workspace.fs.readText(inner, workspace.signal)).resolves.toBe('工作空间参考')

    const externalTicket = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd,
      files: [join(external, '选定.md')],
    })
    const externalGrant = createTaskReadGrant('integration-external', consumeSelectionTicket(externalTicket, SENDER_ID, NOVEL_ID))
    const outside = providerFor(externalGrant)
    const selected = await outside.fs.resolve(join(external, '选定.md'), { cwd, signal: outside.signal })
    await expect(outside.fs.readText(selected, outside.signal)).resolves.toBe('外部参考')
    const denied = await outside.fs.resolve(join(external, '未选.md'), { cwd, signal: outside.signal })
      .then(() => null, (error: unknown) => error)
    expect(denied).toBeInstanceOf(FsError)
  })

  it('任务 grant 在 revoke 后立即失效', async () => {
    const selectionId = await issueNativeSelectionTicket({
      novelId: NOVEL_ID,
      senderId: SENDER_ID,
      cwd,
      files: [join(external, '选定.md')],
    })
    const grant = createTaskReadGrant('integration-revoked', consumeSelectionTicket(selectionId, SENDER_ID, NOVEL_ID))
    const { fs, signal } = providerFor(grant)
    const target = await fs.resolve(join(external, '选定.md'), { cwd, signal })
    await expect(fs.readText(target, signal)).resolves.toBe('外部参考')

    revokeTaskReadGrant('integration-revoked', 'integration_test')
    // 撤销后 grant 解析不再命中该路径 → 回落 cwd 围栏拒绝（外部文件需用户重新选择授权）
    const after = await fs.resolve(join(external, '选定.md'), { cwd, signal })
      .then(() => null, (error: unknown) => error)
    expect(after).toBeInstanceOf(FsError)
    expect((after as FsError).message).toContain('外部文件需由用户选择后授权访问')
  })
})
