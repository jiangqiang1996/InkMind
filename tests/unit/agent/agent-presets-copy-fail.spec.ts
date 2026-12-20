/**
 * 代理配置写盘备份失败的降级契约（agent-presets.ts writeAgentPresetsFile）：
 * 原文件语法损坏时先尝试保留 .bak 备份；备份本身失败（copyFile 拒绝）不得掩盖
 * 「损坏并拒绝覆盖」的公开错误，原文件必须原样保留。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { mockCopyFile } = vi.hoisted(() => ({ mockCopyFile: vi.fn() }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  mockCopyFile.mockImplementation(actual.copyFile as never)
  return { ...actual, default: actual, copyFile: mockCopyFile }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => '/nonexistent-app' },
}))

import { writeAgentPresetsFile } from '../../../src/main/agent/agent-presets'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

function presetsPath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.agentPresetsFile)
}

describe('agent-presets 写盘备份失败', () => {
  let tmpDir: string
  let inkmindDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'agent-presets-backup-fail-'))
    inkmindDir = join(tmpDir, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
    vi.restoreAllMocks()
  })

  it('损坏文件备份 copyFile 拒绝：吞掉备份异常仍抛出「已保留备份并拒绝覆盖」，原文不被覆盖', async () => {
    const target = presetsPath(inkmindDir)
    const broken = 'base: [unterminated\n  - bad'
    await writeFile(target, broken, 'utf-8')
    mockCopyFile.mockRejectedValueOnce(new Error('EACCES: 备份被拒绝'))

    await expect(writeAgentPresetsFile(inkmindDir, {
      base: '新基础',
      agents: { writer: { prefix: '身份', suffix: '', complete: false, includeRuntimeContext: true } },
    })).rejects.toThrow('代理配置文件损坏，已保留备份并拒绝覆盖')

    expect(mockCopyFile).toHaveBeenCalledWith(target, `${target}.bak`)
    expect(await readFile(target, 'utf-8')).toBe(broken)
    await expect(readFile(`${target}.bak`, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
