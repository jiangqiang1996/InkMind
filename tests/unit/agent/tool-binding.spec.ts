/** 代理工具绑定读取（src/main/agent/tool-binding.ts）：自定义代理记录缺失按零工具 fail-closed。 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

import { loadAgentToolBindings } from '../../../src/main/agent/tool-binding.js'

let dir = ''
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-tool-binding-'))
  await mkdir(join(dir, 'agents'), { recursive: true })
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  warnSpy.mockRestore()
  await rmWithRetry(dir)
})

describe('loadAgentToolBindings 自定义代理', () => {
  it('记录缺失：告警并按零工具处理（fail-closed）', async () => {
    await expect(loadAgentToolBindings(dir, 'ghost-custom-agent')).resolves.toEqual([])
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('自定义代理记录缺失'), 'ghost-custom-agent')
  })
})
