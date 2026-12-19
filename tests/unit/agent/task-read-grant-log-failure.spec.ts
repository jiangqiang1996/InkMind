// TaskReadGrant 构造期留痕失败：grant 已登记进任务表后日志抛错不得外溢（材料化恒不抛错）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../../../src/main/logger.js', () => ({
  writeLog: vi.fn((_level: string, _scope: string, message: string) => {
    if (String(message).includes('task_read_grant_created')) throw new Error('日志落盘失败')
  }),
}))

import {
  clearTaskReadGrantState,
  createMountedSelectionGrant,
  createTaskReadGrant,
  revokeTaskReadGrant,
} from '../../../src/main/agent/task-read-grant.js'

let root = ''

beforeEach(async () => {
  clearTaskReadGrantState()
  root = await mkdtemp(join(tmpdir(), 'inkmind-grant-log-'))
})

afterEach(async () => {
  clearTaskReadGrantState()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('TaskReadGrant 留痕失败不破坏持久化后不抛错契约', () => {
  it('createTaskReadGrant：日志抛错被降级告警，grant 仍登记可撤销', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const grant = createTaskReadGrant('task-log-fail', { novelId: 'n1', cwd: root, entries: [] })
    expect(grant.isActive()).toBe(true)
    expect(warn).toHaveBeenCalledWith('[task-read-grant] 创建授权留痕失败:', expect.any(Error))
    revokeTaskReadGrant('task-log-fail')
    expect(grant.isActive()).toBe(false)
  })

  it('createMountedSelectionGrant：日志抛错时仍返回可用 grant（不向调用方抛错）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const workspace = join(root, 'workspace')
    const external = join(root, 'external')
    await mkdir(workspace, { recursive: true })
    await mkdir(external, { recursive: true })
    await writeFile(join(external, 'ref.md'), '参考', 'utf-8')
    const grant = await createMountedSelectionGrant('task-mounted-log', 'global', workspace, [join(external, 'ref.md')])
    expect(grant?.isActive()).toBe(true)
    expect(grant?.selection.entries.length).toBeGreaterThan(0)
  })
})
